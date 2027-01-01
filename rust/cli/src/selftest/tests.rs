use super::*;
use crate::{preflight, validate};

#[test]
fn shipping_self_test_checks_each_request_and_failure_without_io() {
    let (checks, operations) = run().unwrap();
    assert_eq!(operations, 50);
    assert!(checks >= 700);
}

fn command(args: &[&str]) -> Command {
    let Invocation::Run(cmd) = parse(args).unwrap() else {
        panic!()
    };
    cmd
}
fn write(action: &str) -> Command {
    let mut argv = fixture::example(action);
    argv.insert(0, "--write");
    command(&argv)
}
fn precheck(cmd: &Command, state: Value) -> Result<()> {
    let mut mock = Mock::default();
    mock.pending.push_back(Step::get("/api/v1/state", state));
    let result = preflight::check(&mut cmd.clone(), &mut mock);
    assert!(!mock.mismatch && mock.pending.is_empty());
    result.map(|_| ())
}

#[test]
fn preset_name_is_normalized_before_the_preview_and_checked_twice() {
    let make = |name: &str| {
        parse(&[
            "--write",
            "preset-update",
            "--index",
            "0",
            "--name",
            name,
            "--voltage",
            "5",
            "--current",
            "1",
            "--enabled",
            "true",
        ])
    };
    for n in [" ".to_owned(), "😀".repeat(33)] {
        assert_eq!(make(&n).unwrap_err().code, 2);
        for field in ["/groups/0/name", "/groups/0/steps/0/name"] {
            let mut sequence = strict_json(fixture::SEQUENCE.as_bytes()).unwrap();
            *sequence.pointer_mut(field).unwrap() = json!(n);
            assert_eq!(
                validate::program("sequence", &sequence).unwrap_err().code,
                2
            );
        }
    }
    let Invocation::Run(cmd) = make(" A ").unwrap() else {
        panic!()
    };
    let body = json!({"name":"A","voltage":5,"current":1,"enabled":true});
    let settings = json!({"presets":[body]});
    let step = Step {
        method: "PUT",
        path: cmd.path.clone(),
        body: Some(body),
        status: 200,
        data: settings.clone(),
    };
    let mut suite = Suite::default();
    suite
        .exercise(
            &cmd,
            vec![step.clone(), Step::get("/api/v1/settings", settings)],
            0,
            "normalization",
        )
        .unwrap();
    suite
        .exercise(
            &cmd,
            vec![
                step,
                Step::get(
                    "/api/v1/settings",
                    json!({"presets":[{"name":"A","voltage":5,"current":2,"enabled":true}]}),
                ),
            ],
            5,
            "mismatch",
        )
        .unwrap();
}

#[test]
fn partial_sweep_last_interval_does_not_break_program_confirmation() {
    let mut data = json!({"sequence":strict_json(fixture::SEQUENCE.as_bytes()).unwrap(),
        "timer":strict_json(fixture::TIMER.as_bytes()).unwrap(),
        "sweep":{"target":"Voltage","start":0,"stop":19.9995,"step":0.001,"dwellSeconds":1,"outputOffAtEnd":true}});
    for stop in [19.999, 19.9995, 20.0] {
        data["sweep"]["stop"] = json!(stop);
        for cmd in [
            command(&["automation-programs"]),
            write("automation-timer-update"),
            write("automation-sequence-update"),
        ] {
            assert_eq!(validate::read(&cmd, &data).is_ok(), stop < 20.0);
        }
    }
}

#[test]
fn preflight_distinguishes_malformed_responses_from_known_conflicts() {
    for (action, path) in [
        ("simulate-start", "state"),
        ("automation-timer-update", "automation"),
        ("trigger-config-update", "trigger/status"),
        ("replay-stop", "state"),
    ] {
        let step = Step::get(format!("/api/v1/{path}"), json!([]));
        Suite::default()
            .exercise(&write(action), vec![step], 3, "wrong preflight type")
            .unwrap();
    }
    for action in ["ble-connect", "simulate-start", "replay-start"] {
        let state = json!({"isScanning":true,"isReplaying":false,"isConnected":false,"isRecording":false,"isBusy":false,"isAutomationRunning":false});
        assert_eq!(precheck(&write(action), state).unwrap_err().code, 2);
    }
}

#[test]
fn off_readback_is_not_a_stream_but_can_confirm_a_stop() {
    let mut state = fixture::state(true);
    state["controlSurface"] = json!("none");
    state["offReadbackOnly"] = json!(true);
    state["monitorPaused"] = json!(true);
    for action in [
        "trigger-arm",
        "record-start",
        "setpoints",
        "dp200-settings-update",
    ] {
        assert_eq!(precheck(&write(action), state.clone()).unwrap_err().code, 2);
    }
    assert!(precheck(&write("emergency-stop"), state.clone()).is_ok());
    assert_eq!(contract::live_output(&state), Some(false));
    state["isRecording"] = json!(true);
    state["hasTelemetry"] = json!(false);
    assert!(precheck(&write("record-stop"), state.clone()).is_ok());
    assert_eq!(contract::live_output(&state), None);
}

