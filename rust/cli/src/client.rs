//! A single command is a linear sequence of checks, at most one write, and
//! independent reads. Only the primary request can carry a body or a new key.
use crate::{
    Command, Error, MAX_BODY, MAX_RESPONSE, Result, Transport, args::ROUTES, contract, equal,
    output, preflight, strict_json, validate,
};
use serde_json::{Value, json};
use std::io::Write;
use uuid::Uuid;

fn exchange(
    transport: &mut impl Transport,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<(u16, Value)> {
    let bytes = body
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|_| Error::usage("invalid body"))?;
    if bytes.as_ref().is_some_and(|b| b.len() > MAX_BODY) {
        return Err(Error::usage("body exceeds 64 KiB"));
    }
    let key = body.map(|_| format!("dp200-{}", Uuid::new_v4().simple()));
    let (status, raw) = transport.send(method, path, bytes.as_deref(), key.as_deref())?;
    let value = if raw.len() <= MAX_RESPONSE {
        strict_json(&raw).ok()
    } else {
        None
    };
    let data = value.unwrap_or(Value::Null);
    if status == 401 {
        return Err(Error::http(
            "HTTP 401: Bearer authentication failed; check the current System page. Do not retry writes.",
        ));
    }
    if status == 403 {
        return Err(Error::http(
            "HTTP 403: access denied by loopback/Host/Origin/Cookie policy. Do not retry writes.",
        ));
    }
    if status == 504
        || matches!(
            data["code"].as_str(),
            Some("operation_unknown" | "operation_unconfirmed")
        )
    {
        let reason = if data["code"] == "operation_unconfirmed" {
            "operation_unconfirmed"
        } else {
            "operation_unknown"
        };
        let message = format!(
            "HTTP {status}: {reason}; outcome not confirmed; inspect state and do not retry"
        );
        return Err(if status == 200 {
            Error::confirmation(message)
        } else {
            Error::http(message)
        });
    }
    Ok((status, data))
}

// Fixed read actions only; no arbitrary URL, no refresh of a device revision before a PUT.
fn get(
    transport: &mut impl Transport,
    action: &str,
    session: Option<&str>,
) -> Result<(u16, Value)> {
    let &(_, _, path) = ROUTES
        .iter()
        .find(|&&(name, method, _)| name == action && method == "GET")
        .ok_or_else(|| Error::usage("unknown read action"))?;
    match session {
        None => exchange(transport, "GET", path, None),
        Some(id) => exchange(
            transport,
            "GET",
            &format!("{path}?expectedSessionId={id}"),
            None,
        ),
    }
}

pub fn read(transport: &mut impl Transport, action: &str, session: Option<&str>) -> Result<Value> {
    let (status, data) = get(transport, action, session)?;
    let shape = match action {
        "replay-files" | "devices" => data.is_array(),
        _ => data.is_object(),
    };
    if status != 200 || !shape {
        return Err(Error::http(format!(
            "{action} check failed (HTTP {status}); no write sent"
        )));
    }
    Ok(data)
}

fn readback(transport: &mut impl Transport, action: &str, session: Option<&str>) -> Result<Value> {
    let (status, data) = get(transport, action, session)?;
    if status != 200 || data.is_null() {
        return Err(unconfirmed());
    }
    Ok(data)
}

fn unconfirmed() -> Error {
    Error::confirmation(
        "confirmation or independent readback does not match the request; inspect state and do not retry",
    )
}

fn verify_device(transport: &mut impl Transport, cmd: &Command, data: &Value) -> Result<()> {
    validate::dp200(cmd, data, cmd.method == "GET")?;
    let (action, key) = match cmd.action {
        "dp200-settings-update" => ("dp200-settings", "settings"),
        "dp200-preset-select" | "dp200-preset-update" => ("dp200-presets", "groups"),
        "dp200-bluetooth-name-update" => ("dp200-bluetooth-name", "name"),
        _ => return Ok(()),
    };
    let snapshot = readback(transport, action, cmd.session.as_deref())?;
    validate::dp200(cmd, &snapshot, true)?;
    if data[key] != snapshot[key] || data.get("activeIndex") != snapshot.get("activeIndex") {
        return Err(unconfirmed());
    }
    Ok(())
}

fn settings_match(cmd: &Command, data: &Value, body: &Value) -> bool {
    if cmd.action == "refresh" {
        data["meterIndex"] == body["meterIndex"] && data["waveIndex"] == body["waveIndex"]
    } else {
        cmd.index
            .and_then(|i| data["presets"].get(i))
            .is_some_and(|p| {
                p["name"] == body["name"]
                    && p["enabled"] == body["enabled"]
                    && equal(&p["voltage"], &body["voltage"])
                    && equal(&p["current"], &body["current"])
            })
    }
}

