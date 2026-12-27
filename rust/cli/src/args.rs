//! Only fixed route templates and validated arguments reach the transport.
use crate::{Command, Error, Invocation, MAX_BODY, Result, strict_json, validate};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use uuid::Uuid;

#[cfg(test)]
mod tests;

#[rustfmt::skip]
pub const ROUTES: &[(&str, &str, &str)] = &[
    ("inspect", "GET", "/openapi.json"),
    ("dp200-settings", "GET", "/api/v1/dp200/settings"),
    ("dp200-presets", "GET", "/api/v1/dp200/presets"),
    ("dp200-details", "GET", "/api/v1/dp200/details"),
    ("dp200-bluetooth-name", "GET", "/api/v1/dp200/bluetooth-name"),
    ("openapi", "GET", "/openapi.json"),
    ("state", "GET", "/api/v1/state"),
    ("latest", "GET", "/api/v1/telemetry/latest"),
    ("samples", "GET", "/api/v1/telemetry/samples"),
    ("settings", "GET", "/api/v1/settings"),
    ("automation", "GET", "/api/v1/automation"),
    ("automation-programs", "GET", "/api/v1/automation/programs"),
    ("replay-files", "GET", "/api/v1/replay/files"),
    ("devices", "GET", "/api/v1/ble/devices"),
    ("logs", "GET", "/api/v1/logs"),
    ("trigger-config", "GET", "/api/v1/trigger/config"),
    ("trigger-status", "GET", "/api/v1/trigger/status"),
    ("trigger-captures", "GET", "/api/v1/trigger/captures"),
    ("trigger-samples", "GET", "/api/v1/trigger/samples"),
    ("trigger-config-update", "PUT", "/api/v1/trigger/config"),
    ("trigger-arm", "POST", "/api/v1/trigger/arm"),
    ("trigger-disarm", "POST", "/api/v1/trigger/disarm"),
    ("trigger-save", "POST", "/api/v1/trigger/save"),
    ("automation-sequence-update", "PUT", "/api/v1/automation/programs/sequence"),
    ("automation-sweep-update", "PUT", "/api/v1/automation/programs/sweep"),
    ("automation-timer-update", "PUT", "/api/v1/automation/programs/timer"),
    ("automation-run", "POST", "/api/v1/automation/run"),
    ("automation-stop", "POST", "/api/v1/automation/stop"),
    ("replay-start", "POST", "/api/v1/replay/start"),
    ("replay-stop", "POST", "/api/v1/replay/stop"),
    ("ble-connect", "POST", "/api/v1/ble/connect"),
    ("ble-disconnect", "POST", "/api/v1/ble/disconnect"),
    ("emergency-stop", "POST", "/api/v1/control/emergency-stop"),
    ("dp200-settings-update", "PUT", "/api/v1/dp200/settings"),
    ("dp200-preset-update", "PUT", "/api/v1/dp200/presets"),
    ("dp200-preset-select", "POST", "/api/v1/dp200/presets/{index}/select"),
    ("dp200-statistics-clear", "POST", "/api/v1/dp200/statistics/clear"),
    ("dp200-bluetooth-name-update", "PUT", "/api/v1/dp200/bluetooth-name"),
    ("simulate-start", "POST", "/api/v1/simulation/start"),
    ("output", "PUT", "/api/v1/control/output"),
    ("setpoints", "PUT", "/api/v1/control/setpoints"),
    ("limits", "PUT", "/api/v1/control/limits"),
    ("fault-clear", "POST", "/api/v1/control/fault/clear"),
    ("scan-start", "POST", "/api/v1/ble/scan/start"),
    ("scan-stop", "POST", "/api/v1/ble/scan/stop"),
    ("record-start", "POST", "/api/v1/recording/start"),
    ("record-stop", "POST", "/api/v1/recording/stop"),
    ("refresh", "PUT", "/api/v1/settings/refresh"),
    ("preset-update", "PUT", "/api/v1/settings/presets/{index}"),
    ("preset-apply", "POST", "/api/v1/settings/presets/{index}/apply"),
    ("settings-save", "POST", "/api/v1/settings/save"),
];

