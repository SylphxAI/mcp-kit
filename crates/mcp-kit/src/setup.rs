//! `setup`: register an MCP server with the clients installed on this
//! machine, and optionally add a Claude Code hook. Every change is idempotent
//! and reported.

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::process::Command;

mod launch;

/// The server to register: `npx -y <package> <args…>` under `name`.
#[derive(Debug, Clone)]
pub struct Server {
    pub name: String,
    pub package: String,
    pub args: Vec<String>,
}

impl Server {
    /// The npm launch command. On Windows, `npx` runs through `cmd /c`.
    pub fn launch(&self) -> (String, Vec<String>) {
        let mut base = vec!["-y".to_string(), self.package.clone()];
        base.extend(self.args.iter().cloned());
        if cfg!(windows) {
            let mut a = vec!["/c".to_string(), "npx".to_string()];
            a.extend(base);
            ("cmd".into(), a)
        } else {
            ("npx".into(), base)
        }
    }

    /// Pick a launch command for the current installation. Pass the native
    /// executable's name and, if published on PyPI, the distribution name.
    /// Persistent installs use an absolute path so the client does not need
    /// the setup shell's PATH. npm installs keep the npm launch command.
    pub fn launch_detected(&self, binary: &str, pypi_package: Option<&str>) -> (String, Vec<String>) {
        launch::detect(
            self, binary, pypi_package, std::env::current_exe().ok().as_deref(),
            &launch::path_entries(), launch::uv_cache().as_deref(),
        )
    }
}

