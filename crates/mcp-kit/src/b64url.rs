//! Minimal zero-dependency RFC 4648 §5 base64url (unpadded) codec.

const ALPHA: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub(crate) fn encode(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let v = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHA[((v >> 18) & 63) as usize] as char);
        out.push(ALPHA[((v >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(ALPHA[((v >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(ALPHA[(v & 63) as usize] as char);
        }
    }
    out
}

pub(crate) fn decode(input: &str) -> Result<Vec<u8>, ()> {
    let b = input.as_bytes();
    let rem = b.len() % 4;
    if crate::kit_policy::mk_b64_rem_valid(rem as u64) == 0 {
        return Err(());
    }
    let val = |c: u8| -> Result<u8, ()> {
        let v = crate::kit_policy::mk_b64_val_or_64(u64::from(c));
        if v < 64 {
            Ok(v as u8)
        } else {
            Err(())
        }
    };
    let mut out = Vec::with_capacity((b.len() * 3) / 4);
    let mut i = 0;
    while i + 4 <= b.len() {
        let (a, c, d, e) = (val(b[i])?, val(b[i + 1])?, val(b[i + 2])?, val(b[i + 3])?);
        let v = (u32::from(a) << 18) | (u32::from(c) << 12) | (u32::from(d) << 6) | u32::from(e);
        out.push((v >> 16) as u8);
        out.push((v >> 8) as u8);
        out.push(v as u8);
        i += 4;
    }
    if rem == 2 {
        let (a, c) = (val(b[i])?, val(b[i + 1])?);
        if crate::kit_policy::mk_b64_pad_bits_ok(rem as u64, u64::from(c)) == 0 {
            return Err(());
        }
        out.push((a << 2) | (c >> 4));
    } else if rem == 3 {
        let (a, c, d) = (val(b[i])?, val(b[i + 1])?, val(b[i + 2])?);
        if crate::kit_policy::mk_b64_pad_bits_ok(rem as u64, u64::from(d)) == 0 {
            return Err(());
        }
        out.push((a << 2) | (c >> 4));
        out.push((c << 4) | (d >> 2));
    }
    Ok(out)
}