#[test]
fn usb_only_automation_fault_and_power_guards() {
    let mut state = fixture::state(true);
    state["transport"] = json!("BLE");
    for action in ["dp200-bluetooth-name-update", "dp200-preset-select"] {
        assert_eq!(precheck(&write(action), state.clone()).unwrap_err().code, 2);
    }
    state["transport"] = json!("USB HID");
    state["isAutomationRunning"] = json!(true);
    for action in [
        "dp200-bluetooth-name-update",
        "dp200-preset-select",
        "dp200-statistics-clear",
        "setpoints",
        "output",
    ] {
        assert_eq!(precheck(&write(action), state.clone()).unwrap_err().code, 2);
    }
    for action in [
        "dp200-settings-update",
        "dp200-preset-update",
        "trigger-arm",
        "emergency-stop",
    ] {
        assert!(precheck(&write(action), state.clone()).is_ok());
    }
    state["isAutomationRunning"] = json!(false);
    let on = command(&["--write", "output", "--session", fixture::S, "--on"]);
    for (v, a, valid) in [
        (20.0, 10.0, true),
        (25.0, 8.0, true),
        (25.001, 8.0, false),
        (30.0, 10.0, false),
        (0.0, 10.001, false),
    ] {
        state["voltageSetpoint"] = json!(v);
        state["currentSetpoint"] = json!(a);
        assert_eq!(precheck(&on, state.clone()).is_ok(), valid);
        assert!(precheck(&write("output"), state.clone()).is_ok());
    }
    for field in ["writeUnconfirmed", "writeVerificationPending"] {
        let mut locked = fixture::state(true);
        locked[field] = json!(true);
        for action in [
            "setpoints",
            "output",
            "automation-run",
            "dp200-settings-update",
        ] {
            assert!(precheck(&write(action), locked.clone()).is_err());
        }
        assert!(precheck(&write("emergency-stop"), locked).is_ok());
    }
    state["fault"] = json!("OVP");
    assert!(precheck(&write("output"), state.clone()).is_ok());
    assert!(precheck(&on, state.clone()).is_err());
    assert!(precheck(&write("setpoints"), state).is_err());
}

#[test]
fn inspect_rejects_drift_before_state_and_never_infers_off_from_replay() {
    let doc = strict_json(CONTRACT.trim_start_matches('\u{feff}').as_bytes()).unwrap();
    for (pointer, wrong) in [
        ("/openapi", json!("3.0.0")),
        ("/info/version", json!("0")),
        ("/security", json!([])),
        (
            "/components/securitySchemes/BearerAuth/scheme",
            json!("other"),
        ),
        (
            "/components/parameters/IdempotencyKey/required",
            json!(false),
        ),
        ("/paths/~1api~1v1~1state/get/responses/200", Value::Null),
        (
            "/paths/~1api~1v1~1control~1output/put/parameters",
            json!([]),
        ),
        (
            "/paths/~1api~1v1~1control~1output/put/requestBody/required",
            json!(false),
        ),
    ] {
        let mut bad = doc.clone();
        *bad.pointer_mut(pointer).unwrap() = wrong;
        Suite::default()
            .exercise(
                &command(&["inspect"]),
                vec![Step::get("/openapi.json", bad)],
                3,
                pointer,
            )
            .unwrap();
    }
    for (field, wrong) in [
        ("sessionId", json!("none")),
        ("isSimulated", json!(true)),
        ("sourceKind", json!("replay")),
        ("isReplaying", json!(true)),
        ("hasTelemetry", json!(false)),
        ("outputOn", json!(0)),
        ("isConnected", json!(false)),
    ] {
        let mut s = fixture::state(true);
        s[field] = wrong;
        assert_eq!(contract::inspect(&s).unwrap()["outputOn"], Value::Null);
    }
}

#[test]
fn manual_selection_never_guesses_at_duplicate_or_stale_names() {
    let c = command(&[
        "--write",
        "ble-connect",
        "--device-name",
        "DP200-FEDCBCDEF123",
    ]);
    let steps = fixture::script(c.action, c.method, &c.path, &Value::Null).unwrap();
    let mut suite = Suite::default();
    suite
        .exercise(&c, steps.clone(), 0, "unique fresh name")
        .unwrap();
    for kind in ["duplicate", "old", "future", "unknown"] {
        let mut cases = steps[..2].to_vec();
        let row = &mut cases[1].data;
        match kind {
            "duplicate" => *row = json!([row[0], row[0]]),
            "old" => row[0]["lastSeenUtc"] = json!("2020-01-01T00:00:00Z"),
            "future" => row[0]["lastSeenUtc"] = json!("2999-01-01T00:00:00Z"),
            _ => row[0]["name"] = json!("other"),
        }
        suite.exercise(&c, cases, 2, kind).unwrap();
    }
}

#[test]
fn scan_confirmation_requires_the_requested_lifecycle_state() {
    for action in ["scan-start", "scan-stop"] {
        let c = write(action);
        let mut steps = fixture::script(action, c.method, &c.path, &Value::Null).unwrap();
        for bad in [Value::Null, json!(action == "scan-stop"), json!(1)] {
            steps[0].data["state"]["isScanning"] = bad;
            Suite::default()
                .exercise(&c, steps.clone(), 5, "unconfirmed discovery")
                .unwrap();
        }
    }
}
