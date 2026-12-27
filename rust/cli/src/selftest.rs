//! The shipping executable can verify every action, including error paths,
//! without discovering a host, reading credentials, or opening any socket.
pub(crate) mod fixture;
use crate::{
    Command, Error, Invocation, Result, Transport, args, client, contract, equal, strict_json,
};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};

const CONTRACT: &str = include_str!("../../../Api/openapi.json");

#[derive(Clone)]
struct Step {
    method: &'static str,
    path: String,
    body: Option<Value>,
    status: u16,
    data: Value,
}
impl Step {
    fn get(path: impl Into<String>, data: Value) -> Self {
        Self {
            method: "GET",
            path: path.into(),
            body: None,
            status: 200,
            data,
        }
    }
}

#[derive(Default)]
struct Mock {
    pending: VecDeque<Step>,
    keys: HashSet<String>,
    mismatch: bool,
}
impl Transport for Mock {
    fn send(
        &mut self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        key: Option<&str>,
    ) -> Result<(u16, Vec<u8>)> {
        let Some(step) = self.pending.pop_front() else {
            self.mismatch = true;
            return Err(Error::http("unexpected request or retry"));
        };
        let matches = match (&step.body, body, key) {
            (None, None, None) => true,
            (Some(expected), Some(bytes), Some(k)) => {
                k.strip_prefix("dp200-")
                    .is_some_and(|s| s.len() == 32 && uuid::Uuid::parse_str(s).is_ok())
                    && self.keys.insert(k.to_owned())
                    && strict_json(bytes).is_ok_and(|v| equal(&v, expected))
            }
            _ => false,
        };
        self.mismatch |= !matches || method != step.method || path != step.path;
        match step.status {
            0 => Err(Error::transport("simulated timeout")),
            1 => Ok((
                200,
                br#"{"outcome":"confirmed","outcome":"pending"}"#.to_vec(),
            )),
            status => Ok((status, step.data.to_string().into_bytes())),
        }
    }
}

fn parse(args: &[&str]) -> Result<Invocation> {
    args::parse(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>())
}
#[derive(Default)]
struct Suite {
    count: usize,
    mock: Mock,
}
impl Suite {
    fn check(&mut self, ok: bool, action: &str, case: &str) -> Result<()> {
        if !ok {
            return Err(Error::http(format!(
                "offline self-test failed: {action} ({case})"
            )));
        }
        self.count += 1;
        Ok(())
    }
    fn exercise(
        &mut self,
        cmd: &Command,
        steps: Vec<Step>,
        expected: u8,
        case: &str,
    ) -> Result<()> {
        self.mock.pending = steps.into();
        self.mock.mismatch = false;
        let mut bytes = Vec::new();
        let code = client::run(cmd.clone(), &mut self.mock, &mut bytes)
            .err()
            .map_or(0, |e| e.code);
        let docs = serde_json::Deserializer::from_slice(&bytes)
            .into_iter::<Value>()
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| Error::http("invalid self-test output"))?;
        let is_preview = docs.first().is_some_and(|d| {
            d["action"] == "write request preview"
                && d["path"] == cmd.path
                && d["method"] == cmd.method
        });
        let valid = if expected == 0 {
            if cmd.body.is_some() {
                docs.len() == 2 && is_preview
            } else if cmd.action == "inspect" {
                docs == [
                    json!({"apiVersion":crate::API_VERSION,"sourceKind":"simulation","isConnected":true,"hasTelemetry":true,"outputOn":false}),
                ]
            } else {
                docs.len() == 1 && !is_preview
            }
        } else {
            // An unconfirmed receipt must never be printed as success.
            docs.iter().all(|v| {
                v["outcome"] != "confirmed"
                    && (v["action"] == "write request preview" || v["httpStatus"].is_u64())
            })
        };
        self.check(
            !self.mock.mismatch
                && self.mock.pending.is_empty()
                && code == expected
                && valid
                && !String::from_utf8_lossy(&bytes).contains("FEDCBCDEF123"),
            cmd.action,
            case,
        )
    }
    fn route(
        &mut self,
        action: &'static str,
        method: &'static str,
        path: &str,
        doc: &Value,
    ) -> Result<()> {
        let mut argv = fixture::example(action);
        let mut gated = argv.clone();
        if method == "GET" {
            gated.insert(0, "--write");
        } else {
            argv.insert(0, "--write");
        }
        self.check(
            parse(&gated).is_err_and(|e| e.code == 2),
            action,
            "write gate",
        )?;
        let Invocation::Run(cmd) = parse(&argv)? else {
            return Err(Error::http("command unavailable"));
        };
        let steps = fixture::script(action, method, path, doc)?;
        self.exercise(
            &cmd,
            steps.clone(),
            0,
            "payload, request order, reply and redaction",
        )?;
        // Preflight, request and follow-up failures all stop at the failed step.
        for index in 0..steps.len() {
            let write = steps[index].method != "GET";
            let follow = steps[..index].iter().any(|s| s.method != "GET");
            for (status, exit, case) in [
                (401, 3, "authentication"),
                (403, 3, "loopback policy"),
                (504, 3, "unknown outcome"),
                (0, 4, "interrupted transport"),
                (1, if write || follow { 5 } else { 3 }, "invalid JSON"),
            ] {
                let mut broken = steps[..=index].to_vec();
                broken[index].status = status;
                self.exercise(&cmd, broken, exit, case)?;
            }
            if write {
                for (status, code) in [
                    (200, "operation_unconfirmed"),
                    (409, "operation_unknown"),
                    (409, "busy"),
                ] {
                    let mut failed = steps[..=index].to_vec();
                    failed[index].status = status;
                    failed[index].data = json!({"code":code});
                    self.exercise(&cmd, failed, if status == 200 { 5 } else { 3 }, code)?;
                }
                let mut missing = steps[..=index].to_vec();
                missing[index].data = json!({"outcome":"confirmed"});
                self.exercise(&cmd, missing, 5, "missing receipt")?;
            }
            if follow {
                let mut stale = steps[..=index].to_vec();
                stale[index].data = json!({"sessionId":"none"});
                self.exercise(&cmd, stale, 5, "stale readback")?;
            }
        }
        if cmd.body.is_some() && cmd.session.is_some() {
            let mut wrong = steps[..1].to_vec();
            wrong[0].data["sessionId"] = json!(fixture::R);
            self.exercise(&cmd, wrong, 2, "stale preflight")?;
        }
        Ok(())
    }
}
pub fn run() -> Result<(usize, usize)> {
    let doc = strict_json(CONTRACT.trim_start_matches('\u{feff}').as_bytes())?;
    let operations = contract::check(&doc)?;
    let mut suite = Suite::default();
    for &(action, method, path) in args::ROUTES {
        suite.route(action, method, path, &doc)?;
    }
    Ok((suite.count, operations))
}

#[cfg(test)]
mod tests;
