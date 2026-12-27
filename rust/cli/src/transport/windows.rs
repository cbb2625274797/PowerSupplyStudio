use crate::{API_VERSION, Error, Result, strict_json};
use std::{
    env,
    ffi::OsString,
    fs,
    io::{Read, Write},
    os::windows::{
        ffi::OsStringExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::{FromRawHandle, OwnedHandle},
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, FILETIME, HANDLE},
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP_STATE_ESTAB, MIB_TCP_STATE_LISTEN, TCP_TABLE_OWNER_PID_ALL,
    },
    Networking::WinSock::AF_INET,
    System::{
        Console::*,
        Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        },
    },
};

pub(super) struct Record {
    pid: u32,
    started: u64,
    pub(super) port: u16,
}

fn valid_id(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn parse_record(id: &str, bytes: &[u8]) -> Option<Record> {
    if bytes.len() > 4096 || !valid_id(id) {
        return None;
    }
    let v = strict_json(bytes).ok()?;
    // Require all eight fields and no extra properties.
    if v.as_object()?.len() != 8
        || v["schemaVersion"].as_u64()? != 1
        || v["product"] != "PowerSupplyStudio"
        || v["instanceId"] != id
        || v["apiVersion"] != API_VERSION
        || v["appVersion"].as_str()?.is_empty()
    {
        return None;
    }
    let start = v["startedFileTime"].as_str()?;
    if start.len() > 20 || start.starts_with('0') || !start.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let pid = u32::try_from(v["pid"].as_u64()?).ok()?;
    let port = u16::try_from(v["port"].as_u64()?).ok()?;
    (pid != 0 && port != 0).then_some(Record {
        pid,
        port,
        started: start.parse().ok()?,
    })
}

fn read_record(path: &Path) -> Option<Record> {
    let id = path.file_name()?.to_str()?.strip_suffix(".json")?;
    if !valid_id(id) {
        return None;
    }
    // Inspect the opened handle, not a separate pre-open symlink check.
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let info = file.metadata().ok()?;
    if !info.is_file() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(4097).read_to_end(&mut bytes).ok()?;
    parse_record(id, &bytes)
}

fn local_directory(path: &Path) -> bool {
    path.is_absolute()
        && matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
}

pub(super) fn discover(instance: Option<&str>, port: Option<u16>) -> Result<Record> {
    if instance.is_some_and(|id| !valid_id(id)) {
        return Err(Error::usage("discovery: invalid instance ID"));
    }
    let dir = env::var_os("PSS_OFFLINE_RUNTIME_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("LOCALAPPDATA")
                .map(|base| PathBuf::from(base).join("PowerSupplyStudio/runtime"))
        })
        .filter(|p| local_directory(p))
        .ok_or_else(|| Error::usage("discovery: local runtime directory unavailable"))?;
    let unavailable = |_| Error::usage("discovery: cannot verify running host");
    let mut found = None;
    let mut consider = |path: &Path| -> Result<()> {
        if let Some(r) = read_record(path)
            && port.is_none_or(|p| p == r.port)
            && host_matches(&r)
            && owns_port(&r, None)
        {
            if found.is_some() {
                return Err(Error::usage(
                    "discovery: multiple instances; use --instance from the intended window's Agent prompt",
                ));
            }
            found = Some(r);
        }
        Ok(())
    };
    if let Some(id) = instance {
        consider(&dir.join(format!("{id}.json")))?;
    } else {
        for entry in fs::read_dir(dir).map_err(unavailable)? {
            consider(&entry.map_err(unavailable)?.path())?;
        }
    }
    found.ok_or_else(|| {
        Error::usage(
            "discovery: no verified instance; check the running app and copy a fresh Agent prompt",
        )
    })
}

fn same_install(image: &Path, client: &Path) -> bool {
    image
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("PowerSupplyStudio.exe"))
        && image.parent().is_some_and(|dir| {
            dir.join(r"skills\dp200-studio\bin\dp200.exe")
                .as_os_str()
                .eq_ignore_ascii_case(client.as_os_str())
        })
}

pub(super) fn host_matches(r: &Record) -> bool {
    let Ok(client) = env::current_exe() else {
        return false;
    };
    let mut image = vec![0u16; 32768];
    let mut size = image.len() as u32;
    let [mut start, mut end, mut kernel, mut user] = [FILETIME::default(); 4];
    // SAFETY: OpenProcess gives us an owned handle. Keep it alive for both
    // queries; the image buffer holds size UTF-16 units and all outputs are valid.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, r.pid);
        if h.is_null() {
            return false;
        }
        let _owned = OwnedHandle::from_raw_handle(h);
        if GetProcessTimes(h, &mut start, &mut end, &mut kernel, &mut user) == 0
            || (u64::from(start.dwHighDateTime) << 32 | u64::from(start.dwLowDateTime)) != r.started
            || QueryFullProcessImageNameW(h, 0, image.as_mut_ptr(), &mut size) == 0
        {
            return false;
        }
    }
    same_install(
        Path::new(&OsString::from_wide(&image[..size as usize])),
        &client,
    )
}

