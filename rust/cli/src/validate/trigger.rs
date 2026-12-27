use super::{Command, Error, Result, Value, bounded, exact, guid, integer};

fn condition(c: &Value) -> bool {
    if !exact(
        c,
        &[
            "signal",
            "comparison",
            "threshold",
            "upperThreshold",
            "durationMilliseconds",
            "enabled",
        ],
    ) || !integer(&c["durationMilliseconds"], 0, 600_000)
        || !c["enabled"].is_boolean()
    {
        return false;
    }
    let signal = c["signal"].as_str().unwrap_or_default();
    let max = match signal {
        "Voltage" => 30.0,
        "Current" => 10.0,
        "Power" => 300.0,
        "CurrentSlewRate" => 10000.0,
        "Temperature" => 200.0,
        "Protection" => 6.0,
        "OperatingMode" => 3.0,
        "Output" | "ConnectionLoss" => 1.0,
        "SampleGap" => 60000.0,
        _ => return false,
    };
    let min = if signal == "CurrentSlewRate" {
        -max
    } else {
        0.0
    };
    let (Some(low), Some(high)) = (c["threshold"].as_f64(), c["upperThreshold"].as_f64()) else {
        return false;
    };
    let instant = c["durationMilliseconds"] == 0;
    if !(min..=max).contains(&low)
        || !(min..=max).contains(&high)
        || (signal == "ConnectionLoss" && !instant)
    {
        return false;
    }
    let gap = matches!(signal, "ConnectionLoss" | "SampleGap");
    match c["comparison"].as_str() {
        Some("GreaterThan" | "GreaterThanOrEqual" | "LessThan" | "LessThanOrEqual") => true,
        Some("Equal" | "NotEqual") => !gap,
        Some("InsideRange" | "OutsideRange") => !gap && high > low,
        Some("RisingEdge" | "FallingEdge" | "Changed") => instant,
        _ => false,
    }
}

pub(super) fn valid_rules(v: &Value) -> bool {
    exact(
        v,
        &[
            "matchMode",
            "conditions",
            "preTriggerSeconds",
            "postTriggerSeconds",
            "singleShot",
            "autoSave",
        ],
    ) && matches!(v["matchMode"].as_str(), Some("All" | "Any"))
        && bounded(&v["preTriggerSeconds"], 300.0)
        && bounded(&v["postTriggerSeconds"], 120.0)
        && v["singleShot"].is_boolean()
        && v["autoSave"].is_boolean()
        && v["conditions"].as_array().is_some_and(|items| {
            (1..=8).contains(&items.len())
                && items.iter().all(condition)
                && items.iter().any(|c| c["enabled"] == true)
        })
}

pub fn rules(data: &Value) -> Result<()> {
    if !valid_rules(data) {
        return Err(Error::usage(
            "rules JSON must match the complete CaptureRuleSet with valid fields and enums",
        ));
    }
    Ok(())
}
fn nullable_string(v: &Value) -> bool {
    v.is_null() || v.is_string()
}

pub(super) fn status(v: &Value) -> bool {
    exact(
        v,
        &[
            "isArmed",
            "isCapturing",
            "progress",
            "status",
            "activeCaptureId",
            "canArm",
            "saveError",
        ],
    ) && v["isArmed"].is_boolean()
        && v["isCapturing"].is_boolean()
        && v["canArm"].is_boolean()
        && bounded(&v["progress"], 1.0)
        && v["status"].is_string()
        && nullable_string(&v["saveError"])
        && (v["activeCaptureId"].is_null() || guid(&v["activeCaptureId"]))
}

pub(super) fn capture(v: &Value) -> bool {
    exact(
        v,
        &[
            "id",
            "sessionId",
            "sourceKind",
            "reason",
            "triggeredAt",
            "completedAt",
            "triggerIndex",
            "preTriggerComplete",
            "postTriggerComplete",
            "isComplete",
            "incompleteReason",
            "csvFileName",
            "sampleCount",
            "configuration",
        ],
    ) && guid(&v["id"])
        && v["sessionId"].is_string()
        && matches!(
            v["sourceKind"].as_str(),
            Some("hardware" | "simulation" | "replay")
        )
        && v["reason"].is_string()
        && v["triggeredAt"].is_string()
        && nullable_string(&v["completedAt"])
        && v["triggerIndex"].is_u64()
        && v["preTriggerComplete"].is_boolean()
        && v["postTriggerComplete"].is_boolean()
        && v["isComplete"].is_boolean()
        && nullable_string(&v["incompleteReason"])
        && nullable_string(&v["csvFileName"])
        && integer(&v["sampleCount"], 0, 500_000)
        && valid_rules(&v["configuration"])
}

fn sample(v: &Value) -> bool {
    // Both current hosts include the unsigned device counter. Earlier
    // archives/clients had only nine fields. Keep the rest of the shape strict.
    let fields = [
        "timestamp",
        "voltage",
        "current",
        "power",
        "temperature",
        "energyWh",
        "capacityAh",
        "outputOn",
        "mode",
    ];
    let counter = v.get("workSeconds");
    v.as_object()
        .is_some_and(|obj| obj.len() == fields.len() + usize::from(counter.is_some()))
        && counter.is_none_or(|c| integer(c, 0, u32::MAX.into()))
        && v["timestamp"].is_string()
        && v["outputOn"].is_boolean()
        && integer(&v["mode"], 0, 3)
        && [
            "voltage",
            "current",
            "power",
            "temperature",
            "energyWh",
            "capacityAh",
        ]
        .iter()
        .all(|k| v[*k].as_f64().is_some_and(f64::is_finite))
}

pub(super) fn page(cmd: &Command, v: &Value) -> bool {
    let (Some(id), Some(total), Some(next), Some(items)) = (
        cmd.capture_id.as_deref(),
        v["total"].as_u64(),
        v["nextCursor"].as_u64(),
        v["samples"].as_array(),
    ) else {
        return false;
    };
    exact(v, &["captureId", "nextCursor", "total", "samples"])
        && v["captureId"] == id
        && total <= 500_000
        && next <= total
        && next.checked_sub(cmd.cursor) == Some(items.len() as u64)
        && items.len() <= cmd.limit
        && items.iter().all(sample)
}