pub fn valid_file(s: &str) -> bool {
    (5..=128).contains(&s.len())
        && s.is_ascii()
        && s[s.len() - 4..].eq_ignore_ascii_case(".csv")
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

pub fn valid_name(s: &str) -> bool {
    (1..=19).contains(&s.len()) && s.trim() == s && s.bytes().all(|c| (b' '..=b'~').contains(&c))
}

fn identifier(s: &str) -> Result<String> {
    if s.len() != 32 || !s.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(Error::usage(
            "expected a 32-character hexadecimal identifier",
        ));
    }
    Ok(s.to_owned())
}

fn port(url: &str) -> Result<u16> {
    let invalid = || {
        Error::usage(
            "base URL must be exactly http://127.0.0.1:<port> with optional trailing slash",
        )
    };
    let s = url
        .strip_suffix('/')
        .unwrap_or(url)
        .strip_prefix("http://127.0.0.1:")
        .ok_or_else(invalid)?;
    let n = s.parse::<u16>().map_err(|_| invalid())?;
    if n == 0 || n.to_string() != s {
        return Err(invalid());
    }
    Ok(n)
}

fn guid(s: &str) -> Result<Uuid> {
    Uuid::parse_str(s).map_err(|_| Error::usage("expected a GUID"))
}

fn boolean(s: &str) -> Result<bool> {
    s.parse()
        .map_err(|_| Error::usage("expected true or false"))
}

fn integer(s: &str, min: u64, max: u64) -> Result<u64> {
    s.parse::<u64>()
        .ok()
        .filter(|n| (min..=max).contains(n))
        .ok_or_else(|| Error::usage(format!("expected an integer in {min}..{max}")))
}

// Consume once; reject leftover flags, including options from other actions.
#[derive(Default)]
struct Options<'a>(BTreeMap<&'a str, &'a str>);
impl<'a> Options<'a> {
    fn take(&mut self, flag: &str) -> Option<&'a str> {
        self.0.remove(flag)
    }
    fn required(&mut self, flag: &'static str) -> Result<&'a str> {
        self.take(flag)
            .ok_or_else(|| Error::usage(format!("missing {flag}")))
    }
    fn bounded(&mut self, flag: &'static str, max: u64) -> Result<usize> {
        Ok(integer(self.required(flag)?, 0, max)? as usize)
    }
    fn number(&mut self, flag: &'static str) -> Result<f64> {
        self.required(flag)?
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .ok_or_else(|| Error::usage(format!("{flag} must be finite")))
    }
    fn check_empty(&self) -> Result<()> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(Error::usage("unexpected or misplaced option; see --help"))
        }
    }
}

fn syntax(action: &str) -> &'static str {
    match action {
        "samples" => "[--cursor N] [--limit 1..2000] [--epoch GUID]",
        "trigger-samples" => "--capture-id GUID [--cursor N] [--limit 1..2000]",
        "logs" => "[--limit 1..200]",
        "trigger-config-update" => "--rules-json JSON",
        "trigger-save" => "--capture-id GUID",
        "automation-sequence-update" | "automation-sweep-update" | "automation-timer-update" => {
            "--program-json JSON"
        }
        "automation-run" => "--session HEX32 --program sequence|sweep|timer",
        "replay-start" => "--file-name CSV_BASENAME",
        "ble-connect" => "(--address UPPER_HEX12 | --device-name EXACT_NAME)",
        "dp200-settings-update" => {
            "--session HEX32 --revision HEX32 PATCH\n    PATCH: --overpower-deciwatts 100..2150, --overheat-celsius 50..80, --reverse-protection-enabled true|false, --backlight-level 2..20, --screen-off-level 0..6, --volume-level 0..3\n    Use separately: --auto-output-enabled true|false OR --panel-locked true|false"
        }
        "dp200-preset-update" => {
            "--session HEX32 --revision HEX32 --index 0..9 PATCH\n    PATCH: --set-millivolts 0..30000, --set-milliamps 0..10000, --ovp-millivolts 0..30000, --ocp-milliamps 0..10000"
        }
        "dp200-preset-select" => "--session HEX32 --revision HEX32 --index 0..9",
        "dp200-bluetooth-name-update" => "--session HEX32 --revision HEX32 --name ASCII_NAME",
        "output" => "--session HEX32 (--on | --off)",
        "setpoints" => "--session HEX32 --voltage 0..30 --current 0..10 (up to three decimals)",
        "limits" => "--session HEX32 --ovp V --ocp A --opp W",
        "refresh" => "--meter-index 0..2 --wave-index 0..2",
        "preset-update" => {
            "--index 0..9 --name NAME --voltage 0..30 --current 0..10 --enabled true|false"
        }
        "preset-apply" => "--session HEX32 --index 0..9",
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
        | "record-stop" => "--session HEX32",
        _ => "",
    }
}

