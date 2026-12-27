use crate::{Error, MAX_BODY, MAX_RESPONSE, Result};
use std::io::{self, BufRead, Read};

pub(super) fn validate(
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    key: Option<&str>,
) -> Result<()> {
    if body.is_some_and(|b| b.len() > MAX_BODY) {
        return Err(Error::usage("request body exceeds the API 64 KiB limit"));
    }
    let valid = match (method, body, key) {
        ("GET", None, None) => true,
        ("POST" | "PUT", Some(_), Some(k)) => {
            (16..=128).contains(&k.len())
                && k.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
        }
        _ => false,
    };
    if !valid
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.contains(['#', '\\'])
        || !path.bytes().all(|c| c.is_ascii_graphic())
    {
        return Err(Error::usage("invalid local API request"));
    }
    Ok(())
}

pub(super) fn headers(
    port: u16,
    method: &str,
    path: &str,
    auth: &str,
    body: Option<&[u8]>,
    key: Option<&str>,
) -> String {
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {auth}\r\nAccept: application/json\r\nAccept-Encoding: identity\r\nConnection: close\r\n"
    );
    if let (Some(data), Some(id)) = (body, key) {
        head.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\nIdempotency-Key: {id}\r\n",
            data.len()
        ));
    }
    head.push_str("\r\n");
    head
}

const MAX_HEADERS: usize = 64 * 1024;
fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

// Bound the allocation before read_until, including for an unterminated line.
fn line(reader: &mut impl BufRead, buf: &mut Vec<u8>, limit: usize) -> io::Result<usize> {
    let n = reader.take(limit as u64).read_until(b'\n', buf)?;
    if n < 2 || !buf.ends_with(b"\r\n") {
        return Err(invalid());
    }
    Ok(n)
}
fn fields(reader: &mut impl BufRead) -> io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    loop {
        let remaining = MAX_HEADERS - buf.len();
        if line(reader, &mut buf, remaining)? == 2 {
            return Ok(buf);
        }
    }
}

fn chunked(reader: &mut impl BufRead) -> io::Result<Vec<u8>> {
    let mut body = Vec::new();
    let mut buf = Vec::new();
    loop {
        buf.clear();
        line(reader, &mut buf, 8192)?;
        if !buf[0].is_ascii_hexdigit() {
            return Err(invalid());
        }
        let httparse::Status::Complete((_, size)) =
            httparse::parse_chunk_size(&buf).map_err(|_| invalid())?
        else {
            return Err(invalid());
        };
        if size == 0 {
            let trailers = fields(reader)?;
            let mut slots = [httparse::EMPTY_HEADER; 100];
            let httparse::Status::Complete((_, headers)) =
                httparse::parse_headers(&trailers, &mut slots).map_err(|_| invalid())?
            else {
                return Err(invalid());
            };
            if headers.iter().any(|h| {
                h.name.eq_ignore_ascii_case("Content-Length")
                    || h.name.eq_ignore_ascii_case("Transfer-Encoding")
            }) {
                return Err(invalid());
            }
            return Ok(body);
        }
        let start = body.len();
        if size > (MAX_RESPONSE - start) as u64 {
            return Ok(Vec::new());
        }
        body.resize(start + size as usize, 0);
        reader.read_exact(&mut body[start..])?;
        let mut end = [0; 2];
        reader.read_exact(&mut end)?;
        if &end != b"\r\n" {
            return Err(invalid());
        }
    }
}

