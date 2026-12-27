use super::{Result, Step, strict_json};
use serde_json::{Value, json};

// Concrete valid arguments for each route, also used by unit tests.
pub(crate) const S: &str = "0123456789ABCDEF0123456789abcdef";
pub(crate) const R: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
pub(crate) const ID: &str = "01234567-89ab-cdef-0123-456789abcdef";
pub(crate) const TIMER: &str = r#"{"totalSeconds":1,"outputOffAtEnd":true}"#;
pub(crate) const SEQUENCE: &str = r#"{"loop":false,"loopCount":1,"outputOffAtEnd":true,"groups":[{"name":"g","repeatCount":1,"steps":[{"name":"s","voltage":5,"current":1,"output":false,"dwellSeconds":0}]}]}"#;
pub(crate) const SWEEP: &str =
    r#"{"target":"Voltage","start":1,"stop":2,"step":1,"dwellSeconds":0,"outputOffAtEnd":true}"#;
pub(crate) const RULES: &str = r#"{"matchMode":"All","conditions":[{"signal":"Current","comparison":"GreaterThan","threshold":2,"upperThreshold":0,"durationMilliseconds":100,"enabled":true}],"preTriggerSeconds":30,"postTriggerSeconds":15,"singleShot":true,"autoSave":true}"#;

pub(crate) fn example(action: &str) -> Vec<&str> {
    let mut args = vec![action];
    match action {
        "dp200-settings"
        | "dp200-presets"
        | "dp200-details"
        | "dp200-bluetooth-name"
        | "trigger-arm"
        | "trigger-disarm"
        | "automation-stop"
        | "ble-disconnect"
        | "emergency-stop"
        | "dp200-statistics-clear"
        | "fault-clear"
        | "record-start"
        | "record-stop" => args.extend(["--session", S]),
        "trigger-samples" | "trigger-save" => args.extend(["--capture-id", ID]),
        "trigger-config-update" => args.extend(["--rules-json", RULES]),
        "automation-sequence-update" => args.extend(["--program-json", SEQUENCE]),
        "automation-sweep-update" => args.extend(["--program-json", SWEEP]),
        "automation-timer-update" => args.extend(["--program-json", TIMER]),
        "automation-run" => args.extend(["--session", S, "--program", "sweep"]),
        "replay-start" => args.extend(["--file-name", "ok.csv"]),
        "ble-connect" => args.extend(["--address", "FEDCBCDEF123"]),
        "dp200-preset-select" => args.extend(["--session", S, "--revision", R, "--index", "9"]),
        "dp200-settings-update" => {
            args.extend(["--session", S, "--revision", R, "--panel-locked", "false"])
        }
        "dp200-preset-update" => args.extend([
            "--session",
            S,
            "--revision",
            R,
            "--index",
            "9",
            "--set-millivolts",
            "0",
        ]),
        "dp200-bluetooth-name-update" => {
            args.extend(["--session", S, "--revision", R, "--name", "DP200"])
        }
        "output" => args.extend(["--session", S, "--off"]),
        "setpoints" => args.extend(["--session", S, "--voltage", "1", "--current", "1"]),
        "limits" => args.extend(["--session", S, "--ovp", "1", "--ocp", "1", "--opp", "1"]),
        "refresh" => args.extend(["--meter-index", "0", "--wave-index", "2"]),
        "preset-apply" => args.extend(["--session", S, "--index", "9"]),
        "preset-update" => args.extend([
            "--index",
            "9",
            "--name",
            "p",
            "--voltage",
            "0",
            "--current",
            "0",
            "--enabled",
            "true",
        ]),
        _ => {}
    }
    args
}