fn help(selected: Option<&str>) -> Invocation {
    let mut out = String::from(
        "Power Supply Studio loopback client\nUsage: dp200 [--instance lowercase_hex32 | --base-url http://127.0.0.1:<port>] [--write] ACTION [OPTIONS]\n       dp200 --self-test (offline)\n       dp200 [ACTION] -h | --help\nStart with inspect to check API compatibility and read current state.\n--write is required only for state-changing actions, before ACTION.\n",
    );
    for &(action, method, _) in ROUTES {
        if selected.is_none() || selected == Some(action) {
            let prefix = if method == "GET" { "" } else { "--write " };
            out.push_str(format!("  {prefix}{action} {}", syntax(action)).trim_end());
            out.push('\n');
        }
    }
    Invocation::Help(out)
}

pub fn parse(argv: &[String]) -> Result<Invocation> {
    let mut args = argv.iter().map(String::as_str);
    let mut globals = Options::default();
    let mut opts = Options::default();
    let mut route = None;
    while let Some(arg) = args.next() {
        if matches!(arg, "--help" | "-h") {
            return Ok(help(route.map(|(action, _, _)| action)));
        }
        if !arg.starts_with("--") {
            if route.is_some() {
                return Err(Error::usage("unexpected positional argument"));
            }
            route = Some(
                *ROUTES
                    .iter()
                    .find(|r| r.0 == arg)
                    .ok_or_else(|| Error::usage("unknown action; see --help"))?,
            );
            continue;
        }
        let (key, inline) = arg
            .split_once('=')
            .map_or((arg, None), |(k, v)| (k, Some(v)));
        let value = match (key, inline) {
            ("--write" | "--self-test" | "--on" | "--off", None) => "",
            ("--write" | "--self-test" | "--on" | "--off", Some(_)) => {
                return Err(Error::usage("flag takes no value"));
            }
            (_, Some(v)) => v,
            (_, None) => args
                .next()
                .filter(|v| !v.starts_with('-'))
                .ok_or_else(|| Error::usage("missing option value"))?,
        };
        let dest = if route.is_some() {
            &mut opts
        } else {
            &mut globals
        };
        if dest.0.insert(key, value).is_some() {
            return Err(Error::usage("duplicate option"));
        }
    }
    let instance = globals.take("--instance").map(identifier).transpose()?;
    if instance
        .as_ref()
        .is_some_and(|s| s.bytes().any(|c| c.is_ascii_uppercase()))
    {
        return Err(Error::usage("instance must be lowercase hex"));
    }
    let port = globals.take("--base-url").map(port).transpose()?;
    if instance.is_some() && port.is_some() {
        return Err(Error::usage("choose either --instance or --base-url"));
    }
    let write = globals.take("--write").is_some();
    let test = globals.take("--self-test").is_some();
    globals.check_empty()?;
    if test {
        if route.is_some() || write || port.is_some() || instance.is_some() {
            return Err(Error::usage("use --self-test alone"));
        }
        return Ok(Invocation::SelfTest);
    }
    let (action, method, path) =
        route.ok_or_else(|| Error::usage("an action is required (or use --self-test)"))?;
    if write != (method != "GET") {
        return Err(Error::usage(if write {
            "--write applies only to a state-changing action"
        } else {
            "state-changing action requires --write before the action"
        }));
    }
    let mut cmd = Command {
        instance,
        port,
        action,
        method,
        path: path.to_owned(),
        body: None,
        session: None,
        device_name: None,
        index: None,
        cursor: 0,
        limit: 0,
        capture_id: None,
    };
    if write {
        let body = payload(&mut cmd, &mut opts)?;
        if serde_json::to_vec(&body)
            .map_err(|_| Error::usage("invalid body"))?
            .len()
            > MAX_BODY
        {
            return Err(Error::usage("request exceeds 64 KiB"));
        }
        cmd.body = Some(body);
    } else {
        read_query(&mut cmd, &mut opts)?;
    }
    opts.check_empty()?;
    Ok(Invocation::Run(cmd))
}

