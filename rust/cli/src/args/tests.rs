use super::*;

use crate::selftest::fixture::{ID, R, RULES, S, SEQUENCE, SWEEP, TIMER, example};

fn cli(args: &[&str]) -> Result<Invocation> {
    parse(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>())
}
fn run(args: &[&str]) -> Command {
    let Invocation::Run(cmd) = cli(args).unwrap() else {
        panic!("expected command")
    };
    cmd
}
fn bad(args: &[&str]) {
    let err = cli(args).unwrap_err();
    assert_eq!(err.code, 2);
    assert!(!err.message.contains("PRIVATE"));
}
fn write(args: &[&str]) -> Value {
    run(&[&["--write"][..], args].concat()).body.unwrap()
}

#[test]
fn every_action_has_help_and_correct_write_gate() {
    assert_eq!(ROUTES.len(), 51);
    let Invocation::Help(all) = cli(&["--help"]).unwrap() else {
        panic!()
    };
    let mut actions = std::collections::HashSet::new();
    for &(action, method, path) in ROUTES {
        assert!(actions.insert(action));
        assert!(all.contains(action));
        let Invocation::Help(help) = cli(&[action, "-h"]).unwrap() else {
            panic!()
        };
        assert!(help.contains(action));
        let args = example(action);
        let mut with = args.clone();
        with.insert(0, "--write");
        let cmd = if method == "GET" {
            bad(&with);
            run(&args)
        } else {
            bad(&args);
            run(&with)
        };
        assert_eq!(cmd.method, method);
        assert_eq!(
            cmd.path.split('?').next().unwrap(),
            path.replace("{index}", "9")
        );
        assert_eq!(cmd.body.is_some(), method != "GET");
        if args.contains(&"--session") {
            assert_eq!(cmd.session.as_deref(), Some(S));
            if let Some(b) = cmd.body {
                assert_eq!(b["expectedSessionId"], S)
            } else {
                assert!(cmd.path.ends_with(&format!("?expectedSessionId={S}")));
            }
            let mut invalid = if method == "GET" { args } else { with };
            let pos = invalid.iter().position(|&v| v == S).unwrap();
            invalid[pos] = "PRIVATE";
            bad(&invalid);
        }
    }
}

#[test]
fn global_scope() {
    assert!(matches!(cli(&["--self-test"]), Ok(Invocation::SelfTest)));
    assert_eq!(
        run(&["--instance", R, "inspect"]).instance.as_deref(),
        Some(R)
    );
    assert_eq!(run(&["inspect"]).path, "/openapi.json");
    bad(&[]);
    bad(&["PRIVATE"]);
    bad(&["--self-test", "inspect"]);
    bad(&["--self-test", "--write"]);
    bad(&["--instance", S, "inspect"]);
    bad(&[
        "--instance",
        R,
        "--base-url",
        "http://127.0.0.1:2",
        "inspect",
    ]);
    bad(&["inspect", "--instance", R]);
    bad(&["--write", "--write", "scan-stop"]);
    bad(&["--write=true", "scan-stop"]);
    bad(&["scan-stop", "--write"]);
    bad(&["--w", "scan-stop"]);
    bad(&["state", "--session", S]);
    bad(&["state", "--PRIVATE", "PRIVATE"]);
    bad(&["state", "logs"]);
}

#[test]
fn base_url_is_canonical() {
    assert_eq!(
        run(&["--base-url=http://127.0.0.1:65535/", "state"]).port,
        Some(65535)
    );
    assert_eq!(
        run(&["--base-url", "http://127.0.0.1:1", "state"]).port,
        Some(1)
    );
    for url in [
        "https://127.0.0.1:1",
        "http://localhost:1",
        "http://PRIVATE@127.0.0.1:1",
        "http://[::1]:1",
        "http://127.0.0.1",
    ] {
        bad(&["--base-url", url, "state"]);
    }
    for suffix in [
        "0",
        "01",
        "+1",
        "65536",
        "1?",
        "1#",
        "1/path",
        "1//",
        "1\r\n",
        "1 ",
        "1@PRIVATE",
    ] {
        bad(&["--base-url", &format!("http://127.0.0.1:{suffix}"), "state"]);
    }
}

