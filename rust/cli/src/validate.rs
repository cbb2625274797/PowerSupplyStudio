//! Separate argument errors from failures to confirm server responses.
use crate::{Command, Error, Result, args, equal};
use serde_json::Value;
use uuid::Uuid;
mod device;
#[cfg(test)]
mod tests;
mod trigger;
pub use device::dp200;
pub use trigger::rules;

// Missing fields index as Null, so check even the nullable keys for presence.
fn exact(v: &Value, keys: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|m| m.len() == keys.len() && keys.iter().all(|k| m.contains_key(*k)))
}
fn integer(v: &Value, min: u64, max: u64) -> bool {
    v.as_u64().is_some_and(|x| (min..=max).contains(&x))
}
fn bounded(v: &Value, max: f64) -> bool {
    v.as_f64().is_some_and(|x| (0.0..=max).contains(&x))
}
fn guid(v: &Value) -> bool {
    v.as_str().is_some_and(|s| Uuid::parse_str(s).is_ok())
}
pub fn label(s: &str) -> bool {
    !s.trim().is_empty() && s.encode_utf16().count() <= 64
}
fn program_name(v: &Value) -> bool {
    v.as_str().is_some_and(label)
}

fn sequence(v: &Value) -> bool {
    let (Some(groups), Some(count)) = (v["groups"].as_array(), v["loopCount"].as_u64()) else {
        return false;
    };
    if !exact(v, &["loop", "loopCount", "outputOffAtEnd", "groups"])
        || !v["loop"].is_boolean()
        || !v["outputOffAtEnd"].is_boolean()
        || !(1..=10000).contains(&count)
        || groups.len() > 1000
    {
        return false;
    }
    let mut authored = 0;
    let mut per_pass = 0;
    for g in groups {
        let (Some(steps), Some(repeat)) = (g["steps"].as_array(), g["repeatCount"].as_u64()) else {
            return false;
        };
        if !exact(g, &["name", "repeatCount", "steps"])
            || !program_name(&g["name"])
            || !(1..=10000).contains(&repeat)
        {
            return false;
        }
        authored += steps.len();
        if authored > 10_000 {
            return false;
        }
        per_pass += steps.len() as u64 * repeat;
        for s in steps {
            if !exact(s, &["name", "voltage", "current", "output", "dwellSeconds"])
                || !program_name(&s["name"])
                || !(s["voltage"].is_null() || bounded(&s["voltage"], 30.0))
                || !(s["current"].is_null() || bounded(&s["current"], 10.0))
                || !(s["output"].is_null() || s["output"].is_boolean())
                || !bounded(&s["dwellSeconds"], 86400.0)
            {
                return false;
            }
        }
    }
    let passes = if v["loop"] == true { count } else { 1 };
    per_pass * passes <= 1_000_000
}

fn sweep(v: &Value) -> bool {
    let max = match v["target"].as_str() {
        Some("Voltage") => 30.0,
        Some("Current") => 10.0,
        _ => return false,
    };
    let (Some(start), Some(stop), Some(step)) =
        (v["start"].as_f64(), v["stop"].as_f64(), v["step"].as_f64())
    else {
        return false;
    };
    if !exact(
        v,
        &[
            "target",
            "start",
            "stop",
            "step",
            "dwellSeconds",
            "outputOffAtEnd",
        ],
    ) || !v["outputOffAtEnd"].is_boolean()
        || !(0.0..=max).contains(&start)
        || !(0.0..=max).contains(&stop)
        || !step.is_finite()
        || !bounded(&v["dwellSeconds"], 86400.0)
    {
        return false;
    }
    let delta = stop - start;
    delta.abs() < 1e-12
        || (step != 0.0
            && (step > 0.0) == (delta > 0.0)
            && (delta / step + 1e-10).floor() <= 19_999.0)
}

pub fn program(kind: &str, data: &Value) -> Result<()> {
    let valid = match kind {
        "sequence" => sequence(data),
        "sweep" => sweep(data),
        "timer" => {
            exact(data, &["totalSeconds", "outputOffAtEnd"])
                && data["outputOffAtEnd"].is_boolean()
                && data["totalSeconds"]
                    .as_f64()
                    .is_some_and(|x| x > 0.0 && x <= 604800.0)
        }
        _ => return Err(Error::usage("unknown automation program")),
    };
    if !valid {
        return Err(Error::usage(format!(
            "{kind} JSON must match the API program fields and supported limits"
        )));
    }
    Ok(())
}

fn files(v: &Value) -> bool {
    let Some(items) = v.as_array() else {
        return false;
    };
    let mut names = std::collections::HashSet::new();
    items.len() <= 200
        && items.iter().all(|f| {
            exact(f, &["fileName", "sizeBytes", "lastWriteUtc"])
                && f["sizeBytes"].is_u64()
                && f["lastWriteUtc"].is_string()
                && f["fileName"]
                    .as_str()
                    .is_some_and(|name| args::valid_file(name) && names.insert(name))
        })
}

pub fn read(cmd: &Command, data: &Value) -> Result<()> {
    let valid = match cmd.action {
        "trigger-config" => trigger::valid_rules(data),
        "trigger-status" => trigger::status(data),
        "trigger-captures" => data
            .as_array()
            .is_some_and(|items| items.iter().all(trigger::capture)),
        "trigger-samples" => trigger::page(cmd, data),
        "devices" => data.is_array(),
        "replay-files" => files(data),
        "automation-programs"
        | "automation-sequence-update"
        | "automation-sweep-update"
        | "automation-timer-update" => {
            let kinds = ["sequence", "sweep", "timer"];
            if !exact(data, &kinds) || kinds.iter().any(|k| program(k, &data[*k]).is_err()) {
                return Err(Error::confirmation(
                    "automation programs response contains invalid or unsupported values",
                ));
            }
            if let Some(kind) = cmd
                .action
                .strip_prefix("automation-")
                .and_then(|s| s.strip_suffix("-update"))
            {
                if !cmd
                    .body
                    .as_ref()
                    .is_some_and(|body| equal(&data[kind], body))
                {
                    return Err(Error::confirmation(format!(
                        "saved {kind} program does not match the request; inspect current programs and do not retry"
                    )));
                }
            }
            true
        }
        _ => return Ok(()), // Other actions have their own response handlers.
    };
    if !valid {
        return Err(Error::confirmation(format!(
            "{} response does not match the current contract or request",
            cmd.action
        )));
    }
    Ok(())
}