fn controlled(cmd: &Command, body: &Value, state: &Value) -> bool {
    if state["sessionId"].as_str() != cmd.session.as_deref() {
        return false;
    }
    match cmd.action {
        "output" => contract::live_output(state) == body["enabled"].as_bool(),
        "emergency-stop" => contract::live_output(state) == Some(false),
        "setpoints" => {
            state["isConnected"] == true
                && state["isReplaying"] == false
                && equal(&state["voltageSetpoint"], &body["voltage"])
                && equal(&state["currentSetpoint"], &body["current"])
        }
        _ => false,
    }
}

fn receipt(cmd: &Command, data: &Value) -> Result<()> {
    let state = &data["state"];
    let id = &data["sessionId"];
    if data.as_object().is_none_or(|m| m.len() != 4)
        || data["outcome"] != "confirmed"
        || !state.is_object()
        || !id.is_string()
        || !data["operationId"]
            .as_str()
            .is_some_and(|s| Uuid::parse_str(s).is_ok())
        || cmd
            .session
            .as_deref()
            .is_some_and(|s| id != s || cmd.action != "ble-disconnect" && state["sessionId"] != s)
    {
        return Err(unconfirmed());
    }
    // Archives can belong to a previous session. A disconnect receipt also
    // names the old session, but its state must no longer be connected.
    let valid = match cmd.action {
        "ble-disconnect" => {
            state["isConnected"] == false
                && (state["sessionId"] == "none" || state["sessionId"].is_null())
        }
        "ble-connect" | "simulate-start" => {
            state["isConnected"] == true
                && &state["sessionId"] == id
                && id
                    .as_str()
                    .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                && state["sourceKind"]
                    == if cmd.action == "ble-connect" {
                        "hardware"
                    } else {
                        "simulation"
                    }
        }
        "replay-start" | "replay-stop" => {
            &state["sessionId"] == id && state["isReplaying"] == (cmd.action == "replay-start")
        }
        "automation-run" | "automation-stop" => {
            state["isAutomationRunning"] == (cmd.action == "automation-run")
        }
        "record-start" | "record-stop" => state["isRecording"] == (cmd.action == "record-start"),
        "scan-start" | "scan-stop" => state["isScanning"] == (cmd.action == "scan-start"),
        _ => true,
    };
    if !valid {
        return Err(unconfirmed());
    }
    Ok(())
}

fn verify(cmd: &Command, data: &Value, transport: &mut impl Transport) -> Result<()> {
    if cmd.action.starts_with("dp200-") {
        return verify_device(transport, cmd, data);
    }
    let Some(body) = &cmd.body else {
        return validate::read(cmd, data);
    };
    match cmd.action {
        "automation-sequence-update" | "automation-timer-update" | "automation-sweep-update" => {
            validate::read(cmd, data)
        }
        "preset-update" | "refresh" => {
            if !settings_match(cmd, data, body)
                || !settings_match(cmd, &readback(transport, "settings", None)?, body)
            {
                return Err(unconfirmed());
            }
            Ok(())
        }
        _ => {
            receipt(cmd, data)?;
            if matches!(cmd.action, "output" | "setpoints" | "emergency-stop")
                && (!controlled(cmd, body, &data["state"])
                    || !controlled(cmd, body, &readback(transport, "state", None)?))
            {
                return Err(unconfirmed());
            }
            Ok(())
        }
    }
}

fn preview(cmd: &Command, resolved: Option<Value>, out: &mut impl Write) -> Result<()> {
    let mut value = json!({"action":"write request preview","method":cmd.method,"path":cmd.path,"body":cmd.body});
    if let Some(name) = resolved {
        value["selectionMode"] = if cmd.device_name.is_some() {
            "device-name"
        } else {
            "address"
        }
        .into();
        value["selectedDeviceName"] = name;
    }
    output::print(out, value)
}

pub fn run(mut cmd: Command, transport: &mut impl Transport, out: &mut impl Write) -> Result<()> {
    if cmd.action == "inspect" {
        contract::check(&read(transport, "openapi", None)?)?;
        let summary = contract::inspect(&read(transport, "state", None)?)?;
        return output::print(out, summary);
    }
    if cmd.body.is_some() {
        if cmd.action != "ble-connect" {
            preview(&cmd, None, out)?;
        }
        let selected = preflight::check(&mut cmd, transport)?;
        if cmd.action == "ble-connect" {
            if selected.is_none() {
                return Err(Error::usage("missing BLE selection; no connection sent"));
            }
            preview(&cmd, selected, out)?;
        }
    }
    let (status, data) = exchange(transport, cmd.method, &cmd.path, cmd.body.as_ref())?;
    if (200..300).contains(&status) && (status != 200 || data.is_null()) {
        return Err(if cmd.body.is_some() {
            Error::confirmation(
                "invalid write response; outcome unknown; inspect state and do not retry",
            )
        } else {
            Error::http("expected a valid HTTP 200 JSON response")
        });
    }
    if status != 200 {
        output::print(
            out,
            json!({"httpStatus":status,"code":data["code"],"message":data["message"],"requestId":data["requestId"]}),
        )?;
        return Err(Error::http(format!(
            "HTTP {status}; check state and do not retry writes"
        )));
    }
    verify(&cmd, &data, transport)?;
    output::print(out, data)
}
