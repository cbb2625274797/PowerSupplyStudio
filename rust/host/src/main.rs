#![recursion_limit = "256"]
mod archive;
mod automation;
mod config;
mod data;
mod engine;
mod http;
mod sdk;
mod trigger;
use chrono::Utc;
use data::{History, Sample};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    io::{self, IsTerminal, Write},
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};
use uuid::Uuid;
#[derive(Debug, Clone, Copy, PartialEq)]
struct Error(u16, &'static str);
const INVALID: Error = Error(422, "invalid_request");
const IO: Error = Error(500, "storage_failed");
const NOT_FOUND: Error = Error(404, "not_found");
const BUSY: Error = Error(409, "busy");
const STALE_SESSION: Error = Error(409, "stale_session");
const UNAVAILABLE: Error = Error(503, "unavailable");
const UNKNOWN: Error = Error(504, "operation_unknown");
type Result<T> = std::result::Result<T, Error>;
impl From<io::Error> for Error {
    fn from(_: io::Error) -> Self {
        IO
    }
}
fn ensure(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(INVALID) }
}
fn parse<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T> {
    serde_json::from_value(v.clone()).map_err(|_| INVALID)
}
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
fn exact(b: &Value, fields: &[&str]) -> Result<()> {
    ensure(
        b.as_object()
            .is_some_and(|m| m.len() == fields.len() && fields.iter().all(|k| !b[k].is_null())),
    )
}
fn string<'a>(b: &'a Value, k: &str) -> Result<&'a str> {
    b[k].as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(INVALID)
}
fn number(b: &Value, k: &str) -> Result<f64> {
    b[k].as_f64().filter(|x| x.is_finite()).ok_or(INVALID)
}
fn index(v: &Value, max: u64) -> Result<usize> {
    v.as_u64()
        .filter(|i| *i <= max)
        .map(|i| i as usize)
        .ok_or(INVALID)
}
fn guid(s: &str) -> Result<Uuid> {
    Uuid::parse_str(s).map_err(|_| INVALID)
}
fn millunits(x: f64, max: u32) -> Result<u32> {
    let m = (x * 1000.).round();
    ensure(x >= 0. && m <= max as f64 && (x - m / 1000.).abs() < 1e-10)?;
    Ok(m as u32)
}

struct Registry {
    path: PathBuf,
    id: String,
}
impl Registry {
    #[cfg(windows)]
    fn new(dir: PathBuf, port: u16) -> Result<Self> {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn GetProcessTimes(
                h: *mut std::ffi::c_void,
                start: *mut u64,
                end: *mut u64,
                kernel: *mut u64,
                user: *mut u64,
            ) -> i32;
        }
        let (mut start, mut end, mut kernel, mut user) = (0, 0, 0, 0);
        // FILETIME is two consecutive DWORDs. Use the actual process creation time, not wall clock.
        if unsafe {
            GetProcessTimes(
                GetCurrentProcess(),
                &mut start,
                &mut end,
                &mut kernel,
                &mut user,
            )
        } == 0
        {
            return Err(IO);
        }
        std::fs::create_dir_all(&dir)?;
        let id = id();
        let path = dir.join(format!("{id}.json"));
        let tmp = path.with_extension("tmp");
        let mut f = std::fs::File::create_new(&tmp)?;
        let doc = json!({"schemaVersion":1,"product":"PowerSupplyStudio","appVersion":env!("CARGO_PKG_VERSION"),"apiVersion":"1.4.0","instanceId":id,"pid":std::process::id(),"startedFileTime":start.to_string(),"port":port});
        writeln!(f, "{doc}")?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(tmp, &path)?;
        Ok(Self { path, id })
    }
}
impl Drop for Registry {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}
fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if !args.iter().any(|s| s == "--electron-host")
        || io::stdin().is_terminal()
        || io::stdout().is_terminal()
    {
        std::process::exit(2)
    }
    let offline = args.iter().any(|s| s == "--no-hardware");
    if tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
        .block_on(start(offline))
        .is_err()
    {
        eprintln!("PSS_ELECTRON_ERROR rust-host");
        std::process::exit(2)
    }
}
async fn start(offline: bool) -> Result<()> {
    let root = if offline {
        std::env::temp_dir().join(format!("pss-offline-{}", id()))
    } else {
        PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or(IO)?).join("PowerSupplyStudio-Rust")
    };
    let runtime = if offline {
        std::env::var_os("PSS_OFFLINE_RUNTIME_DIR").map(PathBuf::from)
    } else {
        Some(root.with_file_name("PowerSupplyStudio").join("runtime"))
    };
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = server.local_addr()?.port();
    let authority = format!("127.0.0.1:{port}");
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|_| IO)?;
    let token: String = secret.iter().map(|b| format!("{b:02x}")).collect();
    let (app, worker, stop, desktop) =
        http::router(&authority, &token, engine::Engine::new(root, offline));
    let reg = runtime
        .filter(|p| p.is_absolute())
        .and_then(|dir| Registry::new(dir, port).ok());
    let (end, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        use std::io::{BufRead, Read};
        let mut line = String::new();
        let stdin = io::stdin();
        let mut input = stdin.lock();
        while (&mut input)
            .take(4097)
            .read_line(&mut line)
            .is_ok_and(|n| n > 0)
        {
            if line.trim().is_empty() || line.len() > 4096 {
                break;
            }
            if let Some(reply) = desktop.handle(line.trim_end()) {
                if writeln!(io::stdout(), "PSS_ELECTRON_TOOL_REPLY {reply}").is_err() {
                    break;
                }
            }
            line.clear();
        }
        let _ = end.send(());
    });
    println!(
        "PSS_ELECTRON_BOOTSTRAP {}",
        json!({"endpoint":format!("http://{authority}"),"token":token,"desktopTools":false,"rustTools":true,
            "logHistory":true,"managedSequence":!offline,"instanceId":reg.as_ref().map(|r|&r.id)})
    );
    io::stdout().flush()?;
    let app = axum::serve(server, app);
    tokio::select! {res=std::future::IntoFuture::into_future(app)=>res?,_=rx=>{}}
    drop(reg);
    stop();
    worker.join().map_err(|_| IO)?;
    Ok(())
}