#[derive(Debug, Clone, Default)]
pub struct Options {
    pub dry_run: bool,
    pub remove: bool,
    /// Only these client IDs (e.g. `cursor`, `codex`); unknown IDs are errors.
    /// With `None`, use every detected client.
    pub clients: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Format {
    /// `{ "mcpServers": { name: {command, args} } }`
    McpServers,
    /// VS Code: `{ "servers": { name: {type, command, args} } }`
    VsCode,
    /// Claude Code user config: mcpServers with `type: stdio`
    ClaudeJson,
    /// Codex `config.toml`: `[mcp_servers.name]`
    CodexToml,
}

struct Client {
    id: &'static str,
    label: &'static str,
    detect: PathBuf,
    config: PathBuf,
    format: Format,
}

/// Whether `bin` is on PATH.
pub fn on_path(bin: &str) -> bool {
    launch::candidates(bin, &launch::path_entries()).any(|p| p.is_file())
}

/// Whether `bin` is on PATH outside temporary npm and uv environments.
pub fn installed(bin: &str) -> bool {
    let cache = launch::uv_cache();
    launch::candidates(bin, &launch::path_entries()).any(|p| p.is_file() && launch::persistent(&p, cache.as_deref()))
}

fn clients(home: &Path, config: &Path, codex_on_path: bool) -> Vec<Client> {
    let c = |id, label, detect: PathBuf, config: PathBuf, format| Client { id, label, detect, config, format };
    let antigravity_config = home.join(".gemini/config");
    let antigravity_cli = home.join(".gemini/antigravity-cli");
    vec![
        c("claude-code", "Claude Code", home.join(".claude"), home.join(".claude.json"), Format::ClaudeJson),
        // Codex may be installed without a config dir yet.
        c("codex", "Codex", if codex_on_path { home.to_path_buf() } else { home.join(".codex") }, home.join(".codex/config.toml"), Format::CodexToml),
        c("cursor", "Cursor", home.join(".cursor"), home.join(".cursor/mcp.json"), Format::McpServers),
        c("vscode", "VS Code", config.join("Code/User"), config.join("Code/User/mcp.json"), Format::VsCode),
        c("vscode-insiders", "VS Code Insiders", config.join("Code - Insiders/User"), config.join("Code - Insiders/User/mcp.json"), Format::VsCode),
        c("claude-desktop", "Claude Desktop", config.join("Claude"), config.join("Claude/claude_desktop_config.json"), Format::McpServers),
        c("windsurf", "Windsurf", home.join(".codeium/windsurf"), home.join(".codeium/windsurf/mcp_config.json"), Format::McpServers),
        c("gemini", "Gemini CLI", home.join(".gemini"), home.join(".gemini/settings.json"), Format::McpServers),
        // The CLI can create its own directory before the shared global config exists.
        c(
            "antigravity",
            "Antigravity",
            if antigravity_cli.is_dir() {
                antigravity_cli
            } else {
                antigravity_config.clone()
            },
            antigravity_config.join("mcp_config.json"),
            Format::McpServers,
        ),
    ]
}

#[derive(Debug, PartialEq, Eq)]
pub enum Change {
    Unchanged,
    Wrote(&'static str),
}

/// Register (or remove) the server in the selected clients, or auto-detect clients.
/// Unknown client IDs are errors before any configuration is changed.
/// Returns how many clients changed, printing one line per client.
pub fn run(server: &Server, opts: &Options) -> Result<usize> {
    run_with(server, opts, || server.launch(), None)
}

/// Like `run`, but pick a launch command for the current installation.
/// Pass the executable name and optionally its PyPI distribution name.
/// Updates and removes only matching stdio launches. Conflicts are reported
/// without running or changing the existing command.
pub fn run_detected(server: &Server, opts: &Options, binary: &str, pypi_package: Option<&str>) -> Result<usize> {
    run_with(server, opts, || server.launch_detected(binary, pypi_package), Some((binary, pypi_package)))
}

fn run_with(
    server: &Server,
    opts: &Options,
    launch: impl FnOnce() -> (String, Vec<String>),
    detected: Option<(&str, Option<&str>)>,
) -> Result<usize> {
    let home = dirs::home_dir().unwrap_or_default();
    let config = dirs::config_dir().unwrap_or_else(|| home.join(".config"));
    let claude = detected.map(|_| {
        std::env::var_os("CLAUDE_CONFIG_DIR").filter(|p| !p.is_empty())
            .map_or_else(|| home.clone(), PathBuf::from).join(".claude.json")
    });
    run_in(server, opts, &home, &config, on_path, launch, claude.as_deref().zip(detected))
}

fn validate_client_ids(ids: &[String], clients: &[Client]) -> Result<()> {
    let Some(unknown) = ids.iter().find(|id| !clients.iter().any(|c| c.id == id.as_str())) else {
        return Ok(());
    };
    let supported = clients.iter().map(|c| c.id).collect::<Vec<_>>().join(", ");
    let matches: Vec<_> = clients
        .iter()
        .filter(|c| !unknown.is_empty() && c.id.starts_with(unknown.as_str()))
        .map(|c| format!("{:?}", c.id))
        .collect();
    let hint = match matches.split_last() {
        Some((last, [])) => format!(" Did you mean {last}?"),
        Some((last, rest)) => format!(" Did you mean {} or {last}?", rest.join(", ")),
        None => String::new(),
    };
    bail!("Unknown MCP client ID {unknown:?}. Supported client IDs: {supported}.{hint}");
}

fn run_in(
    server: &Server,
    opts: &Options,
    home: &Path,
    config: &Path,
    on_path: impl Fn(&str) -> bool,
    launch: impl FnOnce() -> (String, Vec<String>),
    detected: Option<(&Path, (&str, Option<&str>))>,
) -> Result<usize> {
    let clients = clients(home, config, on_path("codex"));
    if let Some(ids) = &opts.clients {
        validate_client_ids(ids, &clients)?;
    }

    let selected = launch();
    let (cmd, args) = &selected;
    let claude_config = detected.map(|(path, _)| path);
    // Only exact commands generated for this server establish ownership.
    // Removal uses the same identities as migration, never just the name.
    let known = detected.map(|(_, (binary, package))| {
        let mut launches = vec![server.launch(), selected.clone()];
        if let Some(package) = package {
            launches.push(launch::uvx(server, binary, package));
        }
        launches
    });
    let mut touched = 0;
    let mut found = 0;
    for mut c in clients {
        if let Some(path) = claude_config.filter(|_| c.id == "claude-code") {
            c.config = path.into();
            if c.config.is_file() || on_path("claude") {
                c.detect = home.into();
            }
        }
        match &opts.clients {
            Some(only) if !only.iter().any(|o| o == c.id) => continue,
            None if !c.detect.exists() => continue,
            _ => {}
        }
        found += 1;
        let res = if c.id == "claude-code" && claude_config.is_none() && on_path("claude") {
            claude_cli(&server.name, cmd, args, opts)
        } else if c.format == Format::CodexToml {
            edit_codex(&c.config, &server.name, cmd, args, opts, known.as_deref())
        } else {
            edit_json(&c.config, c.format, &server.name, cmd, args, opts, known.as_deref())
        };
        match res {
            Ok(Change::Unchanged) => println!("  = {:<17} already configured ({})", c.label, c.config.display()),
            Ok(Change::Wrote(what)) => {
                touched += 1;
                println!("  + {:<17} {} {}", c.label, describe(what, opts.dry_run), c.config.display());
            }
            Err(e) => println!("  ! {:<17} {e}", c.label),
        }
    }
    if found == 0 {
        if opts.remove {
            println!("  No MCP clients detected.");
        } else {
            println!("  No MCP clients detected. Add this to your client's MCP config:");
            println!("{}", json!({"mcpServers": { &server.name: {"command": cmd, "args": args}}}));
        }
    }
    Ok(touched)
}

/// "wrote" becomes "would be written to" in a dry run.
pub fn describe(what: &str, dry_run: bool) -> String {
    if dry_run {
        format!("would be {}", what.replace("wrote", "written to"))
    } else {
        what.to_string()
    }
}

fn entry(fmt: Format, cmd: &str, args: &[String]) -> Value {
    match fmt {
        Format::McpServers => json!({"command": cmd, "args": args}),
        _ => json!({"type": "stdio", "command": cmd, "args": args}),
    }
}

fn read_json(path: &Path) -> Result<Value> {
    if !path.exists() {
        return Ok(json!({}));
    }
    let txt = std::fs::read_to_string(path)?;
    if txt.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&txt).map_err(|e| anyhow!("cannot parse {} ({e}); edit it by hand", path.display()))
}

fn write_json(path: &Path, v: &Value) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("mcp-kit-tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(v)? + "\n")?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

type Launch = (String, Vec<String>);

fn edit_json(path: &Path, fmt: Format, name: &str, cmd: &str, args: &[String], opts: &Options, known: Option<&[Launch]>) -> Result<Change> {
    let mut root = read_json(path)?;
    let key = if fmt == Format::VsCode { "servers" } else { "mcpServers" };
    let obj = root.as_object_mut().ok_or_else(|| anyhow!("{} is not a JSON object", path.display()))?;
    let servers = obj.entry(key).or_insert_with(|| Value::Object(Map::new()));
    let servers = servers.as_object_mut().ok_or_else(|| anyhow!("`{key}` is not an object"))?;
    let existing = servers.get(name);
    if let (Some(known), Some(old)) = (known, existing) {
        if old.get("type").is_some_and(|t| t != "stdio")
            || ["url", "serverUrl", "httpUrl", "transport"].iter().any(|k| old.get(k).is_some())
            || !known.iter().any(|(c, a)| old.get("command") == Some(&json!(c)) && old.get("args") == Some(&json!(a)))
        {
            bail!("leaving unrecognized registration `{name}` unchanged");
        }
    }
    if opts.remove {
        if servers.remove(name).is_none() {
            return Ok(Change::Unchanged);
        }
    } else {
        let mut want = entry(fmt, cmd, args);
        if let Some(old) = existing.filter(|_| known.is_some()) {
            let mut merged = old.clone();
            merged.as_object_mut().unwrap().extend(want.as_object().unwrap().clone());
            want = merged;
        }
        if servers.get(name) == Some(&want) {
            return Ok(Change::Unchanged);
        }
        servers.insert(name.into(), want);
    }
    if !opts.dry_run {
        write_json(path, &root)?;
    }
    Ok(Change::Wrote(if opts.remove { "removed from" } else { "wrote" }))
}

fn edit_codex(path: &Path, name: &str, cmd: &str, args: &[String], opts: &Options, known: Option<&[Launch]>) -> Result<Change> {
    use toml_edit::{value, Array, DocumentMut, Item, Table};
    let txt = if path.exists() { std::fs::read_to_string(path)? } else { String::new() };
    let mut doc: DocumentMut = txt.parse().map_err(|e| anyhow!("cannot parse {}: {e}", path.display()))?;
    if !doc.contains_key("mcp_servers") {
        let mut t = Table::new();
        t.set_implicit(true);
        doc["mcp_servers"] = Item::Table(t);
    }
    let servers = doc["mcp_servers"].as_table_mut().ok_or_else(|| anyhow!("mcp_servers is not a table"))?;
    if let (Some(known), Some(old)) = (known, servers.get(name)) {
        let owned = old.as_table().is_some_and(|t| {
            t.get("type").is_none_or(|v| v.as_str() == Some("stdio"))
                && !t.contains_key("url") && !t.contains_key("transport")
                && known.iter().any(|(c, a)| {
                    t.get("command").and_then(Item::as_str) == Some(c)
                        && t.get("args").and_then(Item::as_array).is_some_and(|items| {
                            items.iter().map(|v| v.as_str()).eq(a.iter().map(|s| Some(s.as_str())))
                        })
                })
        });
        if !owned {
            bail!("leaving unrecognized registration `{name}` unchanged");
        }
    }
    if opts.remove {
        if servers.remove(name).is_none() {
            return Ok(Change::Unchanged);
        }
    } else {
        let same = servers.get(name).and_then(|t| t.as_table()).is_some_and(|t| {
            t.get("command").and_then(|c| c.as_str()) == Some(cmd)
                && t.get("args").and_then(|a| a.as_array()).map(|a| a.iter().filter_map(|x| x.as_str()).map(String::from).collect::<Vec<_>>())
                    == Some(args.to_vec())
        });
        if same {
            return Ok(Change::Unchanged);
        }
        let mut t = servers.get(name).filter(|_| known.is_some()).and_then(Item::as_table).cloned().unwrap_or_default();
        t["command"] = value(cmd);
        t["args"] = value(args.iter().map(String::as_str).collect::<Array>());
        servers.insert(name, Item::Table(t));
    }
    if !opts.dry_run {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, doc.to_string())?;
    }
    Ok(Change::Wrote(if opts.remove { "removed from" } else { "wrote" }))
}

fn claude_cli(name: &str, cmd: &str, args: &[String], opts: &Options) -> Result<Change> {
    let exists = Command::new("claude").args(["mcp", "get", name]).output().is_ok_and(|o| o.status.success());
    if opts.remove {
        if !exists {
            return Ok(Change::Unchanged);
        }
        if !opts.dry_run {
            run_ok(Command::new("claude").args(["mcp", "remove", "--scope", "user", name]))?;
        }
        return Ok(Change::Wrote("removed (claude mcp remove) from"));
    }
    if exists {
        return Ok(Change::Unchanged);
    }
    if !opts.dry_run {
        run_ok(Command::new("claude").args(["mcp", "add", "--scope", "user", name, "--", cmd]).args(args))?;
    }
    Ok(Change::Wrote("added (claude mcp add --scope user) to"))
}

fn run_ok(c: &mut Command) -> Result<()> {
    let out = c.output()?;
    if !out.status.success() {
        bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

/// A Claude Code hook: run `command` before the tools in `matcher`.
#[derive(Debug, Clone)]
pub struct Hook {
    /// Hook event, e.g. `PreToolUse`.
    pub event: String,
    /// Tool matcher, e.g. `Grep|Glob`.
    pub matcher: String,
    pub command: String,
    /// Text that identifies this hook's command (for updates and removal), e.g. `repomap hook`.
    pub marker: String,
    pub timeout_secs: u64,
}

/// `~/.claude/settings.json`
pub fn claude_settings() -> PathBuf {
    dirs::home_dir().unwrap_or_default().join(".claude").join("settings.json")
}

/// Add, update or remove `hook` in a Claude Code settings file.
pub fn claude_hook(path: &Path, hook: &Hook, opts: &Options) -> Result<Change> {
    let mut root = read_json(path)?;
    let obj = root.as_object_mut().ok_or_else(|| anyhow!("{} is not a JSON object", path.display()))?;
    let hooks = obj.entry("hooks").or_insert_with(|| json!({}));
    let hooks = hooks.as_object_mut().ok_or_else(|| anyhow!("`hooks` is not an object"))?;
    let groups = hooks.entry(hook.event.clone()).or_insert_with(|| json!([]));
    let groups = groups.as_array_mut().ok_or_else(|| anyhow!("`hooks.{}` is not an array", hook.event))?;
    let ours = |g: &Value| {
        g.get("hooks").and_then(|h| h.as_array()).is_some_and(|hs| {
            hs.iter().any(|h| h.get("command").and_then(|c| c.as_str()).is_some_and(|c| c.contains(&hook.marker)))
        })
    };
    let want = json!({"matcher": hook.matcher, "hooks": [{"type": "command", "command": hook.command, "timeout": hook.timeout_secs}]});
    let mine: Vec<usize> = groups.iter().enumerate().filter(|(_, g)| ours(g)).map(|(i, _)| i).collect();
    if opts.remove && mine.is_empty() {
        return Ok(Change::Unchanged);
    }
    if !opts.remove && mine.len() == 1 && groups[mine[0]] == want {
        return Ok(Change::Unchanged);
    }
    for i in mine.into_iter().rev() {
        groups.remove(i);
    }
    if !opts.remove {
        groups.push(want);
    }
    if groups.is_empty() {
        hooks.remove(&hook.event);
    }
    if hooks.is_empty() {
        obj.remove("hooks");
    }
    if !opts.dry_run {
        write_json(path, &root)?;
    }
    Ok(Change::Wrote(if opts.remove { "removed from" } else { "wrote" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_fixture(home: &Path, ids: Option<&[&str]>) -> Result<usize> {
        let server = Server {
            name: "example".into(),
            package: "@example/tool".into(),
            args: vec!["mcp".into()],
        };
        let opts = Options {
            clients: ids.map(|ids| ids.iter().map(|id| (*id).into()).collect()),
            ..Default::default()
        };
        run_in(&server, &opts, home, &home.join("config"), |_| false, || server.launch(), None)
    }

    #[test]
    fn setup_rejects_unknown_client_before_any_writes() {
        let home = tempfile::tempdir().unwrap();
        let supported = clients(home.path(), &home.path().join("config"), false)
            .iter()
            .map(|c| c.id)
            .collect::<Vec<_>>()
            .join(", ");
        for ids in [&["foo"][..], &["claude-code", "foo"][..]] {
            let message = setup_fixture(home.path(), Some(ids)).unwrap_err().to_string();
            assert_eq!(
                message,
                format!("Unknown MCP client ID \"foo\". Supported client IDs: {supported}.")
            );
            assert_eq!(home.path().read_dir().unwrap().count(), 0);
        }
    }

    #[test]
    fn setup_rejects_ambiguous_client_with_hint() {
        let home = tempfile::tempdir().unwrap();
        let message = setup_fixture(home.path(), Some(&["claude"]))
            .unwrap_err()
            .to_string();
        assert!(
            message.starts_with("Unknown MCP client ID \"claude\". Supported client IDs:"),
            "{message}"
        );
        assert!(
            message.ends_with("Did you mean \"claude-code\" or \"claude-desktop\"?"),
            "{message}"
        );
    }

    #[test]
    fn setup_selects_valid_client_even_when_not_detected() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir(home.path().join(".cursor")).unwrap();
        assert_eq!(setup_fixture(home.path(), Some(&["claude-code"])).unwrap(), 1);
        assert!(home.path().join(".claude.json").is_file());
        assert!(!home.path().join(".cursor/mcp.json").exists());
    }

    #[test]
    fn setup_detects_clients_when_no_id_is_specified() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(setup_fixture(home.path(), None).unwrap(), 0);
        std::fs::create_dir(home.path().join(".cursor")).unwrap();
        assert_eq!(setup_fixture(home.path(), None).unwrap(), 1);
        assert!(home.path().join(".cursor/mcp.json").is_file());
        assert!(!home.path().join(".claude.json").exists());
    }

    #[test]
    fn setup_detects_antigravity_separately_from_gemini() {
        for marker in [".gemini/config", ".gemini/antigravity-cli"] {
            let home = tempfile::tempdir().unwrap();
            let gemini = home.path().join(".gemini/settings.json");
            let antigravity = home.path().join(".gemini/config/mcp_config.json");
            std::fs::create_dir(gemini.parent().unwrap()).unwrap();
            assert_eq!(setup_fixture(home.path(), None).unwrap(), 1);
            assert!(gemini.is_file());
            assert!(!antigravity.exists());
            let gemini_settings = std::fs::read(&gemini).unwrap();

            std::fs::create_dir(home.path().join(marker)).unwrap();
            assert_eq!(setup_fixture(home.path(), None).unwrap(), 1);
            let (command, args) = if cfg!(windows) {
                ("cmd", vec!["/c", "npx", "-y", "@example/tool", "mcp"])
            } else {
                ("npx", vec!["-y", "@example/tool", "mcp"])
            };
            assert_eq!(
                read_json(&antigravity).unwrap(),
                json!({"mcpServers": {"example": {"command": command, "args": args}}}),
            );
            assert_eq!(std::fs::read(gemini).unwrap(), gemini_settings);
            assert_eq!(setup_fixture(home.path(), None).unwrap(), 0);
        }
    }

    #[test]
    fn setup_can_select_antigravity_before_detection_and_remove_only_its_entry() {
        let home = tempfile::tempdir().unwrap();
        let antigravity = home.path().join(".gemini/config/mcp_config.json");
        let server = Server {
            name: "example".into(),
            package: "@example/tool".into(),
            args: vec!["mcp".into()],
        };
        let mut opts = Options {
            clients: Some(vec!["antigravity".into()]),
            dry_run: true,
            ..Default::default()
        };
        let run = |opts: &Options| {
            run_in(
                &server,
                opts,
                home.path(),
                &home.path().join("config"),
                |_| false,
                || server.launch(),
                None,
            )
        };
        assert_eq!(run(&opts).unwrap(), 1);
        assert!(!home.path().join(".gemini").exists());
        opts.dry_run = false;
        assert_eq!(run(&opts).unwrap(), 1);
        assert!(!home.path().join(".gemini/settings.json").exists());

        let mut config = read_json(&antigravity).unwrap();
        config["mcpServers"]["other"] = json!({"command": "other"});
        write_json(&antigravity, &config).unwrap();
        opts.remove = true;
        assert_eq!(run(&opts).unwrap(), 1);
        assert_eq!(
            read_json(&antigravity).unwrap(),
            json!({"mcpServers": {"other": {"command": "other"}}}),
        );
        assert_eq!(run(&opts).unwrap(), 0);
    }

    #[test]
    fn detected_setup_replaces_stale_claude_command_without_losing_settings() {
        let home = tempfile::tempdir().unwrap();
        let claude = home.path().join("custom claude/.claude.json");
        let cursor = home.path().join(".cursor/mcp.json");
        let server = Server { name: "app".into(), package: "@example/app".into(), args: vec!["mcp".into()] };
        let (npm, npm_args) = server.launch();
        let old = json!({"mcpServers": {
            "app": {"type": "stdio", "command": npm, "args": npm_args, "env": {"MODE": "local"}},
            "other": {"type": "http", "url": "https://example.com/mcp"}
        }, "retained": true});
        write_json(&claude, &old).unwrap();
        write_json(&cursor, &old).unwrap();
        let mut opts = Options { clients: Some(vec!["claude-code".into()]), dry_run: true, remove: false };
        let run = |opts: &Options| run_in(
            &server, opts, home.path(), home.path(), |bin| bin == "claude",
            || launch::uvx(&server, "app", "app"), Some((&claude, ("app", Some("app")))),
        ).unwrap();
        assert_eq!(run(&opts), 1);
        assert_eq!(read_json(&claude).unwrap(), old);
        opts.dry_run = false;
        assert_eq!(run(&opts), 1);
        let mut expected = old.clone();
        expected["mcpServers"]["app"]["command"] = json!("uvx");
        expected["mcpServers"]["app"]["args"] = json!(["app", "mcp"]);
        assert_eq!(read_json(&claude).unwrap(), expected);
        assert_eq!(run(&opts), 0);
        opts.remove = true;
        opts.dry_run = true;
        assert_eq!(run(&opts), 1);
        assert_eq!(read_json(&claude).unwrap(), expected);
        opts.dry_run = false;
        assert_eq!(run(&opts), 1);
        assert_eq!(run(&opts), 0);
        expected["mcpServers"].as_object_mut().unwrap().remove("app");
        assert_eq!(read_json(&claude).unwrap(), expected);
        assert_eq!(read_json(&cursor).unwrap(), old);
    }

    #[test]
    fn legacy_replaces_by_name_but_detected_requires_owned_stdio_for_add_and_remove() {
        let home = tempfile::tempdir().unwrap();
        let claude = home.path().join(".claude.json");
        let server = Server { name: "app".into(), package: "@example/app".into(), args: vec!["mcp".into()] };
        let (cmd, args) = server.launch();
        for old in [
            json!({"type":"http", "command":cmd, "args":args}),
            json!({"url":"https://example.org", "command":cmd, "args":args}),
            json!({"command":"/elsewhere/app", "args":["mcp"]}),
            json!({"command":"npx", "args":["-y","other","mcp"]}),
            json!({"command":"uvx", "args":["--from","other","app","mcp"]}),
            json!({"command":cmd, "args":["different"]}),
            json!({"type":"stdio"}),
        ] {
            let mut original = json!({"mcpServers":{"app":old}});
            original["mcpServers"]["app"]["env"] = json!({"MODE":"private"});
            for remove in [false, true] {
                let opts = Options { clients: Some(vec!["claude-code".into()]), remove, dry_run: false };
                write_json(&claude, &original).unwrap();
                let before = std::fs::read(&claude).unwrap();
                let run = |detected| run_in(&server, &opts, home.path(), home.path(), |_| false,
                    || server.launch(), detected).unwrap();
                assert_eq!(run(Some((&claude, ("app", Some("example-app"))))), 0);
                assert_eq!(std::fs::read(&claude).unwrap(), before);
                assert_eq!(run(None), 1);
                let expected = if remove { json!({}) } else { json!({"app":entry(Format::ClaudeJson, &cmd, &args)}) };
                assert_eq!(read_json(&claude).unwrap()["mcpServers"], expected);
            }
        }
    }

    #[test]
    fn detected_clients_preserve_foreign_entries_and_keep_owned_settings_on_migration() {
        let home = tempfile::tempdir().unwrap();
        let cursor = home.path().join(".cursor/mcp.json");
        let codex = home.path().join(".codex/config.toml");
        let server = Server { name: "app".into(), package: "@example/app".into(), args: vec!["mcp".into()] };
        let run = |remove| {
            let opts = Options { clients: Some(vec!["cursor".into(), "codex".into()]), remove, dry_run: false };
            run_in(&server, &opts, home.path(), home.path(), |_| false, || server.launch(),
                Some((home.path(), ("app", Some("example-app"))))).unwrap()
        };
        std::fs::create_dir(codex.parent().unwrap()).unwrap();
        for package in ["other", "example-app"] {
            let args = json!(["--from",package,"app","mcp"]);
            let old = json!({"mcpServers":{"app":{"command":"uvx","args":args,"env":{"MODE":"local"}}}});
            write_json(&cursor, &old).unwrap();
            let text = format!("[mcp_servers.app]\ncommand='uvx'\nargs={args}\n[mcp_servers.app.env]\nMODE='local'\n");
            std::fs::write(&codex, &text).unwrap();
            if package == "other" {
                assert_eq!(run(false), 0);
                assert_eq!(run(true), 0);
                assert_eq!(read_json(&cursor).unwrap(), old);
                assert_eq!(std::fs::read_to_string(&codex).unwrap(), text);
            } else {
                assert_eq!(run(false), 2);
                assert_eq!(run(false), 0);
                assert_eq!(read_json(&cursor).unwrap()["mcpServers"]["app"]["env"]["MODE"], "local");
                let doc = std::fs::read_to_string(&codex).unwrap().parse::<toml_edit::DocumentMut>().unwrap();
                assert_eq!(doc["mcp_servers"]["app"]["env"]["MODE"].as_str(), Some("local"));
                assert_eq!(run(true), 2);
            }
        }
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mcp-kit-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn json_and_toml_edits_are_idempotent() {
        let d = tmp("edit");
        let args = vec!["-y".to_string(), "@x/y".to_string(), "mcp".to_string()];
        let opts = Options::default();
        let json_path = d.join("mcp.json");
        std::fs::write(&json_path, r#"{"mcpServers":{"other":{"command":"x"}}}"#).unwrap();
        assert!(matches!(edit_json(&json_path, Format::McpServers, "y", "npx", &args, &opts, None).unwrap(), Change::Wrote(_)));
        assert_eq!(edit_json(&json_path, Format::McpServers, "y", "npx", &args, &opts, None).unwrap(), Change::Unchanged);
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&json_path).unwrap()).unwrap();
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        let toml = d.join("config.toml");
        std::fs::write(&toml, "model = \"o3\"\n").unwrap();
        assert!(matches!(edit_codex(&toml, "y", "npx", &args, &opts, None).unwrap(), Change::Wrote(_)));
        assert_eq!(edit_codex(&toml, "y", "npx", &args, &opts, None).unwrap(), Change::Unchanged);
        assert!(std::fs::read_to_string(&toml).unwrap().contains("model = \"o3\""));
        let remove = Options { remove: true, ..Default::default() };
        assert!(matches!(edit_codex(&toml, "y", "npx", &args, &remove, None).unwrap(), Change::Wrote(_)));
        assert!(!std::fs::read_to_string(&toml).unwrap().contains("[mcp_servers.y]"));
    }

    #[test]
    fn hook_is_idempotent_and_removable() {
        let d = tmp("hook");
        let path = d.join("settings.json");
        std::fs::write(&path, r#"{"model":"opus","hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"x"}]}]}}"#).unwrap();
        let hook = |cmd: &str| Hook { event: "PreToolUse".into(), matcher: "Grep|Glob".into(), command: cmd.into(), marker: "y hook".into(), timeout_secs: 10 };
        let opts = Options::default();
        assert!(matches!(claude_hook(&path, &hook("y hook"), &opts).unwrap(), Change::Wrote(_)));
        assert_eq!(claude_hook(&path, &hook("y hook"), &opts).unwrap(), Change::Unchanged);
        // A new command replaces the entry instead of adding a second one.
        assert!(matches!(claude_hook(&path, &hook("npx -y y hook"), &opts).unwrap(), Change::Wrote(_)));
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["hooks"]["PreToolUse"].as_array().unwrap().len(), 2);
        assert_eq!(v["model"], "opus");
        let remove = Options { remove: true, ..Default::default() };
        assert!(matches!(claude_hook(&path, &hook("y hook"), &remove).unwrap(), Change::Wrote(_)));
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["hooks"]["PreToolUse"][0]["matcher"], "Bash");
        assert_eq!(describe("wrote", true), "would be written to");
    }
}