fn read_query(cmd: &mut Command, o: &mut Options) -> Result<()> {
    match cmd.action {
        "dp200-settings" | "dp200-presets" | "dp200-details" | "dp200-bluetooth-name" => {
            let session = identifier(o.required("--session")?)?;
            cmd.path.push_str(&format!("?expectedSessionId={session}"));
            cmd.session = Some(session);
        }
        "logs" => {
            cmd.limit = integer(o.take("--limit").unwrap_or("100"), 1, 200)? as usize;
            cmd.path.push_str(&format!("?limit={}", cmd.limit));
        }
        "samples" | "trigger-samples" => {
            cmd.cursor = integer(o.take("--cursor").unwrap_or("0"), 0, u64::MAX)?;
            cmd.limit = integer(o.take("--limit").unwrap_or("200"), 1, 2000)? as usize;
            cmd.path.push('?');
            if cmd.action == "trigger-samples" {
                let id = guid(o.required("--capture-id")?)?.to_string();
                cmd.path.push_str(&format!("captureId={id}&"));
                cmd.capture_id = Some(id);
            }
            cmd.path
                .push_str(&format!("cursor={}&limit={}", cmd.cursor, cmd.limit));
            if cmd.action == "samples"
                && let Some(epoch) = o.take("--epoch")
            {
                guid(epoch)?;
                // Keep the original epoch spelling as in Python's urlencode.
                cmd.path.push_str("&epoch=");
                cmd.path.push_str(
                    &epoch
                        .replace(':', "%3A")
                        .replace('{', "%7B")
                        .replace('}', "%7D"),
                );
            }
        }
        _ => {}
    }
    Ok(())
}

fn patch(o: &mut Options, preset: bool) -> Result<Value> {
    let mut fields = serde_json::Map::new();
    let numeric = if preset {
        [
            ("--set-millivolts", "setMillivolts", 0, 30000),
            ("--set-milliamps", "setMilliamps", 0, 10000),
            ("--ovp-millivolts", "ovpMillivolts", 0, 30000),
            ("--ocp-milliamps", "ocpMilliamps", 0, 10000),
        ]
        .as_slice()
    } else {
        [
            ("--overpower-deciwatts", "overpowerDeciwatts", 100, 2150),
            ("--overheat-celsius", "overheatCelsius", 50, 80),
            ("--backlight-level", "backlightLevel", 2, 20),
            ("--screen-off-level", "screenOffLevel", 0, 6),
            ("--volume-level", "volumeLevel", 0, 3),
        ]
        .as_slice()
    };
    for &(flag, key, min, max) in numeric {
        if let Some(v) = o.take(flag) {
            fields.insert(key.into(), integer(v, min, max)?.into());
        }
    }
    if !preset {
        for (flag, key) in [
            ("--reverse-protection-enabled", "reverseProtectionEnabled"),
            ("--auto-output-enabled", "autoOutputEnabled"),
            ("--panel-locked", "panelLocked"),
        ] {
            if let Some(v) = o.take(flag) {
                fields.insert(key.into(), boolean(v)?.into());
            }
        }
    }
    if fields.is_empty() {
        return Err(Error::usage("supply at least one explicit device setting"));
    }
    if fields.len() != 1
        && (fields.contains_key("autoOutputEnabled") || fields.contains_key("panelLocked"))
    {
        return Err(Error::usage(
            "power-on behavior and panel lock each require a separate action",
        ));
    }
    Ok(Value::Object(fields))
}

fn setpoints(o: &mut Options, precise: bool) -> Result<(f64, f64)> {
    let v = o.number("--voltage")?;
    let a = o.number("--current")?;
    if !(0.0..=30.0).contains(&v) || !(0.0..=10.0).contains(&a) {
        return Err(Error::usage("expected voltage 0..30 V and current 0..10 A"));
    }
    if precise && [v, a].iter().any(|&n| (n * 1000.0).round() / 1000.0 != n) {
        return Err(Error::usage("setpoints allow at most three decimal places"));
    }
    Ok((v, a))
}