pub(super) fn state(hardware: bool) -> Value {
    json!({"sessionId":S,"sourceKind":if hardware {"hardware"}else{"simulation"},"isSimulated":!hardware,
        "isConnected":true,"hasTelemetry":true,"isReplaying":false, "canControl":!hardware,
        "transport":if hardware {"USB HID"}else{"simulation"},"controlSurface":if hardware {"dp200-dedicated-edit"}else{"simulation-generic"},"model":"DP200",
        "outputOn":false,"fault":null,"voltageSetpoint":1,"currentSetpoint":1,"isBusy":false,
        "isScanning":false,"isRecording":false,"isAutomationRunning":false})
}
fn disconnected() -> Value {
    json!({"sessionId":"none","sourceKind":"none","isConnected":false,"isSimulated":false,"isReplaying":false,
        "isBusy":false,"hasTelemetry":false,"outputOn":null,"isScanning":false,"isRecording":false})
}
fn settings() -> Value {
    let presets: Vec<_> = (0..10)
        .map(|index| json!({"index":index,"name":"p","enabled":true,"voltage":0,"current":0}))
        .collect();
    json!({"meterIndex":0,"waveIndex":2,"presets":presets})
}
fn programs() -> Result<Value> {
    Ok(
        json!({"sequence":strict_json(SEQUENCE.as_bytes())?,"timer":strict_json(TIMER.as_bytes())?,"sweep":strict_json(SWEEP.as_bytes())?}),
    )
}
fn device(action: &str, mut base: Value) -> Value {
    match action {
        "dp200-settings" | "dp200-settings-update" => {
            base["settings"] = json!({"overpowerDeciwatts":2000,"overheatCelsius":70,"reverseProtectionEnabled":true,
            "autoOutputEnabled":false,"panelLocked":false,"backlightLevel":10,"screenOffLevel":6,"volumeLevel":1})
        }
        "dp200-presets" | "dp200-preset-select" | "dp200-preset-update" => {
            base["activeIndex"] = json!(if action == "dp200-preset-select" {
                9
            } else {
                0
            });
            base["groups"]=Value::Array((0..10).map(|index| json!({"index":index,"setMillivolts":0,"setMilliamps":2000,"ovpMillivolts":30500,"ocpMilliamps":1000})).collect());
        }
        "dp200-bluetooth-name" | "dp200-bluetooth-name-update" => base["name"] = json!("DP200"),
        "dp200-details" => {
            base["details"] = json!({"model":"DP200","transport":"BLE","fullMetadata":true,"supportsPresetSelection":false,"supportsBluetoothName":false,
            "supportsStatisticsClear":true,"supportsFullDeviceDetails":true,"supportsChannelState":true,"supportsDroppedSamples":true})
        }
        _ => {}
    }
    base
}
fn snapshot(action: &str) -> Value {
    let mut base = json!({"sessionId":S});
    if action != "dp200-details" {
        base["revision"] = json!("b".repeat(32));
    }
    device(action, base)
}
fn trigger() -> Value {
    json!({"isArmed":false,"isCapturing":false,"saveError":null,"activeCaptureId":null,"canArm":true,"status":"idle","progress":0})
}
fn files() -> Value {
    json!([{"fileName":"ok.csv","sizeBytes":100,"lastWriteUtc":"2026-01-01T00:00:00Z"}])
}
fn devices() -> Value {
    json!([{"address":"FEDCBCDEF123","lastSeenUtc":chrono::Utc::now().to_rfc3339(),"name":"DP200-FEDCBCDEF123"}])
}
fn sample() -> Value {
    json!({"mode":1,"timestamp":"2026-01-01T00:00:00Z","outputOn":true,"voltage":1,"current":1,"power":1,
        "temperature":25.125,"energyWh":0,"capacityAh":0,"workSeconds":u32::MAX})
}
fn response(action: &str) -> Value {
    let mut s = state(action.starts_with("dp200-") || action == "ble-connect");
    match action {
        "automation-run" => s["isAutomationRunning"] = json!(true),
        "record-start" => s["isRecording"] = json!(true),
        "scan-start" => s["isScanning"] = json!(true),
        "replay-start" => {
            s["isReplaying"] = json!(true);
            s["sourceKind"] = json!("replay");
        }
        "ble-disconnect" => s = disconnected(),
        _ => {}
    }
    device(
        action,
        json!({"operationId":ID,"sessionId":S,"outcome":"confirmed","state":s}),
    )
}
fn expected_body(action: &str) -> Result<Value> {
    Ok(match action {
        "ble-connect" => json!({"address":"FEDCBCDEF123"}),
        "replay-start" => json!({"fileName":"ok.csv"}),
        "automation-run" => json!({"expectedSessionId":S,"program":"sweep"}),
        "output" => json!({"expectedSessionId":S,"enabled":false}),
        "setpoints" => json!({"expectedSessionId":S,"voltage":1,"current":1}),
        "limits" => json!({"expectedSessionId":S,"ovp":1,"ocp":1,"opp":1}),
        "refresh" => json!({"meterIndex":0,"waveIndex":2}),
        "preset-update" => json!({"name":"p","voltage":0,"current":0,"enabled":true}),
        "trigger-config-update" => strict_json(RULES.as_bytes())?,
        "trigger-save" => json!({"captureId":ID}),
        "automation-sequence-update" => strict_json(SEQUENCE.as_bytes())?,
        "automation-sweep-update" => strict_json(SWEEP.as_bytes())?,
        "automation-timer-update" => strict_json(TIMER.as_bytes())?,
        "dp200-settings-update" => {
            json!({"expectedSessionId":S,"expectedRevision":R,"patch":{"panelLocked":false}})
        }
        "dp200-preset-update" => {
            json!({"expectedSessionId":S,"expectedRevision":R,"index":9,"patch":{"setMillivolts":0}})
        }
        "dp200-preset-select" => json!({"expectedSessionId":S,"expectedRevision":R}),
        "dp200-bluetooth-name-update" => {
            json!({"expectedSessionId":S,"expectedRevision":R,"name":"DP200"})
        }
        "scan-start" | "scan-stop" | "replay-stop" | "settings-save" | "simulate-start" => {
            json!({})
        }
        _ => json!({"expectedSessionId":S}),
    })
}

