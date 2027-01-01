//! Read fresh state just before dispatch. Never replace a caller's revision,
//! silently turn off a load or stop another operation to make a check pass.
use crate::{Command, Error, Result, Transport, client::read};
use chrono::{DateTime, TimeDelta, Utc};
use serde_json::{Value, json};

fn require(ok: bool, message: &'static str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(Error::usage(format!("{message}; no write sent")))
    }
}

fn fresh(d: &Value, now: DateTime<Utc>) -> bool {
    d["address"].as_str().is_some_and(|s| {
        s.len() == 12
            && s.bytes()
                .all(|c| c.is_ascii_digit() || (b'A'..=b'F').contains(&c))
    }) && d["name"].is_string()
        && d["lastSeenUtc"]
            .as_str()
            .and_then(|v| DateTime::parse_from_rfc3339(v).ok())
            .is_some_and(|seen| {
                (TimeDelta::zero()..=TimeDelta::seconds(15)).contains(&(now - seen.to_utc()))
            })
}

fn resolve(cmd: &mut Command, devices: &Value) -> Result<Value> {
    let all = devices
        .as_array()
        .ok_or_else(|| Error::http("BLE discovery preflight failed; no connection sent"))?;
    let now = Utc::now();
    let address = &cmd
        .body
        .as_ref()
        .ok_or_else(|| Error::usage("missing selection"))?["address"];
    let mut matches = all.iter().filter(|d| {
        fresh(d, now)
            && match cmd.device_name.as_deref() {
                Some(name) => d["name"] == name,
                None => &d["address"] == address,
            }
    });
    let selected = matches
        .next()
        .filter(|_| matches.next().is_none())
        .ok_or_else(|| {
            Error::usage(
                "selection must match exactly one recently seen BLE device; no connection sent",
            )
        })?;
    cmd.body = Some(json!({"address":selected["address"]}));
    Ok(selected["name"].clone())
}

pub fn check(cmd: &mut Command, transport: &mut impl Transport) -> Result<Option<Value>> {
    match cmd.action {
        "automation-sequence-update" | "automation-sweep-update" | "automation-timer-update" => {
            let status = read(transport, "automation", None)?;
            require(
                status["isRunning"] == false,
                "stop automation before editing a program",
            )?;
        }
        "trigger-config-update" => {
            let trigger = read(transport, "trigger-status", None)?;
            require(
                trigger["isArmed"] == false && trigger["isCapturing"] == false,
                "trigger is active or unavailable",
            )?;
        }
        "ble-connect" | "simulate-start" => {
            let state = read(transport, "state", None)?;
            require(
                state["isConnected"] == false
                    && state["isReplaying"] == false
                    && state["isRecording"] == false
                    && state["isBusy"] == false,
                "a session, recording or operation is already active or unavailable",
            )?;
            require(
                state["isScanning"] == false,
                "finish discovery before starting a session",
            )?;
            if cmd.action == "ble-connect" {
                return resolve(cmd, &read(transport, "devices", None)?).map(Some);
            }
        }
        "replay-start" => {
            let state = read(transport, "state", None)?;
            require(
                state["isRecording"] == false
                    && state["isScanning"] == false
                    && state["isBusy"] == false
                    && state["isAutomationRunning"] == false,
                "cannot start replay during discovery, recording, automation or a busy operation",
            )?;
            let files = read(transport, "replay-files", None)?;
            let requested = &cmd
                .body
                .as_ref()
                .ok_or_else(|| Error::usage("missing replay file"))?["fileName"];
            require(
                files
                    .as_array()
                    .is_some_and(|rows| rows.iter().any(|row| &row["fileName"] == requested)),
                "file-name is not in the current replay file list",
            )?;
        }
        "replay-stop" => require(
            read(transport, "state", None)?["isReplaying"] == true,
            "no active replay was found",
        )?,
        // Application-local commands without a session guard.
        "scan-start" | "scan-stop" | "settings-save" | "refresh" | "preset-update"
        | "trigger-save" => {}
        _ => {
            let state = read(transport, "state", None)?;
            session(cmd, &state)?;
        }
    }
    Ok(None)
}

fn within_power(v: &Value, a: &Value) -> bool {
    // Match the host's millivolt/milliamp arithmetic at the 200 W boundary.
    fn milli(n: &Value, maximum: f64) -> Option<u32> {
        let value = n.as_f64()?;
        let units = (1000.0 * value).round();
        ((0.0..=maximum).contains(&value) && (units / 1000.0 - value).abs() < 1e-10)
            .then_some(units as u32)
    }
    milli(v, 30.0)
        .zip(milli(a, 10.0))
        .is_some_and(|(mv, ma)| mv * ma <= 200_000_000)
}

