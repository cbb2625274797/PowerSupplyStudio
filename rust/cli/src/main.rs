//! The packaged local client: fixed HTTP routes, verified instance only, no write retries.
mod args;
mod client;
mod contract;
mod output;
mod preflight;
mod selftest;
#[path = "../../common/strict_json.rs"]
mod strict;
mod transport;
mod validate;

use serde_json::Value;

const API_VERSION: &str = "1.4.0";
const MAX_BODY: usize = 64 * 1024;
const MAX_RESPONSE: usize = 4 * 1024 * 1024;

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
struct Error {
    code: u8,
    message: String,
}
impl Error {
    fn usage(message: impl Into<String>) -> Self {
        Self {
            code: 2,
            message: message.into(),
        }
    }
    fn http(message: impl Into<String>) -> Self {
        Self {
            code: 3,
            message: message.into(),
        }
    }
    fn transport(message: impl Into<String>) -> Self {
        Self {
            code: 4,
            message: message.into(),
        }
    }
    fn confirmation(message: impl Into<String>) -> Self {
        Self {
            code: 5,
            message: message.into(),
        }
    }
}

#[derive(Debug)]
enum Invocation {
    Help(String),
    SelfTest,
    Run(Command),
}

#[derive(Debug, Clone)]
struct Command {
    pub instance: Option<String>,
    pub port: Option<u16>,
    pub action: &'static str,
    pub method: &'static str,
    pub path: String,
    pub body: Option<Value>,
    pub session: Option<String>,
    pub device_name: Option<String>,
    pub index: Option<usize>,
    pub cursor: u64,
    pub limit: usize,
    pub capture_id: Option<String>,
}

trait Transport {
    fn send(
        &mut self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        key: Option<&str>,
    ) -> Result<(u16, Vec<u8>)>;
}

fn strict_json(bytes: &[u8]) -> Result<Value> {
    strict::parse(bytes).map_err(|_| Error::usage("expected valid JSON with unique properties"))
}

// JSON numbers written as 3 and 3.0 represent the same physical setting.
// Do not equate booleans with numbers or round two large integers to f64.
fn equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(l), Value::Number(r)) if l.is_f64() != r.is_f64() => {
            let n = if l.is_f64() { r } else { l };
            n.as_i64().is_some_and(|i| i.unsigned_abs() <= 1 << 53) && l.as_f64() == r.as_f64()
        }
        (Value::Array(l), Value::Array(r)) => {
            l.len() == r.len() && l.iter().zip(r).all(|(x, y)| equal(x, y))
        }
        (Value::Object(l), Value::Object(r)) => {
            l.len() == r.len() && l.iter().all(|(k, x)| r.get(k).is_some_and(|y| equal(x, y)))
        }
        _ => a == b,
    }
}

fn run() -> Result<()> {
    let argv = std::env::args_os()
        .skip(1)
        .map(|s| {
            s.into_string()
                .map_err(|_| Error::usage("expected Unicode arguments"))
        })
        .collect::<Result<Vec<_>>>()?;
    match args::parse(&argv)? {
        Invocation::Help(text) => print!("{text}"),
        Invocation::SelfTest => {
            let (count, operations) = selftest::run()?;
            println!(
                "Offline self-test passed: {count} checks (Rust, API {API_VERSION}, {operations} operations)"
            );
        }
        Invocation::Run(cmd) => {
            let mut host = transport::Client::discover(cmd.instance.as_deref(), cmd.port)?;
            if cmd.action == "dp200-settings-update"
                && cmd
                    .body
                    .as_ref()
                    .is_some_and(|v| v["patch"].get("autoOutputEnabled").is_some())
            {
                eprintln!(
                    "Power-on output behavior can energize a load at startup. Separate explicit authorization required."
                );
            }
            return client::run(cmd, &mut host, &mut std::io::stdout().lock());
        }
    }
    Ok(())
}

fn main() -> std::process::ExitCode {
    match run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {}", output::text(&e.message));
            std::process::ExitCode::from(e.code)
        }
    }
}