#[test]
fn queries_and_identifiers() {
    assert_eq!(run(&["logs"]).path, "/api/v1/logs?limit=100");
    assert_eq!(
        run(&["samples"]).path,
        "/api/v1/telemetry/samples?cursor=0&limit=200"
    );
    let c = run(&[
        "samples",
        "--cursor=18446744073709551615",
        "--limit",
        "2000",
        "--epoch",
        S,
    ]);
    assert_eq!((c.cursor, c.limit), (u64::MAX, 2000));
    assert!(c.path.ends_with(&format!("&epoch={S}")));
    let c = run(&["trigger-samples", "--capture-id", S]);
    assert_eq!(
        c.path,
        format!("/api/v1/trigger/samples?captureId={ID}&cursor=0&limit=200")
    );
    assert_eq!(c.capture_id.as_deref(), Some(ID));
    assert_eq!(
        write(&["trigger-save", "--capture-id", S]),
        json!({"captureId":ID})
    );
    bad(&["samples", "--epoch", "PRIVATE&limit=2"]);
    bad(&["trigger-samples", "--capture-id", "PRIVATE"]);
    bad(&["samples", "--cursor", "18446744073709551616"]);
    bad(&["samples", "--cursor=-1"]);
    bad(&["samples", "--limit", "2001"]);
    bad(&["logs", "--limit", "201"]);
    bad(&["logs", "--limit", "0"]);
    bad(&["logs", "--limit=1", "--limit", "2"]);
    bad(&["logs", "--lim", "1"]);
}

#[test]
fn device_patch_independent_confirmation() {
    let base = &[
        "--write",
        "dp200-settings-update",
        "--session",
        S,
        "--revision",
        R,
    ][..];
    bad(base);
    for flag in ["--panel-locked", "--auto-output-enabled"] {
        for v in ["true", "false"] {
            let args = [base, &[flag, v]].concat();
            let b = run(&args).body.unwrap();
            assert_eq!(b["expectedRevision"], R);
            assert_eq!(b["patch"].as_object().unwrap().len(), 1);
            bad(&[args.as_slice(), &["--volume-level", "0"]].concat());
            bad(&[args.as_slice(), &["--panel-locked", "false"]].concat());
        }
    }
    for (flag, value) in [
        ("--auto-output-enabled", "True"),
        ("--volume-level", "4"),
        ("--overheat-celsius", "49"),
        ("--overpower-deciwatts", "2151"),
        ("--backlight-level", "1"),
        ("--screen-off-level", "7"),
        ("--set-milliamps", "1"),
        ("--panel-lock", "true"),
    ] {
        bad(&[base, &[flag, value]].concat());
    }
    bad(&[
        "--write",
        "dp200-settings-update",
        "--session",
        S,
        "--revision",
        "PRIVATE",
        "--volume-level",
        "1",
    ]);
    let b = run(&[
        base,
        &[
            "--overpower-deciwatts",
            "100",
            "--overheat-celsius",
            "80",
            "--reverse-protection-enabled",
            "false",
            "--volume-level",
            "0",
            "--screen-off-level",
            "6",
            "--backlight-level",
            "2",
        ],
    ]
    .concat())
    .body
    .unwrap();
    assert_eq!(
        b["patch"],
        json!({"overpowerDeciwatts":100,"overheatCelsius":80,"reverseProtectionEnabled":false,"volumeLevel":0,"screenOffLevel":6,"backlightLevel":2})
    );
}

#[test]
fn presets_are_distinct() {
    let base = &[
        "--write",
        "dp200-preset-update",
        "--session",
        S,
        "--revision",
        R,
        "--index",
        "0",
    ][..];
    let c = run(&[
        base,
        &[
            "--set-millivolts",
            "30000",
            "--set-milliamps",
            "0",
            "--ovp-millivolts",
            "0",
            "--ocp-milliamps",
            "10000",
        ],
    ]
    .concat());
    assert_eq!(c.index, Some(0));
    assert_eq!(c.path, "/api/v1/dp200/presets");
    assert_eq!(
        c.body.unwrap(),
        json!({"expectedSessionId":S,"expectedRevision":R,"index":0,"patch":{"setMillivolts":30000,"setMilliamps":0,"ovpMillivolts":0,"ocpMilliamps":10000}})
    );
    bad(&[base, &["--volume-level", "0"]].concat());
    bad(&[base, &["--ocp-milliamps", "10001"]].concat());
    bad(&["--write", "preset-apply", "--index", "10", "--session", S]);
    assert_eq!(
        write(&[
            "preset-update",
            "--index",
            "4",
            "--name",
            "测试",
            "--current",
            "1.2345",
            "--voltage",
            "30",
            "--enabled",
            "false"
        ]),
        json!({"name":"测试","current":1.2345,"voltage":30.0,"enabled":false})
    );
}

