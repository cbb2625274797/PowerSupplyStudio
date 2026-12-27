use super::{Command, Error, Result, Value, args, equal, exact, guid, integer};

fn receipt(v: &Value, session: &str) -> bool {
    let state = &v["state"];
    guid(&v["operationId"])
        && v["outcome"] == "confirmed"
        && state["sessionId"] == session
        && state["isConnected"] == true
        && state["isReplaying"] == false
        && state["sourceKind"] == "hardware"
}

fn details(v: &Value) -> bool {
    let d = &v["details"];
    // Version and serial metadata depend on device capabilities.
    exact(v, &["sessionId", "details"])
        && d["model"].is_string()
        && d["transport"].is_string()
        && [
            "fullMetadata",
            "supportsPresetSelection",
            "supportsBluetoothName",
            "supportsStatisticsClear",
            "supportsFullDeviceDetails",
            "supportsChannelState",
            "supportsDroppedSamples",
        ]
        .iter()
        .all(|k| d[*k].is_boolean())
}

fn settings(v: &Value) -> bool {
    exact(
        v,
        &[
            "overpowerDeciwatts",
            "overheatCelsius",
            "reverseProtectionEnabled",
            "autoOutputEnabled",
            "panelLocked",
            "backlightLevel",
            "screenOffLevel",
            "volumeLevel",
        ],
    ) && integer(&v["overpowerDeciwatts"], 100, 2150)
        && integer(&v["overheatCelsius"], 50, 80)
        && v["reverseProtectionEnabled"].is_boolean()
        && v["autoOutputEnabled"].is_boolean()
        && v["panelLocked"].is_boolean()
        && integer(&v["backlightLevel"], 2, 20)
        && integer(&v["screenOffLevel"], 0, 6)
        && integer(&v["volumeLevel"], 0, 3)
}

// Readback permits 30.5 V OVP even though writes are limited to 30 V.
fn group(index: usize, v: &Value) -> bool {
    exact(
        v,
        &[
            "index",
            "setMillivolts",
            "setMilliamps",
            "ovpMillivolts",
            "ocpMilliamps",
        ],
    ) && v["index"].as_u64() == Some(index as u64)
        && integer(&v["setMillivolts"], 0, 30000)
        && integer(&v["setMilliamps"], 0, 10000)
        && integer(&v["ovpMillivolts"], 0, 30500)
        && integer(&v["ocpMilliamps"], 0, 10000)
}

fn patch_matches(cmd: &Command, row: &Value, active: Option<&Value>) -> bool {
    let Some(patch) = cmd.body.as_ref().and_then(|b| b["patch"].as_object()) else {
        return false;
    };
    if let Some(active) = active {
        // Setpoints must be confirmed on a known inactive group, also on the follow-up GET.
        if (patch.contains_key("setMillivolts") || patch.contains_key("setMilliamps"))
            && (active.is_null() || active.as_u64() == cmd.index.map(|i| i as u64))
        {
            return false;
        }
    }
    !patch.is_empty()
        && patch
            .iter()
            .all(|(key, x)| row.get(key).is_some_and(|y| equal(x, y)))
}

fn presets(cmd: &Command, v: &Value) -> bool {
    let Some(groups) = v["groups"].as_array() else {
        return false;
    };
    let active = &v["activeIndex"];
    if groups.len() != 10
        || !groups.iter().enumerate().all(|(i, g)| group(i, g))
        || !(active.is_null() || integer(active, 0, 9))
    {
        return false;
    }
    if cmd.action == "dp200-presets" {
        return true;
    }
    let Some(index) = cmd.index.filter(|i| *i < 10) else {
        return false;
    };
    if cmd.action == "dp200-preset-select" {
        active.as_u64() == Some(index as u64)
    } else {
        patch_matches(cmd, &groups[index], Some(active))
    }
}

fn valid(cmd: &Command, v: &Value, snapshot: bool) -> bool {
    let Some(session) = cmd.session.as_deref() else {
        return false;
    };
    if v["sessionId"] != session {
        return false;
    }
    if cmd.action == "dp200-details" {
        return snapshot && details(v);
    }
    if snapshot {
        if !v["revision"]
            .as_str()
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return false;
        }
    } else if !receipt(v, session) {
        return false;
    }

    match cmd.action {
        "dp200-bluetooth-name" | "dp200-bluetooth-name-update" => {
            let shape = if snapshot {
                exact(v, &["sessionId", "revision", "name"])
            } else {
                exact(v, &["operationId", "sessionId", "outcome", "state", "name"])
            };
            shape
                && v["name"].as_str().is_some_and(args::valid_name)
                && if cmd.action == "dp200-bluetooth-name" {
                    snapshot
                } else {
                    cmd.body
                        .as_ref()
                        .is_some_and(|body| v["name"] == body["name"])
                }
        }
        "dp200-statistics-clear" => {
            !snapshot && exact(v, &["operationId", "sessionId", "outcome", "state"])
        }
        "dp200-settings" | "dp200-settings-update" => {
            let shape = if snapshot {
                exact(v, &["sessionId", "revision", "settings"])
            } else {
                exact(
                    v,
                    &["operationId", "sessionId", "outcome", "state", "settings"],
                )
            };
            shape
                && settings(&v["settings"])
                && if cmd.action == "dp200-settings" {
                    snapshot
                } else {
                    patch_matches(cmd, &v["settings"], None)
                }
        }
        "dp200-presets" | "dp200-preset-select" | "dp200-preset-update" => {
            let shape = if snapshot {
                exact(v, &["sessionId", "revision", "groups", "activeIndex"])
            } else {
                exact(
                    v,
                    &[
                        "operationId",
                        "sessionId",
                        "outcome",
                        "state",
                        "groups",
                        "activeIndex",
                    ],
                )
            };
            shape && (snapshot || cmd.action != "dp200-presets") && presets(cmd, v)
        }
        _ => false,
    }
}

pub fn dp200(cmd: &Command, data: &Value, snapshot: bool) -> Result<()> {
    if !valid(cmd, data, snapshot) {
        return Err(Error::confirmation(
            "DP200 session, settings or confirmation invalid; inspect device, do not retry",
        ));
    }
    Ok(())
}
