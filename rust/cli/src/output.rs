//! Project only the requested result, masking addresses and credential-shaped
//! material even inside untrusted object keys, names and server messages.
use crate::{Error, Result};
use serde_json::Value;
use std::io::Write;

const HIDDEN: &str = "[redacted]";
const MASKED: &str = "[masked BLE address]";

fn pattern(bytes: &[u8], len: usize, sep: impl Fn(usize, u8) -> bool) -> bool {
    bytes.len() >= len
        && !bytes.get(len).is_some_and(u8::is_ascii_hexdigit)
        && bytes[..len].iter().enumerate().all(|(i, &b)| sep(i, b))
}

pub fn text(input: &str) -> String {
    let b = input.as_bytes();
    let mut result = String::new();
    let (mut start, mut i) = (0, 0);
    while i < b.len() {
        let rest = &b[i..];
        let (n, replacement) = if rest.len() >= 38
            && rest[..6].eq_ignore_ascii_case(b"dp200-")
            && rest[6..38].iter().all(u8::is_ascii_hexdigit)
            && !rest.get(38).is_some_and(u8::is_ascii_hexdigit)
        {
            (38, HIDDEN)
        } else if !b[i].is_ascii_hexdigit() {
            i += 1;
            continue;
        } else if pattern(rest, 36, |j, c| {
            if matches!(j, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        }) {
            // A UUID ends in 12 hex digits too. Do not hide capture IDs.
            i += 36;
            continue;
        } else if pattern(rest, 17, |j, c| {
            if j % 3 == 2 {
                matches!(c, b':' | b'-')
            } else {
                c.is_ascii_hexdigit()
            }
        }) {
            (17, MASKED)
        } else {
            let n = rest.iter().take_while(|c| c.is_ascii_hexdigit()).count();
            if n >= 64 {
                (n, HIDDEN)
            } else if n == 12 {
                (n, MASKED)
            } else {
                i += n;
                continue;
            }
        };
        // Only cut at ASCII matches. Every intervening UTF-8 sequence stays intact.
        result.push_str(&input[start..i]);
        result.push_str(replacement);
        i += n;
        start = i;
    }
    result.push_str(&input[start..]);
    result
}

fn mask(input: &mut Value) {
    match input {
        Value::String(s) => *s = text(s),
        Value::Array(items) => items.iter_mut().for_each(mask),
        Value::Object(map) => {
            let mut renamed = Vec::new();
            for (key, item) in map.iter_mut() {
                match key.to_ascii_lowercase().as_str() {
                    "address" => *item = MASKED.into(),
                    "authorization" | "token" | "dp200_api_token" | "idempotency-key" => {
                        *item = HIDDEN.into()
                    }
                    _ => mask(item),
                }
                let safe = text(key);
                if safe != *key {
                    renamed.push((key.clone(), safe));
                }
            }
            for (old, safe) in renamed {
                if let Some(item) = map.remove(&old) {
                    map.insert(safe, item);
                }
            }
        }
        _ => {}
    }
}

pub fn print(writer: &mut impl Write, mut value: Value) -> Result<()> {
    mask(&mut value);
    let mut bytes =
        serde_json::to_vec_pretty(&value).map_err(|_| Error::http("invalid JSON output"))?;
    bytes.push(b'\n');
    writer
        .write_all(&bytes)
        .and_then(|()| writer.flush())
        .map_err(|_| Error::transport("could not write output; inspect state and do not retry"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn redaction_preserves_non_secret_identifiers() {
        let id = "12345678-1234-1234-1234-123456789abc";
        let session = "acdc".repeat(8);
        assert_eq!(
            text(&format!("电源/{id} #{session}")),
            format!("电源/{id} #{session}")
        );
        for addr in ["AA-BB-CC-DD-EE-FF", "aa:BB:cc:DD:ee:FF", "aAbBCcDdeEfF"] {
            assert_eq!(
                text(&format!("名称 DP200-{addr}温度")),
                format!("名称 DP200-{MASKED}温度")
            );
        }
        let mut obj = json!({"DP200-AABBCCDDEEFF":[{"aDdReSs":null, "tOkEn":"x", "sub":format!("dp200-{session}")}],"s":"b".repeat(68)});
        mask(&mut obj);
        assert_eq!(
            obj,
            json!({"DP200-[masked BLE address]":[{"aDdReSs":MASKED,"tOkEn":HIDDEN,"sub":HIDDEN}],"s":HIDDEN})
        );
    }
}
