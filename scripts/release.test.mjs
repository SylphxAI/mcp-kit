// Offline fixtures only: no registry requests, credentials, models or Rust builds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { KEYS, releasePlatforms, buildMatrix, request, npm, registry, crate, github, image, manifests, cargoIdentity, requiredAssets, completion, verifyIntegrity, nativeIdentity, verifyNative, verifyVersion, recover, canonicalSource, releaseCommit, sameSource, deliveryPlan, selectedSource, verifyCheckout, nativeArtifactName, normalizeArtifacts } from './release.mjs';

process.env.RELEASE_RETRY_MS = '0';
const response = (status, value) => new Response(JSON.stringify(value), { status });
const fixture = (value) => async () => response(200, value);
const canonical = { repository: 'x/tool', commit: 'a'.repeat(40) };
const npmValue = { name: '@x/tool', version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/native.tgz', integrity: 'sha512-fixture' } };
const releaseValue = { tag_name: 'v1.2.3', draft: false, assets: [] };
const registryValue = { server: { name: 'io.github.x/tool', version: '1.2.3' }, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } } };

for (const status of [401, 403, 429, 500, 503]) {
  test(`HTTP ${status} cannot authorize publication or retirement`, async () => {
    for (const probe of [npm, registry, crate, github, image]) {
      await assert.rejects(probe(probe === image ? 'ghcr.io/x/tool' : 'x', '1.2.3', async () => response(status, {}), canonical), /release probe failed/);
    }
  });
}
test('transient HTTP 5xx/429 is retried at most 3 times, then fails clearly', async () => {
  for (const status of [429, 500, 503]) {
    let calls = 0;
    await assert.rejects(request('https://example.test/x', {}, async () => { calls++; return response(status, {}); }), new RegExp(`HTTP ${status}`));
    assert.equal(calls, 3);
  }
  let calls = 0;
  const flaky = async () => (++calls < 3 ? response(500, {}) : response(200, {}));
  assert.equal((await request('https://example.test/x', {}, flaky)).status, 200);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(request('https://example.test/x', {}, async () => { calls++; return response(403, {}); }), /HTTP 403/);
  assert.equal(calls, 1, 'non-transient statuses are not retried');
  calls = 0;
  assert.equal(await request('https://example.test/x', {}, async () => { calls++; return response(404, {}); }), null);
  assert.equal(calls, 1);
});
test('only HTTP 404 is absent; transport and malformed responses fail', async () => {
  assert.equal(await request('https://example.test/x', {}, async () => response(404, {})), null);
  for (const probe of [npm, registry, crate, github]) {
    assert.equal(await probe('x', '1.2.3', async () => response(404, {})), null);
    await assert.rejects(probe('x', '1.2.3', async () => { throw new Error('transport failure'); }), /transport failure/);
    await assert.rejects(probe('x', '1.2.3', async () => new Response('not JSON')), SyntaxError);
  }
});
test('official publication identities are checked, not merely HTTP success', async () => {
  assert.equal((await npm('@x/tool', '1.2.3', fixture(npmValue))).version, '1.2.3');
  await assert.rejects(npm('@x/tool', '2.0.0', fixture(npmValue)), /identity mismatch/);
  await assert.rejects(npm('@x/other', '1.2.3', fixture(npmValue)), /identity mismatch/);
  assert.ok(await registry('io.github.x/tool', '1.2.3', fixture(registryValue)));
  await assert.rejects(registry('io.github.x/other', '1.2.3', fixture(registryValue)), /identity mismatch/);
  await assert.rejects(registry('io.github.x/tool', '2.0.0', fixture(registryValue)), /identity mismatch/);
  await assert.rejects(registry('io.github.x/tool', '1.2.3', fixture({ ...registryValue, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated' } } })), /inactive version/);
  assert.ok(await github('x/tool', '1.2.3', fixture(releaseValue)));
  await assert.rejects(github('x/tool', '2.0.0', fixture(releaseValue)), /identity mismatch/);
  await assert.rejects(github('x/tool', '1.2.3', fixture({ ...releaseValue, draft: true })), /identity mismatch/);
  const value = { version: { crate: 'tool', num: '1.2.3', yanked: false } };
  assert.ok(await crate('tool', '1.2.3', fixture(value)));
  await assert.rejects(crate('other', '1.2.3', fixture(value)), /identity mismatch/);
  await assert.rejects(crate('tool', '1.2.3', fixture({ version: { ...value.version, yanked: true } })), /yanked/);
});
test('all requested channels, all five natives and aliases determine completion', () => {
  const assets = requiredAssets('tool', '1.2.3', true);
  assert.equal(assets.length, 16);
  const release = { assets: assets.map((name) => ({ name })) };
  const packages = [...KEYS.map(() => true), true, true, true];
  const done = (p = packages, r = release, m = registryValue, d = {}) => completion(p, r, m, d, assets, true);
  assert.equal(done().publish, false);
  for (let i = 0; i < packages.length; i++) {
    const partial = [...packages]; partial[i] = false;
    assert.equal(done(partial).publish, true, `missing native/launcher/alias ${i}`);
  }
  assert.equal(done(packages, null).publish, true);
  for (let i = 0; i < assets.length; i++) {
    assert.equal(done(packages, { assets: release.assets.filter((_, index) => index !== i) }).github, false);
  }
  assert.equal(done(packages, release, null).publish, true, 'npm + GitHub is not registry completion');
  assert.equal(done(packages, release, registryValue, null).publish, true, 'requested image must recover');
  assert.equal(completion(packages, release, registryValue, null, assets, false).publish, false, 'unrequested Docker is optional');
});
test('Cargo metadata and runnable binary versions must match the launcher', () => {
  cargoIdentity({ packages: [{ name: 'tool', version: '1.2.3' }] }, 'tool', '1.2.3');
  assert.throws(() => cargoIdentity({ packages: [{ name: 'other', version: '1.2.3' }] }, 'tool', '1.2.3'));
  assert.throws(() => cargoIdentity({ packages: [{ name: 'tool', version: '1.2.2' }] }, 'tool', '1.2.3'));
  verifyVersion('tool 1.2.3\n', 'tool', '1.2.3');
  for (const value of ['tool 1.2.2', 'other 1.2.3', 'tool 1.2.3\nextra']) assert.throws(() => verifyVersion(value, 'tool', '1.2.3'));
});
test('cross-compiled identity remains bound to exact platform, version and bytes', () => {
  const bytes = Buffer.from('fixture binary');
  for (const key of KEYS) {
    const identity = nativeIdentity('tool', '1.2.3', key, bytes, canonical);
    verifyNative(identity, 'tool', '1.2.3', key, bytes);
    for (const override of [{ name: 'other' }, { version: '1.2.2' }, { platform: 'wrong' }, { source: null }, { source: {} }, { source: { ...canonical, commit: 'b'.repeat(40) } }, { sha256: 'wrong' }]) {
      assert.throws(() => verifyNative({ ...identity, ...override }, 'tool', '1.2.3', key, bytes, canonical));
    }
    assert.throws(() => verifyNative(identity, 'tool', '1.2.3', key, Buffer.from('different binary')));
  }
});
test('manifest fixtures keep all platforms, aliases and MCP launcher identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-manifests-'));
  const write = (path, value) => { mkdirSync(join(root, path), { recursive: true }); writeFileSync(join(root, path, 'package.json'), JSON.stringify(value)); };
  const env = { NAME: 'tool', PKG: '@x/tool', MCP_NAME: 'io.github.x/tool', ALIASES: 'packages/alias' };
  try {
    for (const key of KEYS) write(`packages/npm/${key}`, { name: `@x/tool-${key}`, version: '1.2.3' });
    write('packages/tool', { name: '@x/tool', version: '1.2.3', optionalDependencies: Object.fromEntries(KEYS.map((key) => [`@x/tool-${key}`, '1.2.3'])) });
    write('packages/alias', { name: '@x/alias', version: '1.2.3', dependencies: { '@x/tool': '1.2.3' } });
    writeFileSync(join(root, 'server.json'), JSON.stringify({ ...registryValue.server, packages: [{ registryType: 'npm', identifier: '@x/tool', version: '1.2.3' }] }));
    assert.equal(manifests(env, root).packages.length, 7);
    write('packages/alias', { name: '@x/alias', version: '1.2.2', dependencies: { '@x/tool': '1.2.3' } });
    assert.throws(() => manifests(env, root), /version mismatch/);
    write('packages/alias', { name: '@x/alias', version: '1.2.3', dependencies: { '@x/tool': '1.2.2' } });
    assert.throws(() => manifests(env, root), /dependency version mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('npm tarball integrity fails closed', () => {
  const bytes = Buffer.from('fixture tarball');
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  verifyIntegrity(bytes, integrity);
  assert.throws(() => verifyIntegrity(Buffer.from('changed'), integrity), /integrity mismatch/);
  assert.throws(() => verifyIntegrity(bytes, 'sha1-legacy'), /integrity mismatch/);
});
test('fresh recovery uses exact npm artifacts when old GitHub assets lack digests', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-recovery-'));
  try {
    mkdirSync(join(root, 'package'));
    const bytes = Buffer.from('tool fixture');
    writeFileSync(join(root, 'package/tool'), bytes);
    writeFileSync(join(root, 'package/identity.json'), JSON.stringify(nativeIdentity('tool', '1.2.3', 'linux-arm64-gnu', bytes, canonical)));
    writeFileSync(join(root, 'package/package.json'), JSON.stringify({ name: '@x/tool-native', version: '1.2.3' }));
    execFileSync('tar', ['-czf', 'native.tgz', 'package'], { cwd: root });
    const tarball = readFileSync(join(root, 'native.tgz'));
    const value = { ...npmValue, gitHead: canonical.commit, name: '@x/tool-native', dist: { tarball: 'https://registry.npmjs.org/native.tgz', integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}` } };
    const config = { source: canonical, name: 'tool', version: '1.2.3', packages: [{ key: 'linux-arm64-gnu', name: value.name }] };
    const fetcher = async (url) => {
      if (url === value.dist.tarball) return new Response(tarball);
      if (url.startsWith('https://api.github.com/')) return response(200, { ...releaseValue, assets: [{ name: 'tool-linux-arm64-gnu.tar.gz' }] });
      return response(200, value);
    };
    const out = join(root, 'out');
    assert.equal(await recover(config, 'linux-arm64-gnu', out, fetcher), true);
    assert.deepEqual(readFileSync(join(out, 'tool')), bytes);
    verifyNative(JSON.parse(readFileSync(join(out, 'identity.json'))), 'tool', '1.2.3', 'linux-arm64-gnu', bytes);
    await assert.rejects(recover(config, 'linux-arm64-gnu', out, async (url) => url === value.dist.tarball ? new Response('wrong bytes') : fetcher(url)), /integrity mismatch/);
    execFileSync('tar', ['-czf', '../github.tar.gz', 'tool'], { cwd: join(root, 'package') });
    const githubBytes = readFileSync(join(root, 'github.tar.gz'));
    const originalIdentity = Buffer.from(JSON.stringify(nativeIdentity('tool', '1.2.3', 'linux-arm64-gnu', bytes, canonical)));
    const identityAsset = { name: 'tool-linux-arm64-gnu.identity.json', url: 'https://api.github.com/identity', digest: `sha256:${createHash('sha256').update(originalIdentity).digest('hex')}` };
    const asset = { name: 'tool-linux-arm64-gnu.tar.gz', url: 'https://api.github.com/asset', digest: `sha256:${createHash('sha256').update(githubBytes).digest('hex')}` };
    const fromGitHub = async (url) => {
      if (url === identityAsset.url) return new Response(originalIdentity);
      if (url === asset.url) return new Response(githubBytes);
      if (url.startsWith('https://api.github.com/')) return response(200, { ...releaseValue, assets: [asset, identityAsset] });
      return response(404, {});
    };
    assert.equal(await recover(config, 'linux-arm64-gnu', out, fromGitHub), true);
    assert.equal(JSON.parse(readFileSync(join(out, 'identity.json'))).source.commit, canonical.commit);
    await assert.rejects(recover(config, 'linux-arm64-gnu', out, async (url) => url === asset.url ? new Response('tampered archive') : fromGitHub(url)), /digest mismatch/);
    assert.equal(await recover(config, 'linux-arm64-gnu', out, async () => response(404, {})), false, 'only confirmed absence permits a new build');
    await assert.rejects(recover(config, 'linux-arm64-gnu', out, async () => response(503, {})), /release probe failed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('npm native recovery keeps drive letters and spaces out of tar archive arguments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-paths-'));
  const temporary = process.platform === 'win32' ? join(root, 'archive space') : 'C: archive space';
  const cwd = process.cwd();
  const saved = Object.fromEntries(['TMPDIR', 'TMP', 'TEMP'].map((key) => [key, process.env[key]]));
  try {
    process.chdir(root);
    mkdirSync(temporary);
    mkdirSync(join(root, 'package'));
    for (const key of KEYS) {
      const file = key.startsWith('win32') ? 'tool.exe' : 'tool';
      const bytes = Buffer.from(`fixture ${key}`);
      const identity = nativeIdentity('tool', '1.2.3', key, bytes, canonical);
      writeFileSync(join(root, 'package', file), bytes);
      writeFileSync(join(root, 'package/identity.json'), JSON.stringify(identity));
      writeFileSync(join(root, 'package/package.json'), JSON.stringify({ name: '@x/tool-native', version: '1.2.3' }));
      execFileSync('tar', ['-czf', 'native.tgz', 'package'], { cwd: root });
      const tarball = readFileSync(join(root, 'native.tgz'));
      const value = { ...npmValue, name: '@x/tool-native', gitHead: canonical.commit,
        dist: { tarball: 'https://fixture.test/native.tgz', integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}` } };
      const fetcher = async (url) => url === value.dist.tarball ? new Response(tarball)
        : url.startsWith('https://api.github.com/') ? response(404, {}) : response(200, value);
      for (const name of Object.keys(saved)) process.env[name] = temporary;
      const out = join(root, 'out', key);
      assert.equal(await recover({ name: 'tool', version: '1.2.3', source: canonical,
        packages: [{ key, name: value.name }] }, key, out, fetcher), true);
      assert.deepEqual(readFileSync(join(out, file)), bytes);
      assert.deepEqual(JSON.parse(readFileSync(join(out, 'identity.json'))), identity);
    }
  } finally {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
test('GHCR validates digest-addressed configs against canonical native identities', async () => {
  const natives = Object.fromEntries(['linux-x64-gnu', 'linux-arm64-gnu'].map((key) => [key, { sha256: 'f'.repeat(64) }]));
  const fixture = (stale = false) => {
    const documents = new Map();
    const store = (value) => { const bytes = JSON.stringify(value); const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`; documents.set(digest, bytes); return digest; };
    const descriptors = ['amd64', 'arm64'].map((architecture) => {
      const key = architecture === 'amd64' ? 'linux-x64-gnu' : 'linux-arm64-gnu';
      const config = store({ architecture, os: 'linux', config: { Labels: {
        'org.opencontainers.image.version': stale ? '1.2.2' : '1.2.3',
        'org.opencontainers.image.revision': canonical.commit,
        'org.opencontainers.image.source': 'https://github.com/x/tool',
        [`io.sylphx.native.${key}.sha256`]: natives[key].sha256,
      } } });
      return { digest: store({ config: { digest: config } }), platform: { os: 'linux', architecture } };
    });
    const index = store({ manifests: descriptors });
    return async (url) => {
      if (url.startsWith('https://api.github.com/users/')) return response(200, { type: 'Organization' });
      if (url.startsWith('https://api.github.com/')) return response(200, { name: 'tool' });
      if (url.startsWith('https://ghcr.io/token?')) return response(200, { token: 'offline-fixture' });
      const digest = url.endsWith('/1.2.3') ? index : url.split('/').at(-1);
      return new Response(documents.get(digest), { headers: { 'docker-content-digest': digest } });
    };
  };
  assert.ok(await image('ghcr.io/x/tool', '1.2.3', fixture(), canonical, natives));
  await assert.rejects(image('ghcr.io/x/tool', '1.2.3', fixture(true), canonical, natives), /identity mismatch/);
  assert.equal(await image('ghcr.io/x/tool', '1.2.3', async (url) => url.includes('/users/') ? response(200, { type: 'Organization' }) : response(404, {}), canonical, natives), null);
  await assert.rejects(image('ghcr.io/x/tool', '1.2.3', async (url) => url.includes('/users/') ? response(200, { type: 'Organization' }) : url.startsWith('https://api.github.com/') ? response(200, {}) : response(403, {}), canonical, natives), /HTTP 403/);
});
test('canonical source rejects empty, invalid and mixed revisions', () => {
  assert.deepEqual(canonicalSource([canonical], canonical), canonical);
  assert.throws(() => canonicalSource([canonical, { ...canonical, commit: 'b'.repeat(40) }], canonical), /mixed/);
  assert.throws(() => canonicalSource([{}], canonical), /invalid/);
  assert.throws(() => sameSource(canonical, { ...canonical, repository: 'other/tool' }), /mixed/);
});
test('existing releases build from the immutable tag source instead of newer main', () => {
  const previous = process.env.GITHUB_SHA;
  const main = 'a'.repeat(40);
  const tag = 'b'.repeat(40);
  process.env.GITHUB_SHA = main;
  try {
    assert.equal(releaseCommit('8.5.5', null), main);
    assert.equal(releaseCommit('8.5.5', { target_commitish: tag }), tag);
    const calls = [];
    const exec = (...args) => {
      calls.push(args);
      return `${tag}\n`;
    };
    assert.equal(releaseCommit('8.5.5', { target_commitish: 'main' }, exec), tag);
    assert.deepEqual(calls, [
      ['git', ['fetch', '--no-tags', 'origin', 'refs/tags/v8.5.5:refs/tags/v8.5.5'], { stdio: 'inherit' }],
      ['git', ['rev-parse', 'v8.5.5^{commit}'], { encoding: 'utf8' }],
    ]);
    assert.throws(() => releaseCommit('8.5.5', { target_commitish: 'main' }, () => 'not-a-sha'), /not a commit SHA/);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = previous;
  }
});

test('workflow keeps required build success and verifies replacement before retirement', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(workflow, /publish:\n    needs: \[check, build\]/);
  assert.match(workflow, /docker:\n    needs: \[check, build\]/);
  assert.match(workflow, /registry-retired:\n    needs: \[check, build, publish\]/);
  assert.match(workflow, /needs\.check\.outputs\.publish == 'false' && needs\.build\.result == 'skipped'/);
  const retirement = workflow.slice(workflow.indexOf('  registry-retired:'));
  assert.ok(retirement.indexOf('require registry "$MCP_NAME" "$V"') < retirement.indexOf('for retired in $pending'));
  assert.match(workflow, /run: node \.mcp-kit\/scripts\/release\.mjs version/);
  assert.match(workflow, /run: node \.mcp-kit\/scripts\/release\.mjs recover/);
  assert.match(workflow, /stage linux-x64-gnu linux-arm64-gnu/);
  assert.doesNotMatch(workflow, /if ! npm view|if gh release view|find "artifacts/);
});

test('optional pre-build steps only run before compiling missing natives', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const [call, jobs] = workflow.split('\njobs:\n');
  const build = jobs.split(/\n(?=  [a-z][a-z-]*:\n)/).find((job) => job.startsWith('  build:\n'));
  const steps = build.split('\n      - ');
  const recover = steps.findIndex((step) => step.startsWith('id: recovery\n'));
  const versionFile = steps.findIndex((step) => step.includes('id: node-version-file'));
  const setup = steps.findIndex((step) => step.includes('uses: actions/setup-node@'));
  const hook = steps.findIndex((step) => step.includes('PRE_BUILD:'));
  const compile = steps.findIndex((step) => step.startsWith('name: Build missing native\n'));
  assert.ok(recover > 0 && recover < versionFile && versionFile < setup && setup < hook && hook < compile);
  assert.match(build, /if: needs\.check\.outputs\.publish == 'true'/);
  assert.match(steps[setup], /uses: actions\/setup-node@[a-f0-9]{40}\b/);
  for (const input of ['node-version', 'node-version-file', 'pre-build']) {
    const declaration = call.split(/\n      (?=\S)/).find((line) => line.startsWith(input + ':\n'));
    assert.match(declaration, /type: string\n\s+default: ''/);
    assert.doesNotMatch(declaration, /required: true/);
    assert.ok(!jobs.replace(build, '').includes('inputs.' + input), 'only the native job reads the input');
  }
  for (const [input, step] of [['node-version-file', steps[versionFile]], ['pre-build', steps[hook]]]) {
    assert.ok(step.includes("if: inputs." + input + " != '' && steps.recovery.outputs.recovered == 'false'\n"));
  }
  assert.ok(steps[versionFile].includes('working-directory: ${{ github.workspace }}'));
  assert.ok(steps[versionFile].includes('env:\n          NODE_VERSION_FILE: ${{ inputs.node-version-file }}'));
  assert.ok(steps[versionFile].includes('git cat-file -t "$CANONICAL_SHA:$NODE_VERSION_FILE"'));
  assert.ok(steps[setup].includes("if: steps.recovery.outputs.recovered == 'false' && ((inputs.node-version-file == '' && inputs.node-version != '') || steps.node-version-file.outputs.present == 'true')\n"));
  assert.ok(steps[setup].includes("node-version: ${{ inputs.node-version-file == '' && inputs.node-version || '' }}"));
  assert.ok(steps[setup].includes('node-version-file: ${{ inputs.node-version-file }}'));
  assert.equal(jobs.split('inputs.pre-build').length - 1, 2, 'only the native hook reads its command');
  assert.ok(steps[hook].includes('working-directory: ${{ github.workspace }}'));
  assert.ok(steps[hook].includes('env:\n          PRE_BUILD: ${{ inputs.pre-build }}'));
  assert.ok(steps[hook].includes('run: bash -eo pipefail -c "$PRE_BUILD"'));
});

test('workflow clamps native artifact retention to 1 day, cleans up intermediate artifacts and reports OIDC 403 clearly', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const uploads = [...workflow.matchAll(/uses: actions\/upload-artifact@[^\n]+[\s\S]*?(?=\n      -\s|\n  [a-z][a-z-]*:|$)/g)];
  assert.equal(uploads.length, 1);
  for (const [block] of uploads) assert.match(block, /retention-days:\s*1\b/);
  assert.doesNotMatch(workflow, /retention-days:\s*(?!1\b)\d+/);
  assert.doesNotMatch(workflow, /^permissions:/m, 'top-level permissions must not clamp caller actions: write');
  const section = (job) => workflow.slice(workflow.indexOf(`\n  ${job}:\n`) + 1).split(/\n  [a-z][a-z-]*:/)[0];
  for (const job of ['check', 'build', 'docker', 'package-managers', 'registry-retired']) {
    assert.match(section(job), /\n    permissions:\n/, `${job} keeps explicit minimal permissions`);
  }
  const publish = section('publish');
  assert.doesNotMatch(publish, /\n    permissions:\n/, 'publish inherits optional caller actions: write without rejecting callers lacking it');
  assert.match(publish, /npm publish --access public --provenance 2>&1/);
  assert.match(publish, /OIDC permission denied/);
  assert.match(publish, /::error::.*\$name@\$V.*\$GITHUB_REPOSITORY.*\.github\/workflows\/release\.yml/);
  assert.match(publish, /- name: Delete intermediate native artifacts\n        if: always\(\)/);
  assert.match(publish, /gh api -X DELETE "repos\/\$GITHUB_REPOSITORY\/actions\/artifacts\/\$id"/);
  assert.match(publish, /KEEP_LINUX:/);
  const dockerCleanup = section('cleanup-docker-artifacts');
  assert.match(dockerCleanup, /needs: \[check, build, publish, docker\]/);
  assert.match(dockerCleanup, /if: always\(\) && inputs\.docker-image != '' && needs\.check\.outputs\.docker-missing == 'true' && needs\.build\.result == 'success'/);
  assert.match(dockerCleanup, /gh api -X DELETE "repos\/\$GITHUB_REPOSITORY\/actions\/artifacts\/\$id"/);
});

function legacyImageFixture(version, { stale = false, record = true, missing = false } = {}) {
  const documents = new Map();
  const store = (value) => {
    const bytes = JSON.stringify(value);
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    documents.set(digest, bytes); return digest;
  };
  const manifests = ['amd64', 'arm64'].map((architecture) => ({
    digest: store({ config: { digest: store({ architecture, os: 'linux', config: stale ? { Labels: { 'org.opencontainers.image.version': '0.0.0' } } : {} }) } }),
    platform: { os: 'linux', architecture },
  }));
  const index = store({ manifests });
  return async (url) => {
    if (url.includes('/users/')) return response(200, { type: 'Organization' });
    if (url.includes('/versions?')) return response(200, [{ name: record ? index : `sha256:${'0'.repeat(64)}`, metadata: { container: { tags: [version] } } }]);
    if (url.startsWith('https://api.github.com/')) return response(missing ? 404 : 200, {});
    if (url.startsWith('https://ghcr.io/token?')) return response(200, { token: 'fixture' });
    const digest = url.endsWith(`/${version}`) ? index : url.split('/').at(-1);
    return new Response(documents.get(digest), { headers: { 'docker-content-digest': digest } });
  };
}
test('legacy lockdocs 0.4.0 and repomap 1.5.0 preserve all-channel complete no-op', async () => {
  for (const [name, version, aliases] of [['lockdocs', '0.4.0', []], ['repomap', '1.5.0', ['spine', 'locus', 'coderag']]]) {
    const config = { name, version };
    const packages = [...KEYS.map((key) => `${name}-${key}`), name, ...aliases].map((pkg) => ({ name: `@sylphx/${pkg}`, version, gitHead: canonical.commit }));
    const release = { tag_name: `v${version}`, assets: requiredAssets(name, version, true, false).map((name) => ({ name })) };
    assert.equal(release.assets.length, 11, 'five archives and six bundles, no new sidecars');
    const mcp = await registry(`io.github.SylphxAI/${name}`, version, fixture({ ...registryValue, server: { name: `io.github.SylphxAI/${name}`, version } }));
    const options = { repository: `SylphxAI/${name}`, commit: 'b'.repeat(40), bundles: true, imageName: name === 'repomap' ? 'ghcr.io/sylphxai/repomap' : '' };
    const fetcher = legacyImageFixture(version);
    const result = await deliveryPlan(config, packages, release, mcp, options, fetcher);
    assert.equal(result.legacy, true);
    assert.equal(result.done.publish, false);
    assert.equal(result.canonical.commit, canonical.commit);
    for (let i = 0; i < packages.length; i++) {
      const partial = [...packages]; partial[i] = null;
      await assert.rejects(deliveryPlan(config, partial, release, mcp, options, fetcher), /legacy partial/);
      const mixed = [...packages]; mixed[i] = { ...mixed[i], gitHead: 'c'.repeat(40) };
      await assert.rejects(deliveryPlan(config, mixed, release, mcp, options, fetcher), /mixed canonical/);
    }
    for (let i = 0; i < release.assets.length; i++) await assert.rejects(deliveryPlan(config, packages, { ...release, assets: release.assets.filter((_, j) => i !== j) }, mcp, options, fetcher), /legacy partial/);
    await assert.rejects(deliveryPlan(config, packages, release, null, options, fetcher), /legacy partial/);
    if (options.imageName) {
      await assert.rejects(deliveryPlan(config, packages, release, mcp, options, legacyImageFixture(version, { missing: true })), /legacy partial/);
      await assert.rejects(deliveryPlan(config, packages, release, mcp, options, legacyImageFixture(version, { record: false })), /version record mismatch/);
      await assert.rejects(deliveryPlan(config, packages, release, mcp, options, legacyImageFixture(version, { stale: true })), /identity mismatch/);
      const imageRecord = await image(options.imageName, version, fetcher, result.canonical, {}, true);
      assert.equal(imageRecord.verification, 'existing-version-record', 'does not claim native provenance');
    }
  }
});
test('later same-version main B recovers four platforms and compiles missing platform from A', async () => {
  const missingKey = KEYS.at(-1), version = '8.3.0', name = 'anymd';
  const packages = KEYS.map((key) => key === missingKey ? null : { gitHead: canonical.commit });
  packages.push({ gitHead: canonical.commit });
  const identities = KEYS.filter((key) => key !== missingKey).map((key) => {
    const bytes = Buffer.from(JSON.stringify(nativeIdentity(name, version, key, Buffer.from(key), canonical)));
    return { name: `${name}-${key}.identity.json`, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, url: `https://fixture.test/${key}`, bytes };
  });
  const result = await deliveryPlan({ name, version }, packages, { assets: identities }, registryValue,
    { repository: canonical.repository, commit: 'b'.repeat(40) }, async (url) => new Response(identities.find((asset) => asset.url === url).bytes));
  assert.equal(result.canonical.commit, canonical.commit);
  assert.equal(result.done.publish, true);
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  for (const job of ['build', 'publish', 'docker']) {
    const section = workflow.slice(workflow.indexOf(`\n  ${job}:\n`) + 1).split(/\n  [a-z][a-z-]*:/)[0];
    assert.match(section, /- uses: actions\/checkout@[0-9a-f]{40}(?: # v\d+)?\n        with:\n          ref: \$\{\{ needs.check.outputs.canonical \}\}/);
    assert.match(section, /repository: SylphxAI\/mcp-kit\n          ref: \$\{\{ inputs.kit-ref \}\}/);
  }
  const newIdentity = nativeIdentity(name, version, missingKey, Buffer.from('new binary'), result.canonical);
  assert.equal(newIdentity.source.commit, canonical.commit);
});
test('fully absent anymd 8.3.0 remains a fresh canonical identity-backed release', async () => {
  const trigger = { repository: 'SylphxAI/anymd', commit: 'b'.repeat(40) };
  const result = await deliveryPlan({ name: 'anymd', version: '8.3.0' }, Array(6).fill(null), null, null,
    { ...trigger, bundles: true, imageName: 'ghcr.io/sylphxai/anymd' }, async (url) => url.includes('/users/') ? response(200, { type: 'Organization' }) : response(404, {}));
  assert.equal(result.legacy, false);
  assert.deepEqual(result.canonical, trigger);
  assert.deepEqual(result.done, { npm: false, github: false, registry: false, docker: false, publish: true });
  for (const key of KEYS) assert.deepEqual(nativeIdentity('anymd', '8.3.0', key, Buffer.from(key), result.canonical).source, trigger);
});

test('interrupted modern npm delivery before GitHub sidecars resumes using original embedded identities', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-interrupted-'));
  const name = 'anymd', version = '8.3.0';
  const tarballs = new Map();
  const makePackage = (key, source = canonical, withIdentity = true) => {
    const path = join(root, key);
    mkdirSync(join(path, 'package'), { recursive: true });
    const pkg = { key, name: `@sylphx/${name}-${key}`, version, gitHead: canonical.commit };
    const bytes = Buffer.from(`fixture ${key}`);
    writeFileSync(join(path, 'package', key.startsWith('win32') ? 'anymd.exe' : 'anymd'), bytes);
    writeFileSync(join(path, 'package/package.json'), JSON.stringify(pkg));
    if (withIdentity) writeFileSync(join(path, 'package/identity.json'), JSON.stringify(nativeIdentity(name, version, key, bytes, source)));
    execFileSync('tar', ['-czf', 'native.tgz', 'package'], { cwd: path });
    const tarball = readFileSync(join(path, 'native.tgz'));
    const url = `https://fixture.test/${key}.tgz`;
    tarballs.set(url, tarball);
    return { ...pkg, dist: { tarball: url, integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}` } };
  };
  try {
    const packages = KEYS.map((key) => makePackage(key));
    packages.push({ name: '@sylphx/anymd', version, gitHead: canonical.commit });
    const config = { name, version, packages };
    const options = { repository: canonical.repository, commit: 'b'.repeat(40), bundles: true };
    const release = { ...releaseValue, tag_name: `v${version}`, assets: [{ name: `${name}-${version}.mcpb` }] };
    const fetcher = async (url) => {
      assert.ok(tarballs.has(url), 'planner only reads immutable npm tarballs');
      return new Response(tarballs.get(url));
    };
    const result = await deliveryPlan(config, packages, release, null, options, fetcher);
    assert.equal(result.legacy, false);
    assert.equal(result.canonical.commit, canonical.commit);
    assert.deepEqual(result.done, { npm: true, github: false, registry: false, docker: true, publish: true });
    assert.deepEqual(release.assets, [{ name: `${name}-${version}.mcpb` }], 'existing assets unchanged');
    // Reuse the same loader during actual native recovery; do not regenerate identity.
    const native = packages[0], out = join(root, 'out');
    await recover({ ...config, source: result.canonical }, native.key, out, async (url) => {
      if (tarballs.has(url)) return fetcher(url);
      if (url.startsWith('https://api.github.com/')) return response(200, release);
      return response(200, native);
    });
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'identity.json'))).source, canonical);
    const disagreement = [...packages];
    disagreement[0] = makePackage(KEYS[0], { ...canonical, commit: 'c'.repeat(40) });
    await assert.rejects(deliveryPlan(config, disagreement, release, null, options, fetcher), /gitHead differs/);
    disagreement[0] = makePackage(KEYS[0], { ...canonical, repository: 'other/anymd' });
    await assert.rejects(deliveryPlan(config, disagreement, release, null, options, fetcher), /mixed canonical/);
    // Clear a previously written sidecar to represent an actual pre-identity tarball.
    rmSync(join(root, KEYS[0], 'package/identity.json'));
    disagreement[0] = makePackage(KEYS[0], canonical, false);
    await assert.rejects(deliveryPlan(config, disagreement, release, null, options, fetcher), /legacy partial.*lacks original/);
    tarballs.set(packages[1].dist.tarball, Buffer.from('tampered'));
    await assert.rejects(deliveryPlan(config, packages, release, null, options, fetcher), /integrity mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('plain CLI manifests select only supported release targets without a registry entry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-cli-'));
  const keys = KEYS.filter((key) => !key.startsWith('win32'));
  const write = (path, value) => { mkdirSync(join(root, path), { recursive: true }); writeFileSync(join(root, path, 'package.json'), JSON.stringify(value)); };
  const main = { name: '@x/cli', version: '1.2.3', optionalDependencies: Object.fromEntries(keys.map((key) => [`@x/cli-${key}`, '1.2.3'])) };
  const env = { NAME: 'cli', PKG: '@x/cli', RELEASE_PLATFORMS: keys.join(' '), VERSION_ARG: '--version' };
  try {
    for (const key of keys) write(`packages/npm/${key}`, { name: `@x/cli-${key}`, version: '1.2.3' });
    write('packages/cli', main);
    const config = manifests(env, root);
    assert.deepEqual(config.keys, keys);
    assert.equal(config.packages.length, 5);
    assert.equal(buildMatrix(config.keys).include.some((target) => target.os === 'windows-latest'), false);
    assert.deepEqual(buildMatrix(config.keys).include.find((target) => target.key === 'darwin-x64'), {
      key: 'darwin-x64', os: 'macos-latest', target: 'x86_64-apple-darwin',
    });
    const assets = requiredAssets('cli', '1.2.3', false, true, keys);
    assert.equal(assets.length, 8);
    assert.equal(assets.some((asset) => asset.includes('win32')), false);
    const release = { assets: assets.map((name) => ({ name })) };
    assert.equal(completion(config.packages, release, null, null, assets, false, false).publish, false);
    assert.equal(completion(config.packages, release, null, null, assets, false).registry, false);
    assert.throws(() => manifests({ ...env, MCP_NAME: 'io.github.x/cli' }, root), /server.json/);
    assert.throws(() => manifests({ ...env, MCPB: 'true' }, root), /all five/);
    assert.throws(() => manifests({ ...env, VERSION_ARG: 'wrong' }, root), /version argument/);
    write('packages/cli', { ...main, optionalDependencies: { ...main.optionalDependencies, '@x/cli-win32-x64-msvc': '1.2.3' } });
    assert.throws(() => manifests(env, root), /exactly the release platforms/);
    write('packages/cli', main);
    assert.throws(() => manifests({ ...env, RELEASE_PLATFORMS: '' }, root), /match the requested/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('release target selection rejects unknown, duplicate and empty selections', () => {
  assert.deepEqual(releasePlatforms(), KEYS);
  for (const value of ['windows-arm64', 'linux-x64-gnu linux-x64-gnu', ' ']) assert.throws(() => releasePlatforms(value), /invalid release platforms/);
});


test('a new Unix-only CLI plans its own artifacts and no unrequested registry', async () => {
  const keys = KEYS.filter((key) => !key.startsWith('win32'));
  const config = { name: 'cli', version: '1.2.3', keys, packages: keys.map((key) => ({ key, name: `@x/cli-${key}` })) };
  const { canonical: source, done } = await deliveryPlan(config, Array(keys.length + 1).fill(null), null, null, { repository: canonical.repository, commit: canonical.commit, wantsRegistry: false });
  assert.deepEqual(source, canonical);
  assert.equal(done.registry, true);
  assert.equal(done.docker, true);
  assert.equal(done.npm, false);
  assert.equal(done.github, false);
  assert.equal(done.publish, true);
});


test('Linux native builds honor the selected glibc baseline without changing other targets', () => {
  const defaultMatrix = buildMatrix(KEYS).include;
  const currentMatrix = buildMatrix(KEYS, '2.34').include;
  for (const target of defaultMatrix.filter((target) => target.key.startsWith('linux'))) assert.equal(target.zig, '2.17');
  for (const target of currentMatrix.filter((target) => target.key.startsWith('linux'))) assert.equal(target.zig, '2.34');
  assert.deepEqual(currentMatrix.filter((target) => !target.key.startsWith('linux')), defaultMatrix.filter((target) => !target.key.startsWith('linux')));
  for (const invalid of ['2.16', 'wrong', '2.34; echo wrong']) assert.throws(() => buildMatrix(KEYS, invalid), /invalid Linux glibc/);
});


test('explicit source overrides a differing event SHA and constrains a new release plan', async () => {
  const saved = process.env.GITHUB_SHA;
  process.env.GITHUB_SHA = 'b'.repeat(40);
  try {
    const calls = [];
    const exec = (file, args) => { calls.push([file, args]); return ''; };
    const selected = releaseCommit('1.2.3', null, exec, canonical.commit);
    assert.equal(selected, canonical.commit);
    assert.deepEqual(calls, [['git', ['ls-remote', '--refs', 'origin', 'refs/tags/v1.2.3']]]);
    const result = await deliveryPlan({ name: 'tool', version: '1.2.3' }, Array(6).fill(null), null, null,
      { repository: canonical.repository, commit: selected, sourceSha: selected, wantsRegistry: false });
    assert.deepEqual(result.canonical, canonical);
    assert.equal(result.done.publish, true);
    assert.equal(releaseCommit('1.2.3', null), process.env.GITHUB_SHA, 'omitted source retains event fallback');
    assert.equal(releaseCommit('1.2.3', null, exec, ''), process.env.GITHUB_SHA, 'empty source retains event fallback');
  } finally {
    if (saved === undefined) delete process.env.GITHUB_SHA; else process.env.GITHUB_SHA = saved;
  }
});

test('source-sha rejects refs, short hashes, uppercase and whitespace', () => {
  assert.equal(selectedSource(), '');
  assert.equal(selectedSource(canonical.commit), canonical.commit);
  for (const source of ['main', 'refs/heads/main', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'a'.repeat(40) + '\n', ' ']) {
    assert.throws(() => selectedSource(source), /exact lowercase 40-hex/);
    assert.throws(() => releaseCommit('1.2.3', null, () => { throw new Error('must not reach git'); }, source), /exact lowercase 40-hex/);
  }
});

test('wrong selected checkout and malformed selection fail the real planner before manifest reads', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-checkout-'));
  const cli = resolve('scripts/release.mjs');
  try {
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture', '--allow-empty']);
    const actual = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    verifyCheckout(actual, (file, args, options) => execFileSync(file, args, { ...options, cwd: root }));
    for (const [source, pattern] of [[canonical.commit, /checkout differs/], ['main', /exact lowercase 40-hex/]]) {
      const result = spawnSync(process.execPath, [cli, 'plan'], { cwd: root, encoding: 'utf8', env: { ...process.env, SOURCE_SHA: source } });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, pattern);
      assert.doesNotMatch(result.stderr, /ENOENT/);
      assert.equal(result.stdout, '', 'no plan outputs before validation');
    }
    for (const command of ['recover', 'cargo', 'identity', 'version', 'stage', 'assets']) {
      const result = spawnSync(process.execPath, [cli, command], { cwd: root, encoding: 'utf8', env: { ...process.env, SOURCE_SHA: '', CANONICAL_SHA: canonical.commit } });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /checkout differs/);
      assert.doesNotMatch(result.stderr, /ENOENT/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('explicit source refuses conflicting npm and digest-verified sidecar provenance', async () => {
  const other = { ...canonical, commit: 'b'.repeat(40) };
  const config = { name: 'tool', version: '1.2.3' };
  const options = { repository: canonical.repository, commit: canonical.commit, sourceSha: canonical.commit, wantsRegistry: false };
  await assert.rejects(deliveryPlan(config, [{ gitHead: other.commit }], null, null, options), /mixed canonical sources/);
  const bytes = Buffer.from(JSON.stringify(nativeIdentity('tool', '1.2.3', KEYS[0], Buffer.from('native'), other)));
  const release = { assets: [{ name: `tool-${KEYS[0]}.identity.json`, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, url: 'https://fixture.test/identity' }] };
  await assert.rejects(deliveryPlan(config, Array(6).fill(null), release, null, options, async () => new Response(bytes)), /mixed canonical sources/);
  await assert.rejects(deliveryPlan(config, [], null, null, { ...options, commit: other.commit }), /release source conflicts/);
  // Existing matching provenance remains a valid no-op, without fetching or relabelling legacy binaries.
  const completeRelease = { assets: requiredAssets('tool', '1.2.3', false, false).map((name) => ({ name })) };
  const result = await deliveryPlan(config, Array(6).fill({ gitHead: canonical.commit }), completeRelease, null, options);
  assert.equal(result.done.publish, false);
  assert.deepEqual(result.canonical, canonical);
});

test('explicit source verifies peeled version tags, including tags surviving a missing release', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-tag-'));
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(['init', '-q']);
    const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test'];
    git([...author, 'commit', '-qm', 'first', '--allow-empty']);
    const first = git(['rev-parse', 'HEAD']);
    git([...author, 'tag', '-a', 'v1.2.3', '-m', 'version']);
    git([...author, 'commit', '-qm', 'second', '--allow-empty']);
    const second = git(['rev-parse', 'HEAD']);
    git(['remote', 'add', 'origin', root]);
    const exec = (file, args, options) => execFileSync(file, args, { ...options, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(releaseCommit('1.2.3', null, exec, first), first);
    assert.equal(releaseCommit('1.2.3', { target_commitish: 'main' }, exec, first), first);
    assert.equal(releaseCommit('1.2.3', { target_commitish: first }, exec, first), first);
    assert.throws(() => releaseCommit('1.2.3', null, exec, second), /version tag source conflicts/);
    assert.throws(() => releaseCommit('1.2.3', { target_commitish: second }, exec, first), /GitHub release source conflicts/);
    assert.equal(releaseCommit('9.9.9', null, exec, second), second, 'unused version selects explicit source');
    assert.throws(() => releaseCommit('9.9.9', { target_commitish: first }, exec, first), /version tag source is absent/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('two source cuts in one run retain isolated native inventories for npm and Docker', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-artifacts-'));
  const sources = [canonical.commit, 'b'.repeat(40)];
  try {
    // One run's shared inventory contains both cuts with every platform.
    for (const source of sources) for (const key of KEYS) {
      const dir = join(root, nativeArtifactName(source, key));
      mkdirSync(dir);
      writeFileSync(join(dir, 'identity.json'), JSON.stringify({ source, key }));
    }
    const allNames = sources.flatMap((source) => KEYS.map((key) => nativeArtifactName(source, key)));
    assert.equal(new Set(allNames).size, 10, 'v4 artifact names do not collide');
    for (const source of sources) {
      const publish = join(root, `publish-${source}`), docker = join(root, `docker-${source}`);
      // Model download-artifact's source-prefixed pattern in separate job roots.
      for (const [destination, keys] of [[publish, KEYS], [docker, KEYS.filter((key) => key.startsWith('linux'))]]) {
        for (const key of keys) {
          const name = nativeArtifactName(source, key);
          mkdirSync(join(destination, name), { recursive: true });
          writeFileSync(join(destination, name, 'identity.json'), readFileSync(join(root, name, 'identity.json')));
        }
        normalizeArtifacts(source, keys, destination);
        for (const key of keys) assert.deepEqual(JSON.parse(readFileSync(join(destination, `native-${key}`, 'identity.json'))), { source, key });
        assert.throws(() => normalizeArtifacts(source, keys, destination), /missing scoped native artifact or conflicting/);
      }
    }
    // Even a mixed inventory cannot select the other cut; its original bytes remain untouched.
    normalizeArtifacts(sources[0], KEYS, root);
    for (const key of KEYS) {
      assert.deepEqual(JSON.parse(readFileSync(join(root, `native-${key}`, 'identity.json'))), { source: sources[0], key });
      assert.ok(existsSync(join(root, nativeArtifactName(sources[1], key))));
    }
    assert.throws(() => nativeArtifactName('main', KEYS[0]), /exact lowercase/);
    assert.throws(() => nativeArtifactName(canonical.commit, 'wrong'), /invalid native artifact/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('planner entrypoint emits the selected source, not the event SHA, and legacy empty selection still works', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-plan-'));
  const cli = resolve('scripts/release.mjs');
  const event = 'b'.repeat(40);
  const write = (dir, value) => { mkdirSync(join(root, dir), { recursive: true }); writeFileSync(join(root, dir, 'package.json'), JSON.stringify(value)); };
  try {
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture', '--allow-empty']);
    const selected = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    for (const key of KEYS) write(`packages/npm/${key}`, { name: `@x/tool-${key}`, version: '1.2.3' });
    write('packages/tool', { name: '@x/tool', version: '1.2.3', optionalDependencies: Object.fromEntries(KEYS.map((key) => [`@x/tool-${key}`, '1.2.3'])) });
    const preload = join(root, 'offline fixture #.mjs');
    writeFileSync(preload, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = cp.execFileSync;
cp.execFileSync = (file, args, options) => {
  if (file === 'cargo') return JSON.stringify({ packages: [{ name: 'tool', version: '1.2.3' }] });
  if (file === 'git' && args[0] === 'ls-remote') return '';
  return original(file, args, options);
};
syncBuiltinESMExports();
globalThis.fetch = async () => new Response('{}', { status: 404 });
`);
    const env = { ...process.env, NAME: 'tool', PKG: '@x/tool', DIR: '', NATIVES: '', CARGO: '', ALIASES: '', MCP_NAME: '', MCPB: '', IMAGE: '', VERSION_ARG: '', RELEASE_PLATFORMS: '', LINUX_GLIBC: '', GITHUB_REPOSITORY: canonical.repository, GITHUB_SHA: event, CANONICAL_SHA: '', GITHUB_OUTPUT: '' };
    for (const [source, expected] of [[selected, selected], ['', event], [undefined, event]]) {
      const input = { ...env };
      if (source === undefined) delete input.SOURCE_SHA; else input.SOURCE_SHA = source;
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, 'plan'], { cwd: root, encoding: 'utf8', env: input });
      assert.equal(result.status, 0, result.stderr);
      const outputs = Object.fromEntries(result.stdout.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
      assert.equal(outputs.canonical, expected);
      assert.equal(outputs.version, '1.2.3');
      assert.equal(outputs.publish, 'true');
      assert.equal(JSON.parse(outputs.matrix).include.length, KEYS.length);
    }
    const artifacts = join(root, 'artifacts', nativeArtifactName(selected, KEYS[0]));
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, 'identity.json'), 'selected native');
    const staged = spawnSync(process.execPath, [cli, 'artifacts', KEYS[0]], { cwd: root, encoding: 'utf8', env: { ...env, SOURCE_SHA: '', CANONICAL_SHA: selected } });
    assert.equal(staged.status, 0, staged.stderr);
    assert.equal(readFileSync(join(root, 'artifacts', `native-${KEYS[0]}`, 'identity.json'), 'utf8'), 'selected native');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