#[test]
fn ble_and_replay() {
    let c = run(&["--write", "ble-connect", "--device-name", "Device 1"]);
    assert_eq!(c.device_name.as_deref(), Some("Device 1"));
    assert_eq!(c.body.unwrap(), json!({"address":null}));
    assert_eq!(
        write(&["ble-connect", "--address", "ABCDEF123456"]),
        json!({"address":"ABCDEF123456"})
    );
    bad(&["--write", "ble-connect"]);
    bad(&["--write", "ble-connect", "--device-name= "]);
    bad(&[
        "--write",
        "ble-connect",
        "--address",
        "ABCDEF123456",
        "--device-name",
        "PRIVATE",
    ]);
    bad(&["--write", "ble-connect", "--address", "abcdef123456"]);
    assert!(valid_name("A ~"));
    assert!(valid_name(&"a".repeat(19)));
    for n in ["", " name", "name ", "a\rb", "电源", "01234567890123456789"] {
        assert!(!valid_name(n));
    }
    assert!(valid_file(&format!("{}.CsV", "x".repeat(124))));
    for f in [
        ".csv",
        "../a.csv",
        "x\\a.csv",
        "x.csv.exe",
        "a.csv\n",
        "电源.csv",
        &format!("{}.csv", "x".repeat(125)),
    ] {
        assert!(!valid_file(f));
        bad(&["--write", "replay-start", "--file-name", f]);
    }
}

#[test]
fn output_and_numbers() {
    let output = &["--write", "output", "--session", S][..];
    bad(output);
    for flags in [["--off", "--on"], ["--on", "--on"], ["--on", "--off=false"]] {
        bad(&[output, &flags].concat());
    }
    assert_eq!(
        write(&["output", "--on", "--session", S]),
        json!({"expectedSessionId":S,"enabled":true})
    );
    assert_eq!(
        write(&[
            "setpoints",
            "--session",
            S,
            "--voltage",
            "1.001",
            "--current",
            "10"
        ]),
        json!({"expectedSessionId":S,"voltage":1.001,"current":10.0})
    );
    for s in ["nan", "infinity", "1e999", "30.001", "0.0001", "-1"] {
        bad(&[
            "--write",
            "setpoints",
            "--session",
            S,
            "--voltage",
            s,
            "--current",
            "0",
        ]);
    }
    bad(&[
        "--write",
        "limits",
        "--session",
        S,
        "--ovp",
        "0",
        "--ocp",
        "1",
        "--opp",
        "1",
    ]);
    bad(&[
        "--write",
        "refresh",
        "--meter-index",
        "3",
        "--wave-index",
        "1",
    ]);
}

#[test]
fn strict_json_and_schema() {
    for (action, key, valid) in [
        ("automation-sequence-update", "--program-json", SEQUENCE),
        ("automation-sweep-update", "--program-json", SWEEP),
        ("automation-timer-update", "--program-json", TIMER),
        ("trigger-config-update", "--rules-json", RULES),
    ] {
        assert_eq!(
            write(&[action, key, valid]),
            strict_json(valid.as_bytes()).unwrap()
        );
        for invalid in [
            "null",
            "{}",
            "[]",
            "PRIVATE",
            r#"{"totalSeconds":1,"totalSeconds":2,"outputOffAtEnd":true}"#,
            r#"{"totalSeconds":NaN,"outputOffAtEnd":true}"#,
        ] {
            bad(&["--write", action, key, invalid]);
        }
    }
    bad(&[
        "--write",
        "automation-run",
        "--session",
        S,
        "--program",
        "PRIVATE",
    ]);
}

#[test]
fn serialized_body_limit_counts_utf8_bytes() {
    let mut data = strict_json(SEQUENCE.as_bytes()).unwrap();
    let mut step = data["groups"][0]["steps"][0].clone();
    step["name"] = "步".repeat(64).into();
    for (count, allowed) in [(100, true), (300, false)] {
        data["groups"][0]["steps"] = Value::Array(vec![step.clone(); count]);
        validate::program("sequence", &data).unwrap();
        let raw = data.to_string();
        assert_eq!(raw.len() <= MAX_BODY, allowed);
        let args = [
            "--write",
            "automation-sequence-update",
            "--program-json",
            &raw,
        ];
        if allowed {
            assert_eq!(run(&args).body.as_ref(), Some(&data));
        } else {
            bad(&args);
        }
    }
}