// MIB_TCPTABLE_OWNER_PID: a count followed by six DWORDs per IPv4 row.
fn matches_table(table: &[u32], r: &Record, client: Option<u16>) -> bool {
    let Some((&count, rows)) = table.split_first() else {
        return false;
    };
    if count as usize > rows.len() / 6 {
        return false;
    }
    let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
    rows.chunks_exact(6).take(count as usize).any(|row| {
        let [state, local, port, peer, remote, pid] = *row else {
            return false;
        };
        pid == r.pid
            && local == loopback
            && port as u16 == r.port.to_be()
            && match client {
                None => state == MIB_TCP_STATE_LISTEN as u32,
                Some(p) => {
                    state == MIB_TCP_STATE_ESTAB as u32
                        && peer == loopback
                        && remote as u16 == p.to_be()
                }
            }
    })
}

pub(super) fn owns_port(r: &Record, client: Option<u16>) -> bool {
    let mut size = 0u32;
    for _ in 0..4 {
        if size > 32 * 1024 * 1024 {
            return false;
        }
        let mut words = vec![0u32; (size as usize).div_ceil(4)];
        let buffer = if words.is_empty() {
            ptr::null_mut()
        } else {
            words.as_mut_ptr().cast()
        };
        // SAFETY: NULL for the initial size query, then aligned storage of at
        // least size bytes. TCP rows can be added between query and fill.
        let rc = unsafe {
            GetExtendedTcpTable(
                buffer,
                &mut size,
                0,
                AF_INET as u32,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            )
        };
        if rc == ERROR_INSUFFICIENT_BUFFER {
            continue;
        }
        return rc == 0
            && words
                .get(..size as usize / 4)
                .is_some_and(|t| matches_table(t, r, client));
    }
    false
}

struct RestoreMode(HANDLE, u32);
impl Drop for RestoreMode {
    fn drop(&mut self) {
        // SAFETY: borrowed console handle and mode returned by GetConsoleMode.
        unsafe {
            SetConsoleMode(self.0, self.1);
        }
    }
}

fn prompt() -> Result<String> {
    let unavailable = || {
        Error::usage(
            "hidden token prompt unavailable; use a trusted process launcher to set DP200_API_TOKEN",
        )
    };
    let mut mode = 0;
    // Disable processed input too, so Ctrl+C returns through the restore guard.
    // SAFETY: the standard handle is borrowed; all API output pointers target
    // initialized storage. Never use an echoed fallback on a redirected handle.
    unsafe {
        let input = GetStdHandle(STD_INPUT_HANDLE);
        if GetConsoleMode(input, &mut mode) == 0
            || SetConsoleMode(
                input,
                mode & !(ENABLE_ECHO_INPUT | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT),
            ) == 0
        {
            return Err(unavailable());
        }
        let _restore = RestoreMode(input, mode);
        let mut stderr = std::io::stderr().lock();
        write!(
            stderr,
            "Current Power Supply Studio Bearer token (input hidden): "
        )
        .map_err(|_| unavailable())?;
        stderr.flush().map_err(|_| unavailable())?;
        let mut line = String::with_capacity(68);
        let mut overflow = false;
        loop {
            let mut unit = 0u16;
            let mut read = 0;
            if ReadConsoleW(
                input,
                ptr::addr_of_mut!(unit).cast(),
                1,
                &mut read,
                ptr::null(),
            ) == 0
                || read != 1
            {
                return Err(unavailable());
            }
            match unit {
                3 => {
                    return Err(Error::transport(
                        "interrupted; inspect state and do not retry",
                    ));
                }
                26 => return Err(unavailable()),
                8 => {
                    line.pop();
                }
                10 | 13 => break,
                // Drain an oversized paste with echo still off. Never leave its
                // tail for the invoking shell or accept a truncated token.
                _ if line.len() >= 1024 => overflow = true,
                _ => line.push(char::from_u32(unit.into()).unwrap_or(char::REPLACEMENT_CHARACTER)),
            }
        }
        let _ = writeln!(stderr);
        if overflow {
            return Err(unavailable());
        }
        Ok(line)
    }
}