fn session(cmd: &Command, s: &Value) -> Result<()> {
    let id = cmd
        .session
        .as_deref()
        .ok_or_else(|| Error::usage("missing session guard"))?;
    let body = cmd
        .body
        .as_ref()
        .ok_or_else(|| Error::usage("missing command"))?;
    require(
        s["sessionId"] == id,
        "stale sessionId; reread state and obtain fresh user intent",
    )?;
    require(
        s["isConnected"] == true,
        "preflight requires the current connected session",
    )?;
    // Emergency stop is also available over a replay overlay with a live device.
    if cmd.action == "emergency-stop" {
        return Ok(());
    }
    require(
        s["isReplaying"] == false,
        "preflight requires a non-replay session",
    )?;
    let hardware = s["sourceKind"] == "hardware" && s["isSimulated"] == false;
    let simulated = s["sourceKind"] == "simulation" && s["isSimulated"] == true;
    let healthy = s.get("fault") == Some(&Value::Null);
    // A one-shot OFF readback is not evidence of a running producer.
    let measured =
        s["hasTelemetry"] == true && s["offReadbackOnly"] != true && s["monitorPaused"] != true;
    let unlocked = ["writeUnconfirmed", "writeVerificationPending"]
        .iter()
        .all(|k| s.get(k).is_none_or(|v| v == false));
    let dedicated =
        hardware && unlocked && s["controlSurface"] == "dp200-dedicated-edit" && measured;
    match cmd.action {
        "automation-run" => require(
            (dedicated || simulated && s["canControl"] == true)
                && measured
                && healthy
                && s["isAutomationRunning"] == false
                && s["isBusy"] == false,
            "automation requires a healthy idle live session",
        ),
        "automation-stop" => require(
            s["isAutomationRunning"] == true,
            "no active automation run in this session",
        ),
        "ble-disconnect" => require(
            hardware && s["isScanning"] == false && s["isRecording"] == false,
            "disconnect requires live hardware with no scan or recording",
        ),
        "trigger-disarm" => require(
            (hardware || simulated) && s["hasTelemetry"] == true,
            "a live session is required",
        ),
        "trigger-arm" => require(
            (hardware || simulated) && measured,
            "a live telemetry session is required",
        ),
        "record-start" => require(
            (hardware || simulated)
                && measured
                && s["isScanning"] == false
                && s["isRecording"] == false,
            "recording requires live telemetry, no scan and no active recording",
        ),
        "record-stop" => require(s["isRecording"] == true, "no active recording"),
        "limits" | "fault-clear" | "preset-apply" => require(
            simulated && (healthy || cmd.action == "fault-clear"),
            "requires a suitable simulation session",
        ),
        "dp200-settings-update"
        | "dp200-preset-update"
        | "dp200-preset-select"
        | "dp200-statistics-clear"
        | "dp200-bluetooth-name-update" => {
            require(
                dedicated && s["model"] == "DP200" && healthy && s["isBusy"] == false,
                "a ready, fault-free DP200 hardware session is required",
            )?;
            if matches!(
                cmd.action,
                "dp200-preset-select" | "dp200-bluetooth-name-update"
            ) {
                require(
                    s["transport"] == "USB HID",
                    "this feature requires a USB HID connection",
                )?;
            }
            if matches!(
                cmd.action,
                "dp200-preset-select" | "dp200-bluetooth-name-update" | "dp200-statistics-clear"
            ) {
                require(
                    s["isAutomationRunning"] == false,
                    "stop automation before this device change",
                )?;
            }
            let display_only = cmd.action == "dp200-settings-update"
                && body["patch"].as_object().is_some_and(|p| {
                    !p.is_empty()
                        && p.keys().all(|key| {
                            matches!(
                                key.as_str(),
                                "backlightLevel" | "screenOffLevel" | "volumeLevel"
                            )
                        })
                });
            require(
                s["outputOn"] == false
                    || display_only
                    || cmd.action == "dp200-bluetooth-name-update",
                "this device change requires output already off",
            )
        }
        "output" | "setpoints" => {
            require(
                s["isAutomationRunning"] == false,
                "manual control requires automation to be idle",
            )?;
            require(
                dedicated || simulated && s["canControl"] == true,
                "live control channel is not ready",
            )?;
            require(
                healthy || dedicated && cmd.action == "output" && body["enabled"] == false,
                "fault or unknown protection state; only DP200 output-off is permitted",
            )?;
            if hardware && cmd.action == "setpoints" {
                require(
                    s["outputOn"] == false
                        || s["outputOn"] == true
                            && within_power(&body["voltage"], &body["current"]),
                    "output unknown or setpoints exceed 200 W while output is on",
                )?;
            }
            if hardware && cmd.action == "output" && body["enabled"] == true {
                require(
                    s["outputOn"].is_boolean()
                        && within_power(&s["voltageSetpoint"], &s["currentSetpoint"]),
                    "unknown output, invalid setpoints or power above 200 W",
                )?;
            }
            Ok(())
        }
        _ => Err(Error::usage("no preflight for this action; no write sent")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observation_has_a_closed_fifteen_second_window() {
        let now = Utc::now();
        for ms in [-1, 0, 1, 14999, 15000, 15001] {
            let seen = now - TimeDelta::milliseconds(ms);
            assert_eq!(
                fresh(
                    &json!({"name":"test","address":"ABCDEF012345","lastSeenUtc":seen.to_rfc3339()}),
                    now
                ),
                (0..=15000).contains(&ms)
            );
        }
    }
}
