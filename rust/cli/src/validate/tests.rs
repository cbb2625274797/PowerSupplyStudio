use super::*;
use serde_json::json;

const ID: &str = "12345678-1234-1234-1234-123456789abc";
const SESSION: &str = "12345678123412341234123456789abc";
fn cmd(action: &'static str) -> Command {
    Command {
        action,
        instance: None,
        port: None,
        method: "GET",
        path: String::new(),
        body: None,
        session: Some(SESSION.into()),
        index: None,
        device_name: None,
        cursor: 1,
        limit: 1,
        capture_id: Some(ID.into()),
    }
}
fn rejected(r: Result<()>) {
    assert_eq!(r.unwrap_err().code, 5)
}
fn programs() -> Value {
    json!({
"sequence":{"loop":true,"loopCount":100,"outputOffAtEnd":false,"groups":[{"name":"组","repeatCount":10000,"steps":[{"name":"步","voltage":null,"current":10,"output":null,"dwellSeconds":86400}]}]},
"sweep":{"target":"Current","start":10,"stop":0,"step":-1,"dwellSeconds":0,"outputOffAtEnd":true},
"timer":{"totalSeconds":604800,"outputOffAtEnd":true}})
}

#[test]
fn sequence_expansion_and_types() {
    let mut s = programs()["sequence"].take();
    assert!(program("sequence", &s).is_ok());
    s["loopCount"] = json!(101);
    assert_eq!(program("sequence", &s).unwrap_err().code, 2);
    s["loop"] = json!(false);
    s["groups"][0]["name"] = json!("组".repeat(64));
    assert!(program("sequence", &s).is_ok());
    s["groups"][0]["steps"][0]["output"] = json!(0);
    assert!(program("sequence", &s).is_err());
    s["groups"][0]["steps"][0]
        .as_object_mut()
        .unwrap()
        .remove("output");
    assert!(program("sequence", &s).is_err());
}
#[test]
fn sweep_direction_and_point_budget() {
    let mut s = programs()["sweep"].take();
    for (step, ok) in [
        (-10.0 / 19999.0, true),
        (-10.0 / 19999.5, true),
        (-10.0 / 20000.0, false),
        (0.0, false),
        (0.1, false),
        (-11.0, true),
        (-1e-310, false),
    ] {
        s["step"] = json!(step);
        assert_eq!(program("sweep", &s).is_ok(), ok, "{step}");
    }
    s["stop"] = json!(10);
    s["step"] = json!(0);
    assert!(program("sweep", &s).is_ok());
}
#[test]
fn all_programs_checked_on_each_update() {
    for kind in ["sequence", "sweep", "timer"] {
        let mut p = programs();
        let mut c = cmd(match kind {
            "sequence" => "automation-sequence-update",
            "sweep" => "automation-sweep-update",
            _ => "automation-timer-update",
        });
        c.body = Some(p[kind].clone());
        p["timer"]["totalSeconds"] = json!(604800.0);
        assert!(read(&c, &p).is_ok());
        p[kind]["outputOffAtEnd"] = json!(!p[kind]["outputOffAtEnd"].as_bool().unwrap());
        rejected(read(&c, &p));
        let mut p = programs();
        p["timer"]["totalSeconds"] = json!(0);
        rejected(read(&c, &p));
        rejected(read(&cmd("automation-programs"), &p));
    }
}
fn config() -> Value {
    json!({"matchMode":"All","preTriggerSeconds":300,"postTriggerSeconds":120,"autoSave":true,"singleShot":false,
"conditions":[{"signal":"Voltage","comparison":"GreaterThan","threshold":0,"upperThreshold":1,"durationMilliseconds":0,"enabled":true}]})
}
#[test]
fn trigger_condition_matrix() {
    for (signal, comparison, low, duration, ok) in [
        ("CurrentSlewRate", "InsideRange", -10000, 600000, true),
        ("Voltage", "InsideRange", -1, 0, false),
        ("Power", "OutsideRange", 1, 0, false),
        ("SampleGap", "Equal", 0, 0, false),
        ("ConnectionLoss", "GreaterThan", 0, 1, false),
        ("ConnectionLoss", "Changed", 0, 0, true),
        ("Temperature", "RisingEdge", 0, 1, false),
        ("Output", "FallingEdge", 0, 0, true),
        ("unknown", "Changed", 0, 0, false),
    ] {
        let mut r = config();
        let c = &mut r["conditions"][0];
        c["signal"] = json!(signal);
        c["comparison"] = json!(comparison);
        c["threshold"] = json!(low);
        c["durationMilliseconds"] = json!(duration);
        assert_eq!(rules(&r).is_ok(), ok, "{signal} {comparison}");
    }
}
#[test]
fn rules_usage_vs_confirmation() {
    let mut r = config();
    let c = cmd("trigger-config");
    assert!(read(&c, &r).is_ok());
    r["conditions"][0]["enabled"] = json!(false);
    assert_eq!(rules(&r).unwrap_err().code, 2);
    rejected(read(&c, &r));
    r["conditions"] = json!(vec![config()["conditions"][0].clone(); 9]);
    rejected(read(&c, &r));
}
#[test]
fn status_and_captures() {
    let mut s = json!({"isArmed":true,"isCapturing":false,"progress":1,"status":"ok","activeCaptureId":ID,"canArm":false,"saveError":null});
    let c = cmd("trigger-status");
    assert!(read(&c, &s).is_ok());
    s["activeCaptureId"] = json!("bad");
    rejected(read(&c, &s));
    let mut a = json!([{"id":ID,"sessionId":SESSION,"sourceKind":"simulation","reason":"edge","triggeredAt":"now","completedAt":null,"triggerIndex":0,"preTriggerComplete":true,"postTriggerComplete":false,"isComplete":false,"incompleteReason":null,"csvFileName":null,"sampleCount":500000,"configuration":config()}]);
    let c = cmd("trigger-captures");
    assert!(read(&c, &a).is_ok());
    a[0]["sourceKind"] = json!("replay");
    assert!(read(&c, &a).is_ok());
    a[0]["configuration"]["unknown"] = json!(1);
    rejected(read(&c, &a));
}
#[test]
fn samples_require_exact_page_and_types() {
    let mut c = cmd("trigger-samples");
    let mut p = json!({"captureId":ID,"total":2,"nextCursor":2,"samples":[{"timestamp":"t","voltage":0,"current":0,"power":0,"temperature":-1,"energyWh":0,"capacityAh":0,"outputOn":false,"mode":3}]});
    assert!(read(&c, &p).is_ok());
    for count in [json!(0), json!(u32::MAX)] {
        p["samples"][0]["workSeconds"] = count;
        assert!(read(&c, &p).is_ok());
    }
    for count in [
        json!(-1),
        json!(4294967296u64),
        json!(true),
        Value::Null,
        json!(0.1),
    ] {
        let mut bad = p.clone();
        bad["samples"][0]["workSeconds"] = count;
        rejected(read(&c, &bad));
    }
    for (key, value) in [
        ("captureId", json!(SESSION)),
        ("nextCursor", json!(1)),
        ("total", json!(500001)),
        ("total", json!(2.0)),
    ] {
        let mut bad = p.clone();
        bad[key] = value;
        rejected(read(&c, &bad));
    }
    c.cursor = u64::MAX;
    rejected(read(&c, &p));
    c.cursor = 1;
    p["samples"][0]["mode"] = json!(true);
    rejected(read(&c, &p));
}
#[test]
fn files_and_devices() {
    let c = cmd("replay-files");
    let f = json!({"fileName":"ok.csv","sizeBytes":0,"lastWriteUtc":"t"});
    assert!(read(&c, &json!([f])).is_ok());
    rejected(read(&c, &json!([f, f])));
    let mut bad = f;
    bad["fileName"] = json!("../bad.csv");
    rejected(read(&c, &json!([bad])));
    assert!(read(&cmd("devices"), &json!([])).is_ok());
    rejected(read(&cmd("devices"), &json!({})));
}
fn envelope(snapshot: bool) -> Value {
    if snapshot {
        json!({"sessionId":SESSION,"revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"})
    } else {
        json!({"sessionId":SESSION,"operationId":ID,"outcome":"confirmed","state":{"sessionId":SESSION,"isConnected":true,"isReplaying":false,"sourceKind":"hardware"}})
    }
}
#[test]
fn hardware_receipt_requires_live_matching_session() {
    let c = cmd("dp200-statistics-clear");
    let v = envelope(false);
    assert!(dp200(&c, &v, false).is_ok());
    for (key, x) in [
        ("isConnected", json!(1)),
        ("isReplaying", json!(true)),
        ("sessionId", json!("other")),
        ("sourceKind", json!("simulation")),
    ] {
        let mut bad = v.clone();
        bad["state"][key] = x;
        rejected(dp200(&c, &bad, false));
    }
    for (key, x) in [
        ("sessionId", json!("other")),
        ("operationId", json!("bad")),
        ("outcome", json!("pending")),
        ("extra", Value::Null),
    ] {
        let mut bad = v.clone();
        bad[key] = x;
        rejected(dp200(&c, &bad, false));
    }
}
#[test]
fn name_must_match_receipt_and_revisioned_snapshot() {
    let mut c = cmd("dp200-bluetooth-name-update");
    c.body = Some(json!({"name":"DP200-X"}));
    for snap in [true, false] {
        let mut v = envelope(snap);
        v["name"] = json!("DP200-X");
        assert!(dp200(&c, &v, snap).is_ok());
        rejected(dp200(&c, &v, !snap));
        v["name"] = json!("Other");
        rejected(dp200(&c, &v, snap));
        if snap {
            let read = cmd("dp200-bluetooth-name");
            assert!(dp200(&read, &v, true).is_ok());
            v["revision"] = json!(ID);
            rejected(dp200(&read, &v, true));
        }
    }
}
#[test]
fn settings_patch_and_integer_bounds() {
    let mut c = cmd("dp200-settings-update");
    c.body = Some(json!({"patch":{"panelLocked":false}}));
    for snap in [true, false] {
        let mut v = envelope(snap);
        v["settings"] = json!({"overpowerDeciwatts":2150,"overheatCelsius":50,"reverseProtectionEnabled":true,"autoOutputEnabled":false,"panelLocked":false,"backlightLevel":2,"screenOffLevel":6,"volumeLevel":3});
        assert!(dp200(&c, &v, snap).is_ok());
        for (key, x) in [
            ("panelLocked", json!(true)),
            ("volumeLevel", json!(3.0)),
            ("overheatCelsius", json!(49)),
            ("screenOffLevel", json!(false)),
        ] {
            let mut bad = v.clone();
            bad["settings"][key] = x;
            rejected(dp200(&c, &bad, snap));
        }
    }
}
#[test]
fn presets_active_group_and_row_order() {
    let mut c = cmd("dp200-preset-update");
    c.body = Some(json!({"patch":{"setMillivolts":30000}}));
    c.index = Some(2);
    let mut select = cmd("dp200-preset-select");
    select.index = c.index;
    for snap in [true, false] {
        let mut v = envelope(snap);
        v["groups"]=Value::Array((0..10).map(|i|json!({"index":i,"setMillivolts":30000,"setMilliamps":10000,"ovpMillivolts":30500,"ocpMilliamps":0})).collect());
        v["activeIndex"] = json!(2);
        assert!(dp200(&select, &v, snap).is_ok());
        rejected(dp200(&c, &v, snap));
        v["activeIndex"] = Value::Null;
        rejected(dp200(&c, &v, snap));
        v["activeIndex"] = json!(0);
        assert!(dp200(&c, &v, snap).is_ok());
        rejected(dp200(&select, &v, snap));
        v["groups"][9]["index"] = json!(8);
        rejected(dp200(&c, &v, snap));
    }
}
#[test]
fn details_allow_device_metadata_but_require_capability_flags() {
    let c = cmd("dp200-details");
    let mut d = json!({"sessionId":SESSION,"details":{"model":"DP200","transport":"BLE","serialNumber":null,"fullMetadata":true,"supportsPresetSelection":true,"supportsBluetoothName":true,"supportsStatisticsClear":true,"supportsFullDeviceDetails":true,"supportsChannelState":false,"supportsDroppedSamples":false}});
    assert!(dp200(&c, &d, true).is_ok());
    d["details"]["fullMetadata"] = json!(1);
    rejected(dp200(&c, &d, true));
}