pub(super) fn response(reader: &mut impl BufRead) -> io::Result<(u16, Vec<u8>)> {
    // Bound interim responses separately, and never switch protocols.
    for _ in 0..8 {
        let head = fields(reader)?;
        let mut slots = [httparse::EMPTY_HEADER; 100];
        let mut response = httparse::Response::new(&mut slots);
        if response.parse(&head).map_err(|_| invalid())? != httparse::Status::Complete(head.len()) {
            return Err(invalid());
        }
        let status = response.code.ok_or_else(invalid)?;
        if status < 100 || status == 101 {
            return Err(invalid());
        }
        if status < 200 {
            continue;
        }
        if matches!(status, 204 | 304) {
            return Ok((status, Vec::new()));
        }
        let mut length = None;
        let mut chunks = false;
        for h in response.headers.iter() {
            if h.name.eq_ignore_ascii_case("Content-Length") {
                if length.is_some() || !h.value.iter().all(u8::is_ascii_digit) {
                    return Err(invalid());
                }
                length = Some(
                    std::str::from_utf8(h.value)
                        .map_err(|_| invalid())?
                        .parse::<usize>()
                        .map_err(|_| invalid())?,
                );
            } else if h.name.eq_ignore_ascii_case("Transfer-Encoding") {
                if chunks || !h.value.eq_ignore_ascii_case(b"chunked") {
                    return Err(invalid());
                }
                chunks = true;
            }
        }
        // Keep the status but never yield partial JSON on overflow. The caller
        // classifies an absent body, especially an unconfirmed HTTP 200 write.
        let body = match (chunks, length) {
            (true, None) => chunked(reader)?,
            (false, Some(n)) if n <= MAX_RESPONSE => {
                let mut data = vec![0; n];
                reader.read_exact(&mut data)?;
                data
            }
            (false, Some(_)) => Vec::new(),
            (false, None) => {
                let mut data = Vec::new();
                reader
                    .take(MAX_RESPONSE as u64 + 1)
                    .read_to_end(&mut data)?;
                if data.len() > MAX_RESPONSE {
                    return Ok((status, Vec::new()));
                }
                data
            }
            _ => return Err(invalid()),
        };
        return Ok((status, body));
    }
    Err(invalid())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;
    fn parse(bytes: &[u8]) -> io::Result<(u16, Vec<u8>)> {
        response(&mut BufReader::with_capacity(3, bytes))
    }

    #[test]
    fn write_headers_and_limits() {
        let data = "测试".as_bytes();
        let head = headers(4321, "PUT", "/test", "dummy", Some(data), Some("key"));
        assert!(head.starts_with("PUT /test HTTP/1.1\r\nHost: 127.0.0.1:4321\r\n"));
        assert!(head.contains("Authorization: Bearer dummy\r\n"));
        assert!(head.contains("Content-Length: 6\r\nIdempotency-Key: key\r\n\r\n"));
        let get = headers(4321, "GET", "/test", "dummy", None, None);
        assert!(!get.contains("Idempotency-Key") && !get.contains("Content-Type"));
        let data = vec![0; MAX_BODY + 1];
        let key = "test-AZ_09.key.1";
        assert!(validate("POST", "/test", Some(&data[..MAX_BODY]), Some(key)).is_ok());
        assert!(validate("POST", "/test", Some(&data), Some(key)).is_err());
        for n in [15, 16, 128, 129] {
            assert_eq!(
                validate("PUT", "/test", Some(b"{}"), Some(&"x".repeat(n))).is_ok(),
                (16..=128).contains(&n)
            );
        }
        for end in ["/", "?", ":", " ", "é"] {
            assert!(validate("POST", "/test", Some(b"{}"), Some(&format!("{key}{end}"))).is_err());
        }
        assert!(validate("POST", "/test", Some(&[]), None).is_err());
        assert!(validate("PUT", "/test", Some(&[]), Some("a\r\nb")).is_err());
        for bad in ["//other", "http://other/", "/test\r\nX: bad", "/test#bad"] {
            assert!(validate("GET", bad, None, None).is_err());
        }
    }

    #[test]
    fn fixed_close_and_redirect_statuses() {
        for (wire, status) in [
            ("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}extra", 200),
            ("HTTP/1.0 400 Bad Request\r\n\r\n{}", 400),
            (
                "HTTP/1.1 307 Redirect\r\nLocation: /elsewhere\r\ncontent-length: 2\r\n\r\n{}",
                307,
            ),
        ] {
            assert_eq!(parse(wire.as_bytes()).unwrap(), (status, b"{}".to_vec()));
        }
        assert_eq!(
            parse(b"HTTP/1.1 204 No Content\r\n\r\n").unwrap(),
            (204, vec![])
        );
    }

    #[test]
    fn chunk_extensions_trailers_and_interim_status() {
        let wire=b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 409 Conflict\r\nTransfer-Encoding: Chunked\r\n\r\n1;v=a\r\n{\r\n1\r\n}\r\n0\r\nX-Test: ok\r\n\r\n";
        assert_eq!(parse(wire).unwrap(), (409, b"{}".to_vec()));
        assert_eq!(
            parse(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n").unwrap(),
            (200, vec![])
        );
    }

    #[test]
    fn ambiguous_or_truncated_responses_fail() {
        for bad in [
            "Content-Length: 4\r\n\r\n{}",
            "Content-Length: 0\r\nContent-Length: 0\r\n\r\n",
            "Transfer-Encoding: chunked\r\nContent-Length: 0\r\n\r\n0\r\n\r\n",
            "Transfer-Encoding: gzip\r\n\r\n",
            "Content-Length: +1\r\n\r\nx",
            "Bad: missing end",
        ] {
            assert!(parse(format!("HTTP/1.1 200 OK\r\n{bad}").as_bytes()).is_err());
        }
        for bad in [
            "Z\r\n",
            "2\r\na",
            "1\r\naXX0\r\n\r\n",
            "0\r\n",
            "\r\n\r\n",
            "0\r\nContent-Length: 1\r\n\r\n",
        ] {
            assert!(
                parse(
                    format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{bad}")
                        .as_bytes()
                )
                .is_err()
            );
        }
    }

    #[test]
    fn response_limits() {
        assert!(parse(&vec![b'a'; MAX_HEADERS + 1]).is_err());
        let mut exact =
            format!("HTTP/1.1 200 OK\r\nContent-Length: {MAX_RESPONSE}\r\n\r\n").into_bytes();
        exact.resize(exact.len() + MAX_RESPONSE, 0);
        assert_eq!(
            response(&mut exact.as_slice()).unwrap().1.len(),
            MAX_RESPONSE
        );
        let mut close = b"HTTP/1.0 200 OK\r\n\r\n".to_vec();
        close.resize(close.len() + MAX_RESPONSE + 1, 0);
        assert_eq!(response(&mut close.as_slice()).unwrap(), (200, vec![]));
        assert_eq!(
            parse(b"HTTP/1.1 409 Conflict\r\nContent-Length: 4194305\r\n\r\n").unwrap(),
            (409, vec![])
        );
        let mut chunk = b"1\r\nx\r\n400000\r\n".as_slice();
        assert!(chunked(&mut chunk).unwrap().is_empty());
    }
}