fn valid_token(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

pub(super) fn token() -> Result<String> {
    let invalid = || {
        Error::usage("token must contain the current 64-hex-character value from the System page")
    };
    let value = match env::var_os("DP200_API_TOKEN") {
        Some(v) if !v.is_empty() => v.into_string().map_err(|_| invalid())?,
        _ => prompt()?,
    };
    if !valid_token(&value) {
        return Err(invalid());
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const ID: &str = "abcd0123456789efabcd0123456789ef";
    fn sample() -> serde_json::Value {
        json!({"schemaVersion":1,"product":"PowerSupplyStudio","apiVersion":API_VERSION,
            "appVersion":"test","instanceId":ID,"startedFileTime":"123456789012345678","pid":77,"port":50123})
    }
    #[test]
    fn strict_record_fields() {
        let good = sample();
        let bytes = good.to_string();
        let r = parse_record(ID, bytes.as_bytes()).unwrap();
        assert_eq!((r.pid, r.started, r.port), (77, 123456789012345678, 50123));
        for (field, value) in [
            ("schemaVersion", json!(true)),
            ("schemaVersion", json!(1.0)),
            ("apiVersion", json!("other")),
            ("product", json!("other")),
            ("appVersion", json!("")),
            ("appVersion", json!(1)),
            ("instanceId", json!("a".repeat(32))),
            ("pid", json!(0)),
            ("pid", json!(4294967296u64)),
            ("port", json!(65536)),
            ("port", json!(false)),
            ("port", json!(0)),
            ("port", json!(1.1)),
            ("startedFileTime", json!(1)),
            ("startedFileTime", json!("+1")),
            ("startedFileTime", json!("01")),
            ("startedFileTime", json!("18446744073709551616")),
            ("path", json!("other")),
        ] {
            let mut bad = good.clone();
            bad[field] = value;
            assert!(
                parse_record(ID, bad.to_string().as_bytes()).is_none(),
                "{field}"
            );
        }
        let duplicate = bytes.replacen('{', r#"{"pid":77,"#, 1);
        assert!(parse_record(ID, duplicate.as_bytes()).is_none());
        let mut padded = bytes.into_bytes();
        padded.resize(4096, b' ');
        assert!(parse_record(ID, &padded).is_some());
        padded.push(b' ');
        assert!(parse_record(ID, &padded).is_none());
    }
    #[test]
    fn local_paths_and_installation_identity() {
        assert!(valid_id(ID));
        assert!(!valid_id(&ID.to_uppercase()) && !valid_id("../bad"));
        assert!(local_directory(Path::new(r"D:\lab\runtime")));
        for bad in [
            r"D:runtime",
            r"\runtime",
            r"\\server\share\runtime",
            r"\\?\D:\runtime",
            "",
        ] {
            assert!(!local_directory(Path::new(bad)));
        }
        let client = Path::new(r"D:\lab\skills\dp200-studio\bin\dp200.exe");
        assert!(same_install(
            Path::new(r"d:\Lab\POWERSUPPLYSTUDIO.EXE"),
            client
        ));
        for bad in [
            r"D:\elsewhere\PowerSupplyStudio.exe",
            r"D:\lab\other.exe",
            r"D:\lab\PowerSupplyStudio.exe.bak",
        ] {
            assert!(!same_install(Path::new(bad), client));
        }
    }
    #[test]
    fn listener_and_connection_are_not_interchangeable() {
        let r = parse_record(ID, sample().to_string().as_bytes()).unwrap();
        let ip = 0x0100007f;
        let local = u32::from(r.port.to_be());
        let listener = [1, 2, ip, local, 0, 0, r.pid];
        let connection = [1, 5, ip, local, ip, 43210u16.to_be() as u32, r.pid];
        assert!(matches_table(&listener, &r, None));
        assert!(!matches_table(&listener, &r, Some(43210)));
        assert!(!matches_table(&connection, &r, None));
        assert!(matches_table(&connection, &r, Some(43210)));
        assert!(!matches_table(&connection, &r, Some(43211)));
        assert!(!matches_table(&connection[..6], &r, Some(43210)));
        for i in 0..connection.len() {
            let mut wrong = connection;
            wrong[i] = 0;
            assert!(!matches_table(&wrong, &r, Some(43210)));
        }
    }
    #[test]
    fn token_is_exact_hex_without_trimming() {
        let fake = "aB09".repeat(16);
        assert!(valid_token(&fake));
        assert!(!valid_token(&fake[1..]));
        assert!(!valid_token(&format!("{fake}\n")));
        assert!(!valid_token(&"g".repeat(64)));
    }
}