fn payload(cmd: &mut Command, o: &mut Options) -> Result<Value> {
    let action = cmd.action;
    if matches!(
        action,
        "dp200-preset-update" | "dp200-preset-select" | "preset-update" | "preset-apply"
    ) {
        let index = o.bounded("--index", 9)?;
        cmd.index = Some(index);
        cmd.path = cmd.path.replace("{index}", &index.to_string());
    }
    match action {
        "trigger-config-update" => {
            let data = strict_json(o.required("--rules-json")?.as_bytes())?;
            validate::rules(&data)?;
            Ok(data)
        }
        "automation-sequence-update" | "automation-sweep-update" | "automation-timer-update" => {
            let data = strict_json(o.required("--program-json")?.as_bytes())?;
            let kind = action
                .trim_start_matches("automation-")
                .trim_end_matches("-update");
            validate::program(kind, &data)?;
            Ok(data)
        }
        "trigger-save" => {
            cmd.capture_id = Some(guid(o.required("--capture-id")?)?.to_string());
            Ok(json!({"captureId":cmd.capture_id}))
        }
        "replay-start" => {
            let name = o.required("--file-name")?;
            if !valid_file(name) {
                return Err(Error::usage("expected a listed CSV basename, not a path"));
            }
            Ok(json!({"fileName":name}))
        }
        "ble-connect" => match (o.take("--address"), o.take("--device-name")) {
            (Some(s), None)
                if s.len() == 12
                    && s.bytes()
                        .all(|c| c.is_ascii_digit() || (b'A'..=b'F').contains(&c)) =>
            {
                Ok(json!({"address":s}))
            }
            (None, Some(name)) if !name.trim().is_empty() && !name.contains(char::is_control) => {
                cmd.device_name = Some(name.to_owned());
                Ok(json!({"address":null}))
            }
            _ => Err(Error::usage(
                "choose one uppercase 12-hex BLE address or exact device name",
            )),
        },
        "replay-stop" | "simulate-start" | "scan-start" | "scan-stop" | "settings-save" => {
            Ok(json!({}))
        }
        "refresh" => Ok(
            json!({"meterIndex":o.bounded("--meter-index",2)?,"waveIndex":o.bounded("--wave-index",2)?}),
        ),
        "preset-update" => {
            let name = o.required("--name")?;
            if !validate::label(name) {
                return Err(Error::usage("preset name must contain 1..64 characters"));
            }
            let (v, a) = setpoints(o, false)?;
            Ok(
                json!({"name":name.trim(),"voltage":v,"current":a,"enabled":boolean(o.required("--enabled")?)?}),
            )
        }
        _ => session_payload(cmd, o),
    }
}

fn session_payload(cmd: &mut Command, o: &mut Options) -> Result<Value> {
    cmd.session = Some(identifier(o.required("--session")?)?);
    let mut body = json!({"expectedSessionId":cmd.session});
    match cmd.action {
        "trigger-arm"
        | "trigger-disarm"
        | "automation-stop"
        | "ble-disconnect"
        | "emergency-stop"
        | "dp200-statistics-clear"
        | "fault-clear"
        | "record-start"
        | "record-stop"
        | "preset-apply" => {}
        "automation-run" => {
            let kind = o.required("--program")?;
            if !matches!(kind, "sequence" | "sweep" | "timer") {
                return Err(Error::usage("expected sequence, sweep or timer"));
            }
            body["program"] = kind.into();
        }
        "dp200-preset-select"
        | "dp200-settings-update"
        | "dp200-preset-update"
        | "dp200-bluetooth-name-update" => {
            body["expectedRevision"] = identifier(o.required("--revision")?)?.into();
            match cmd.action {
                "dp200-preset-select" => {}
                "dp200-bluetooth-name-update" => {
                    let name = o.required("--name")?;
                    if !valid_name(name) {
                        return Err(Error::usage(
                            "Bluetooth name requires 1..19 printable ASCII characters without surrounding spaces",
                        ));
                    }
                    body["name"] = name.into();
                }
                _ => {
                    let preset = cmd.action == "dp200-preset-update";
                    body["patch"] = patch(o, preset)?;
                    if preset {
                        body["index"] = json!(cmd.index);
                    }
                }
            }
        }
        "output" => {
            let on = o.take("--on").is_some();
            if on == o.take("--off").is_some() {
                return Err(Error::usage("choose exactly one of --on and --off"));
            }
            body["enabled"] = on.into();
        }
        "setpoints" => {
            let (v, a) = setpoints(o, true)?;
            body["voltage"] = v.into();
            body["current"] = a.into();
        }
        "limits" => {
            for (flag, key) in [("--ovp", "ovp"), ("--ocp", "ocp"), ("--opp", "opp")] {
                let n = o.number(flag)?;
                if n <= 0.0 {
                    return Err(Error::usage("simulation limits must be positive"));
                }
                body[key] = n.into();
            }
        }
        _ => return Err(Error::usage("unsupported write action")),
    }
    Ok(body)
}