pub(super) fn script(
    action: &str,
    method: &'static str,
    path: &str,
    doc: &Value,
) -> Result<Vec<Step>> {
    let mut steps = Vec::new();
    let state_path = "/api/v1/state";
    if method == "GET" {
        let (query, data) = match action {
            "inspect" => {
                steps.push(Step::get("/openapi.json", doc.clone()));
                steps.push(Step::get(state_path, state(false)));
                return Ok(steps);
            }
            "openapi" => (String::new(), doc.clone()),
            "devices" => (String::new(), devices()),
            "replay-files" => (String::new(), files()),
            "automation-programs" => (String::new(), programs()?),
            "automation" => (String::new(), json!({"isRunning":false})),
            "settings" => (String::new(), settings()),
            "latest" => (
                String::new(),
                json!({"sourceKind":"simulation","sample":sample()}),
            ),
            "samples" => (
                "?cursor=0&limit=200".into(),
                json!({"sourceKind":"simulation","samples":[sample()],"epoch":ID,"oldestCursor":0,"nextCursor":1,"requestedCursor":0,"lostSamples":0}),
            ),
            "trigger-samples" => (
                format!("?captureId={ID}&cursor=0&limit=200"),
                json!({"captureId":ID,"nextCursor":1,"total":1,"samples":[sample()]}),
            ),
            "trigger-captures" => (String::new(), json!([])),
            "trigger-config" => (String::new(), strict_json(RULES.as_bytes())?),
            "trigger-status" => (String::new(), trigger()),
            "logs" => ("?limit=100".into(), json!([])),
            "state" => (String::new(), state(false)),
            _ if action.starts_with("dp200-") => {
                (format!("?expectedSessionId={S}"), snapshot(action))
            }
            _ => return Err(crate::Error::http("missing read fixture")),
        };
        steps.push(Step::get(format!("{path}{query}"), data));
        return Ok(steps);
    }
    let mut s = state(action.starts_with("dp200-") || action == "ble-disconnect");
    match action {
        "record-stop" => s["isRecording"] = json!(true),
        "automation-stop" => s["isAutomationRunning"] = json!(true),
        "replay-stop" => s["isReplaying"] = json!(true),
        "simulate-start" | "ble-connect" => s = disconnected(),
        _ => {}
    }
    let receipt = match action {
        "automation-sequence-update" | "automation-sweep-update" | "automation-timer-update" => {
            steps.push(Step::get("/api/v1/automation", json!({"isRunning":false})));
            programs()?
        }
        "trigger-config-update" => {
            steps.push(Step::get("/api/v1/trigger/status", trigger()));
            response(action)
        }
        "refresh" | "preset-update" => settings(),
        "scan-start" | "scan-stop" | "trigger-save" | "settings-save" => response(action),
        _ => {
            steps.push(Step::get(state_path, s));
            if action == "replay-start" {
                steps.push(Step::get("/api/v1/replay/files", files()));
            }
            if action == "ble-connect" {
                steps.push(Step::get("/api/v1/ble/devices", devices()));
            }
            response(action)
        }
    };
    steps.push(Step {
        method,
        path: path.replace("{index}", "9"),
        body: Some(expected_body(action)?),
        status: 200,
        data: receipt,
    });
    match action {
        "emergency-stop" | "output" | "setpoints" => {
            steps.push(Step::get(state_path, state(false)))
        }
        "refresh" | "preset-update" => steps.push(Step::get("/api/v1/settings", settings())),
        "dp200-settings-update"
        | "dp200-preset-update"
        | "dp200-preset-select"
        | "dp200-bluetooth-name-update" => {
            let resource = match action {
                "dp200-settings-update" => "settings",
                "dp200-bluetooth-name-update" => "bluetooth-name",
                _ => "presets",
            };
            steps.push(Step::get(
                format!("/api/v1/dp200/{resource}?expectedSessionId={S}"),
                snapshot(action),
            ));
        }
        _ => {}
    }
    Ok(steps)
}
