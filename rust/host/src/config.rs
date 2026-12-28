use super::*;
use std::{fs::File, io::Write, path::Path, sync::Arc};
const SETTINGS: &str = "settings.rust.json";
const MAX_CONFIG: u64 = 1024 * 1024;
pub const CHANGED: Error = Error(409, "settings_changed");
pub const UNREADABLE: Error = Error(409, "settings_unreadable");

// Remember exactly which file was loaded. A late exit from an older instance
// must not revert another instance's edits or a newly repaired settings file.
#[derive(PartialEq)]
enum Origin {
    Missing,
    Managed(Vec<u8>),
    Local(Vec<u8>),
}
impl Origin {
    fn read(root: &Path, legacy: Option<&Path>) -> Result<Self> {
        // A dangling link is not a missing file that we may replace.
        fn read_file(path: PathBuf) -> Result<Option<Vec<u8>>> {
            match std::fs::symlink_metadata(&path) {
                Ok(_) => data::read_bounded(&path, MAX_CONFIG).map(Some),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(_) => Err(IO),
            }
        }
        if let Some(bytes) = read_file(root.join(SETTINGS))? {
            return Ok(Self::Local(bytes));
        }
        if let Some(dir) = legacy
            && let Some(bytes) = read_file(dir.join("settings.json"))?
        {
            return Ok(Self::Managed(bytes));
        }
        Ok(Self::Missing)
    }
}
struct Checkpoint {
    origin: Origin,
    legacy: Option<PathBuf>,
    // A repaired import permits a deliberate save, not an implicit exit save.
    manual: Option<(f64, f64)>,
}
impl Checkpoint {
    fn current(&self, root: &Path) -> Result<bool> {
        Ok(Origin::read(root, self.legacy.as_deref()).map_err(|_| UNREADABLE)? == self.origin)
    }
}

#[derive(Default)]
pub struct ImportReport {
    pub managed: bool,
    pub presets: Vec<usize>,
    pub defaults: Vec<&'static str>,
}
impl ImportReport {
    pub fn repaired(&self) -> bool {
        !self.presets.is_empty() || !self.defaults.is_empty()
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preset {
    pub name: String,
    pub voltage: f64,
    pub current: f64,
    pub enabled: bool,
}
impl Preset {
    fn valid_name(name: &str) -> bool {
        !name.trim().is_empty() && name.encode_utf16().count() <= 64
    }
    pub fn validate(&self) -> Result<()> {
        ensure(
            Self::valid_name(&self.name)
                && (0.0..=30.).contains(&self.voltage)
                && (0.0..=10.).contains(&self.current),
        )
    }
    // Repair the managed file field by field, never the live API payload.
    // A repaired voltage/current pair needs review before it can be applied.
    fn import(&mut self, slot: &Value) -> bool {
        let name = slot["name"].as_str().filter(|n| Self::valid_name(n));
        let voltage = slot["voltage"].as_f64().filter(|v| (0.0..=30.).contains(v));
        let current = slot["current"].as_f64().filter(|i| (0.0..=10.).contains(i));
        let enabled = slot["enabled"].as_bool();
        if let Some(name) = name {
            self.name = name.to_owned();
        }
        self.voltage = voltage.unwrap_or(self.voltage);
        self.current = current.unwrap_or(self.current);
        let valid_pair = voltage.is_some() && current.is_some();
        self.enabled = valid_pair && enabled == Some(true);
        !valid_pair || enabled.is_none() || name.is_none()
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    #[serde(skip)]
    checkpoint: Option<Arc<Checkpoint>>,
    pub voltage_setpoint: f64,
    pub current_setpoint: f64,
    meter_index: usize,
    wave_index: usize,
    // SDK-confirmed but not persisted. Keep across clones, never serialize.
    #[serde(skip)]
    session_refresh: Option<(usize, usize)>,
    pub presets: Vec<Preset>,
    pub rules: trigger::Rules,
    pub programs: Value,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            checkpoint: None,
            session_refresh: None,
            voltage_setpoint: 5.,
            current_setpoint: 1.,
            meter_index: 1,
            wave_index: 1,
            presets: (1..=10)
                .map(|i| Preset {
                    name: format!("预设 {i}"),
                    voltage: 5.,
                    current: 1.,
                    enabled: false,
                })
                .collect(),
            rules: Default::default(),
            programs: automation::defaults(),
        }
    }
}
impl Config {
    fn refresh_indices(&self) -> (usize, usize) {
        self.session_refresh
            .unwrap_or((self.meter_index, self.wave_index))
    }
    pub fn keep_session_refresh(&mut self, applied: &Self) {
        self.session_refresh = Some(applied.refresh_indices());
    }
    pub fn set_refresh(&mut self, meter: usize, wave: usize) {
        self.meter_index = meter;
        self.wave_index = wave;
        self.session_refresh = None;
    }
    pub fn rate(&self) -> u32 {
        [10, 50, 100][self.refresh_indices().1]
    }
    pub fn ms(&self) -> u32 {
        [200, 200, 100][self.refresh_indices().0]
    }
    pub fn settings(&self) -> Value {
        let (meter, wave) = self.refresh_indices();
        let presets: Vec<_> = self
            .presets
            .iter()
            .enumerate()
            .map(|(i, p)| {
                let mut v = json!(p);
                v["index"] = json!(i);
                v
            })
            .collect();
        json!({"voltageSetpoint":self.voltage_setpoint,"currentSetpoint":self.current_setpoint,"meterIndex":meter,"waveIndex":wave,"presets":presets})
    }
    fn validate(&self) -> Result<()> {
        ensure(
            self.presets.len() == 10
                && self.wave_index < 3
                && self.meter_index < 3
                && (0.0..=30.).contains(&self.voltage_setpoint)
                && (0.0..=10.).contains(&self.current_setpoint),
        )?;
        for p in &self.presets {
            p.validate()?;
        }
        self.rules.validate()?;
        for k in ["sequence", "sweep", "timer"] {
            automation::Plan::compile(k, &self.programs[k])?;
        }
        Ok(())
    }
    // The managed store serializes settings with PascalCase names (including
    // nested rule conditions). Import preferences, never apply them to hardware.
    fn legacy(bytes: &[u8]) -> Result<(Self, ImportReport)> {
        fn camel(value: Value) -> Result<Value> {
            match value {
                Value::Object(obj) => {
                    let mut result = serde_json::Map::new();
                    for (mut key, v) in obj {
                        if let Some(head) = key.get_mut(..1) {
                            head.make_ascii_lowercase();
                        }
                        // "Voltage" and "voltage" must not resolve to a silently chosen target.
                        ensure(result.insert(key, camel(v)?).is_none())?;
                    }
                    Ok(Value::Object(result))
                }
                Value::Array(items) => Ok(Value::Array(
                    items.into_iter().map(camel).collect::<Result<_>>()?,
                )),
                other => Ok(other),
            }
        }
        let original = camel(http::unique_json(
            bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes),
        )?)?;
        let fields = original.as_object().ok_or(INVALID)?;
        let mut cfg = Self::default();
        let mut report = ImportReport {
            managed: true,
            ..Default::default()
        };
        // Absent optional fields are normal on older versions. An explicitly
        // supplied but invalid field is different: report each fallback.
        if let Ok(v) = number(&original, "voltageSetpoint")
            && (0.0..=30.).contains(&v)
        {
            cfg.voltage_setpoint = v;
        } else if fields.contains_key("voltageSetpoint") {
            report.defaults.push("仿真电压");
        }
        if let Ok(i) = number(&original, "currentSetpoint")
            && (0.0..=10.).contains(&i)
        {
            cfg.current_setpoint = i;
        } else if fields.contains_key("currentSetpoint") {
            report.defaults.push("仿真电流");
        }
        for (key, label, target) in [
            ("meterIndex", "仪表刷新", &mut cfg.meter_index),
            ("waveIndex", "波形采样率", &mut cfg.wave_index),
        ] {
            if let Some(value) = fields.get(key) {
                match index(value, 2) {
                    Ok(n) => *target = n,
                    Err(_) => report.defaults.push(label),
                }
            }
        }
        if let Some(slots) = original["presets"].as_array() {
            for (i, (p, slot)) in cfg.presets.iter_mut().zip(slots).enumerate() {
                if !slot.is_null() && p.import(slot) {
                    report.presets.push(i + 1);
                }
            }
        } else if fields.contains_key("presets") {
            report.defaults.push("快捷预设");
        }
        if let Some(value) = fields.get("captureRules") {
            match Self::legacy_rules(value.clone()) {
                Ok(rules) => cfg.rules = rules,
                Err(_) => report.defaults.push("触发规则"),
            }
        }
        cfg.validate()?;
        Ok((cfg, report))
    }
    // CaptureCondition's optional constructor defaults apply only to legacy
    // settings. Never relax the HTTP contract or repair an invalid threshold.
    fn legacy_rules(mut value: Value) -> Result<trigger::Rules> {
        let conditions = value
            .get_mut("conditions")
            .and_then(Value::as_array_mut)
            .ok_or(INVALID)?;
        ensure((1..=8).contains(&conditions.len()))?;
        for condition in conditions {
            let fields = condition.as_object_mut().ok_or(INVALID)?;
            fields.entry("upperThreshold").or_insert(json!(0));
            fields.entry("durationMilliseconds").or_insert(json!(0));
            fields.entry("enabled").or_insert(json!(true));
        }
        let rules: trigger::Rules = parse(&value)?;
        rules.validate()?;
        Ok(rules)
    }
    pub fn load(root: &Path, legacy: Option<&Path>) -> Result<(Self, ImportReport)> {
        let origin = Origin::read(root, legacy)?;
        let (mut cfg, report) = match &origin {
            Origin::Missing => Default::default(),
            Origin::Managed(bytes) => Self::legacy(bytes)?,
            Origin::Local(bytes) => {
                let value = http::unique_json(bytes)?;
                ensure(value.is_object())?;
                let v: Self = serde_json::from_value(value).map_err(|_| IO)?;
                v.validate()?;
                (v, ImportReport::default())
            }
        };
        cfg.mark_saved(origin, legacy, !report.repaired());
        Ok((cfg, report))
    }
    fn mark_saved(&mut self, origin: Origin, legacy: Option<&Path>, automatic: bool) {
        self.checkpoint = Some(Arc::new(Checkpoint {
            legacy: legacy.map(Path::to_path_buf),
            origin,
            manual: automatic.then_some((self.voltage_setpoint, self.current_setpoint)),
        }));
    }
    // Lock a stable file, not the settings file replaced by rename. Do not
    // wait on another writer from the device thread or during shutdown.
    fn write_lock(root: &Path) -> Result<File> {
        data::safe_dir(root)?;
        std::fs::create_dir_all(root)?;
        let path = root.join("settings.rust.lock");
        let lock = match File::create_new(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => data::ordinary(&path, 0)?,
            Err(e) => return Err(e.into()),
        };
        lock.try_lock().map_err(|_| BUSY)?;
        Ok(lock)
    }
    pub fn save(&mut self, root: &Path) -> Result<()> {
        self.save_with(root, || Ok(()))
    }
    pub fn save_on_exit(&mut self, root: &Path) -> Result<bool> {
        let Some(pair) = self.checkpoint.as_ref().and_then(|saved| saved.manual) else {
            return Ok(false);
        };
        if pair == (self.voltage_setpoint, self.current_setpoint) {
            return Ok(false);
        }
        match self.save(root) {
            Ok(()) => Ok(true),
            Err(CHANGED) => Ok(false),
            Err(e) => Err(e),
        }
    }
    // Guard all settings writes (including programs and trigger rules), not
    // just exit. Do not reconfigure an active producer on a known conflict.
    pub fn save_with(&mut self, root: &Path, apply: impl FnOnce() -> Result<()>) -> Result<()> {
        self.validate()?;
        let saved = self.checkpoint.as_ref().ok_or(UNREADABLE)?;
        let _lock = Self::write_lock(root)?;
        if !saved.current(root)? {
            return Err(CHANGED);
        }
        let bytes = serde_json::to_vec(self).map_err(|_| IO)?;
        ensure(bytes.len() as u64 <= MAX_CONFIG)?;
        let tmp = root.join(format!("{}.tmp", id()));
        let mut f = File::create_new(&tmp)?;
        let commit = || -> Result<()> {
            f.write_all(&bytes)?;
            f.sync_all()?;
            drop(f);
            apply()?;
            // Legacy clients and external editors do not hold our lock.
            if !saved.current(root)? {
                return Err(CHANGED);
            }
            std::fs::rename(&tmp, root.join(SETTINGS))?;
            Ok(())
        };
        if let Err(error) = commit() {
            // Only our create_new scratch file, never a failed input or a previous save.
            let _ = std::fs::remove_file(tmp);
            return Err(error);
        }
        self.mark_saved(Origin::Local(bytes), None, true);
        Ok(())
    }
}
pub struct Sim {
    pub profile: usize,
    pub ohms: f64,
    pub limits: [f64; 3],
    pub on: bool,
    pub fault: Option<&'static str>,
    pub v: f64,
    pub i: f64,
    pub last: Sample,
    start: Instant,
    tick: Instant,
    previous: Instant,
    measured: [f64; 2],
    noise: u64,
}
impl Sim {
    pub fn new(c: &Config) -> Self {
        let now = Instant::now();
        Self {
            profile: 0,
            ohms: 10.,
            limits: [31., 10.5, 205.],
            on: false,
            fault: None,
            v: c.voltage_setpoint,
            i: c.current_setpoint,
            last: Sample::blank(),
            start: now,
            tick: now,
            previous: now,
            measured: [0.; 2],
            noise: 0x5eed,
        }
    }
    pub fn output(&mut self, on: bool) {
        self.on = on;
        if !on {
            self.measured = [0.; 2];
        }
    }
    // Deterministic simulated ripple only. Independent of the application RNG.
    fn uniform(&mut self) -> f64 {
        let mut x = self.noise;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.noise = x;
        ((x >> 11) + 1) as f64 / ((1u64 << 53) as f64)
    }
    fn ripple(&mut self) -> [f64; 2] {
        let radius = (-2. * self.uniform().ln()).sqrt();
        let (sin, cos) = (std::f64::consts::TAU * self.uniform()).sin_cos();
        [radius * cos * 0.0008, radius * sin * 0.0015]
    }
    pub fn next(&mut self) -> Option<Sample> {
        self.advance(Instant::now())
    }
    fn advance(&mut self, now: Instant) -> Option<Sample> {
        // SimulatedSession runs at 50 Hz regardless of the SDK refresh setting.
        const PERIOD: Duration = Duration::from_millis(20);
        if now.duration_since(self.tick) < PERIOD {
            return None;
        }
        self.tick += PERIOD;
        if now.duration_since(self.tick) >= PERIOD {
            self.tick = now; // skip missed periods; don't synthesize a burst after a pause
        }
        let dt = now.duration_since(self.previous).as_secs_f64();
        self.previous = now;
        let t = now.duration_since(self.start).as_secs_f64();
        let r = match self.profile {
            1 if t % 0.5 < 0.25 => 10.,
            1 => 4.,
            2 => 2. + 2. * ((t / 2.).floor() % 10.),
            _ => self.ohms,
        };
        let mut i = if self.on {
            (self.v / r).min(self.i)
        } else {
            0.
        };
        let mut v = r * i;
        if v * i > 200. {
            let scale = 200. / (v * i);
            v *= scale;
            i *= scale;
        }
        let mut s = self.last;
        let a = 1. - (-dt / 0.015).exp();
        self.measured[0] += (v - self.measured[0]) * a;
        self.measured[1] += (i - self.measured[1]) * a;
        let [rv, ri] = self.ripple();
        s.voltage = (self.measured[0] * (1. + rv)).max(0.);
        s.current = (self.measured[1] * (1. + ri)).max(0.);
        s.power = s.voltage * s.current;
        s.temperature += (26. + s.power * 0.22 - s.temperature) * (1. - (-dt / 4.).exp());
        if self.on {
            s.energy_wh += s.power * dt / 3600.;
            s.capacity_ah += s.current * dt / 3600.;
            for (x, limit, fault) in [
                (s.voltage, self.limits[0], "OVP 过压"),
                (s.current, self.limits[1], "OCP 过流"),
                (s.power, self.limits[2], "OPP 过功率"),
                (s.temperature, 75., "OTP 过温"),
            ] {
                if x > limit {
                    self.fault = Some(fault);
                    self.output(false);
                    s.voltage = 0.;
                    s.current = 0.;
                    s.power = 0.;
                    break;
                }
            }
        }
        s.timestamp = Utc::now();
        s.output_on = self.on;
        s.work_seconds = t as u32;
        s.protection = match self.fault {
            Some("OVP 过压") => 1,
            Some("OCP 过流") => 2,
            Some("OPP 过功率") => 3,
            Some("OTP 过温") => 4,
            _ => 0,
        };
        s.mode = if self.fault.is_some() {
            "Fault"
        } else if !self.on {
            "Off"
        } else if s.current >= self.i - 0.001 {
            "Cc"
        } else {
            "Cv"
        };
        self.last = s;
        Some(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn managed_settings_are_imported_once_without_changing_the_source() {
        let base = std::env::temp_dir().join(format!("pss-settings-{}", id()));
        let legacy = base.join("managed");
        let local = base.join("rust");
        std::fs::create_dir_all(&legacy).unwrap();
        let slots: Vec<Value> = (0..10).map(|i| json!({
            "Name":format!("通道 {i}"), "Voltage": i as f64 + 0.5, "Current": 0.15, "Enabled": i % 2 == 0
        })).collect();
        let old = json!({"VoltageSetpoint": 12.345, "CurrentSetpoint":2.5,
            "Presets":slots, "WaveIndex":0, "MeterIndex":2, "CaptureRules":{
                "MatchMode":"Any", "PreTriggerSeconds":1.2,"PostTriggerSeconds":0.5,
                "AutoSave":false,"SingleShot":true,"Conditions":[{
                    "Signal":"Voltage", "Comparison":"InsideRange","Threshold":4.,"UpperThreshold":6.,
                    "DurationMilliseconds":0,"Enabled":true
                }]
            }
        });
        let bytes = format!("\u{feff}{old}").into_bytes();
        let path = legacy.join("settings.json");
        std::fs::write(&path, &bytes).unwrap();
        let (mut config, repaired) = Config::load(&local, Some(&legacy)).unwrap();
        assert!(repaired.managed && !repaired.repaired());
        assert_eq!(
            (config.voltage_setpoint, config.current_setpoint),
            (12.345, 2.5)
        );
        assert_eq!((config.wave_index, config.meter_index), (0, 2));
        for (i, p) in config.presets.iter().enumerate() {
            assert_eq!(p.name, format!("通道 {i}"));
            assert_eq!(p.voltage, i as f64 + 0.5);
            assert_eq!(p.enabled, i % 2 == 0);
        }
        assert_eq!(json!(config.rules)["conditions"][0]["signal"], "Voltage");
        assert_eq!(json!(config.rules)["matchMode"], "Any");
        config.save(&local).unwrap();
        config.presets[9].name = "新设置".into();
        config.save(&local).unwrap();
        assert_eq!(
            json!(Config::load(&local, Some(&legacy)).unwrap().0),
            json!(config)
        );
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    }
    #[test]
    fn exit_saves_manual_pair_without_promoting_session_refresh() {
        let root = std::env::temp_dir().join(id());
        let mut cfg = Config::load(&root, None).unwrap().0;
        cfg.set_refresh(2, 0);
        cfg.save(&root).unwrap();
        let mut applied = cfg.clone();
        applied.set_refresh(0, 2);
        cfg.keep_session_refresh(&applied);
        cfg.voltage_setpoint = 8.;
        assert!(cfg.save_on_exit(&root).unwrap());
        assert_eq!((cfg.ms(), cfg.rate()), (200, 100));
        let saved = Config::load(&root, None).unwrap().0;
        assert_eq!(saved.voltage_setpoint, 8.);
        assert_eq!(saved.refresh_indices(), (2, 0));
    }
    #[test]
    fn exit_saves_only_changed_manual_preferences_without_clobbering_other_writers() {
        let root = std::env::temp_dir().join(format!("pss-checkpoint-{}", id()));
        let load = || Config::load(&root, None).unwrap().0;
        let mut first = load();
        let mut second = load();
        assert!(!first.save_on_exit(&root).unwrap());
        assert!(!root.exists());
        first.voltage_setpoint = 7.125;
        first.current_setpoint = 0.25;
        assert!(first.save_on_exit(&root).unwrap());
        assert!(!first.save_on_exit(&root).unwrap());
        second.voltage_setpoint = 9.;
        assert!(!second.save_on_exit(&root).unwrap());
        let mut stale = load();
        assert_eq!(stale.voltage_setpoint, 7.125);
        assert_eq!(stale.current_setpoint, 0.25);
        first.wave_index = 2;
        first.save(&root).unwrap();
        stale.voltage_setpoint = 8.;
        assert!(!stale.save_on_exit(&root).unwrap());
        assert_eq!(load().wave_index, 2);
        first.current_setpoint = 0.5;
        let lock = Config::write_lock(&root).unwrap();
        assert_eq!(first.save_on_exit(&root), Err(BUSY));
        assert_eq!(load().current_setpoint, 0.25);
        drop(lock);
        assert!(first.save_on_exit(&root).unwrap());
        assert_eq!(load().current_setpoint, 0.5);
        let raw = std::fs::read_to_string(root.join(SETTINGS)).unwrap();
        assert!(!raw.contains("checkpoint") && !raw.contains("outputOn"));
    }
    #[test]
    fn managed_edits_and_ambiguous_or_repaired_inputs_block_implicit_save() {
        let base = std::env::temp_dir().join(format!("pss-legacy-{}", id()));
        std::fs::create_dir_all(&base).unwrap();
        let root = base.join("rust");
        let path = base.join("settings.json");
        let legacy = Some(base.as_path());
        let load = || Config::load(&root, legacy);
        std::fs::write(&path, r#"{"VoltageSetpoint":5}"#).unwrap();
        let mut cfg = load().unwrap().0;
        cfg.current_setpoint = 2.;
        std::fs::write(&path, r#"{"VoltageSetpoint":12}"#).unwrap();
        assert!(!cfg.save_on_exit(&root).unwrap());
        for text in [
            r#"{"Presets":[{"Voltage":1,"Voltage":2}]}"#,
            r#"{"Presets":[{"Voltage":1,"voltage":2}]}"#,
        ] {
            std::fs::write(&path, text).unwrap();
            assert!(load().is_err());
        }
        std::fs::write(&path, r#"{"Presets":[{"Voltage":31,"Enabled":true}]}"#).unwrap();
        let mut repaired = load().unwrap().0;
        repaired.voltage_setpoint = 8.;
        assert!(!repaired.save_on_exit(&root).unwrap());
        assert!(!root.join(SETTINGS).exists());
    }
    #[test]
    fn json_import_preserves_roundtrip_thresholds_and_simulation_setpoints() {
        let base = std::env::temp_dir().join(format!("pss-precision-{}", id()));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(
            base.join("settings.json"),
            r#"{
          "VoltageSetpoint": 0.0010000000000000007, "CurrentSetpoint":9.999999999999993E-07,
          "CaptureRules":{"MatchMode":"All","PreTriggerSeconds":0,"PostTriggerSeconds":0,
            "AutoSave":false,"SingleShot":true,"Conditions":[{"Signal":"Voltage",
            "Comparison":"GreaterThan","Threshold":9.999999999999997E-07,"UpperThreshold":0,
            "DurationMilliseconds":0,"Enabled":true}]}
        }"#,
        )
        .unwrap();
        let (mut cfg, _) = Config::load(&base, Some(&base)).unwrap();
        cfg.save(&base).unwrap();
        for c in [cfg, Config::load(&base, None).unwrap().0] {
            assert_eq!(c.voltage_setpoint, 0.0010000000000000007);
            assert_eq!(c.current_setpoint, 9.999999999999993E-07);
            assert_eq!(
                json!(c.rules)["conditions"][0]["threshold"].as_f64(),
                Some(9.999999999999997E-07)
            );
        }
    }
    #[test]
    fn managed_preset_repair_keeps_valid_fields_and_disables_fallback_targets() {
        let base = std::env::temp_dir().join(format!("pss-repair-{}", id()));
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("settings.json");
        let old = json!({"Presets":[
            {"Name":"  ","Voltage":12.,"Current":2.,"Enabled":true},
            {"Name":"A","Voltage":31.,"Current":3.,"Enabled":true},
            null,
            {"Name":"B","Voltage":9.,"Current":-1.,"Enabled":true},
            {"Name":"C","Voltage":1.,"Current":0.5,"Enabled":false,"OldField":42},
            {"Name":"D","Voltage":3.,"Enabled":true},
            {"Name":"长".repeat(65),"Voltage":30.,"Current":10.,"Enabled":true}
        ]});
        let bytes = serde_json::to_vec(&old).unwrap();
        std::fs::write(&path, &bytes).unwrap();
        let (c, repaired) = Config::load(&base, Some(&base)).unwrap();
        assert_eq!(repaired.presets, [1, 2, 4, 6, 7]);
        let slot = |n: usize| {
            let p = &c.presets[n - 1];
            (p.name.as_str(), p.voltage, p.current, p.enabled)
        };
        assert_eq!(slot(1), ("预设 1", 12., 2., true));
        assert_eq!(slot(2), ("A", 5., 3., false));
        assert_eq!(slot(3), ("预设 3", 5., 1., false));
        assert_eq!(slot(4), ("B", 9., 1., false));
        assert_eq!(slot(5), ("C", 1., 0.5, false));
        assert_eq!(slot(6), ("D", 3., 1., false));
        assert_eq!(slot(7), ("预设 7", 30., 10., true));
        assert_eq!(slot(10), ("预设 10", 5., 1., false));
        assert_eq!(std::fs::read(path).unwrap(), bytes);
        assert!(!base.join("settings.rust.json").exists());
    }
    #[test]
    fn managed_condition_defaults_apply_only_to_imported_json() {
        let old = json!({"CaptureRules":{
            "MatchMode":"Any", "PreTriggerSeconds":30.,"PostTriggerSeconds":15.,
            "SingleShot":true,"AutoSave":false,"Conditions":[
                {"Signal":"Voltage","Comparison":"GreaterThan","Threshold":1.5},
                {"Signal":"Current","Comparison":"Equal","Threshold":0.,"Enabled":false}]
        }});
        let (cfg, report) = Config::legacy(old.to_string().as_bytes()).unwrap();
        assert!(report.managed && !report.repaired());
        let mut rules = json!(cfg.rules);
        assert_eq!(
            rules["conditions"][0],
            json!({"signal":"Voltage", "comparison":"GreaterThan",
            "threshold":1.5, "upperThreshold":0., "durationMilliseconds":0, "enabled":true})
        );
        assert_eq!(rules["conditions"][1]["enabled"], false);
        rules["conditions"][0]
            .as_object_mut()
            .unwrap()
            .remove("enabled");
        assert!(parse::<trigger::Rules>(&rules).is_err());
        for bad in [
            Value::Null,
            json!(true),
            json!(0),
            json!("bad"),
            json!([]),
            json!({}),
            json!({"Conditions":[[]]}),
            json!({"Conditions":[{}]}),
        ] {
            let bytes =
                json!({"CaptureRules":bad,"MeterIndex":2,"WaveIndex":2,"VoltageSetpoint":12.5})
                    .to_string();
            let (cfg, report) = Config::legacy(bytes.as_bytes()).unwrap();
            assert_eq!(report.defaults, ["触发规则"]);
            assert_eq!(
                (cfg.meter_index, cfg.wave_index, cfg.voltage_setpoint),
                (2, 2, 12.5)
            );
            assert_eq!(json!(cfg.rules), json!(trigger::Rules::default()));
        }
    }
    #[test]
    fn repaired_import_stays_read_only_on_exit_and_explicit_save_checks_origin() {
        let base = std::env::temp_dir().join(id());
        let root = base.join("rust");
        std::fs::create_dir_all(&base).unwrap();
        let old = base.join("settings.json");
        let bytes = json!({"VoltageSetpoint":30.001, "CurrentSetpoint":-1., "MeterIndex":"2",
            "WaveIndex":3,"Presets":{},"CaptureRules":false})
        .to_string();
        std::fs::write(&old, &bytes).unwrap();
        let (mut cfg, report) = Config::load(&root, Some(&base)).unwrap();
        assert_eq!(
            report.defaults,
            [
                "仿真电压",
                "仿真电流",
                "仪表刷新",
                "波形采样率",
                "快捷预设",
                "触发规则"
            ]
        );
        assert_eq!(json!(cfg), json!(Config::default()));
        cfg.voltage_setpoint = 7.;
        assert!(!cfg.save_on_exit(&root).unwrap());
        assert!(!root.exists());
        std::fs::write(&old, b"{}").unwrap();
        assert_eq!(cfg.save(&root), Err(CHANGED));
        assert!(!root.join(SETTINGS).exists());
        std::fs::write(&old, &bytes).unwrap();
        cfg.save(&root).unwrap();
        assert_eq!(std::fs::read_to_string(&old).unwrap(), bytes);
        std::fs::write(&old, b"{broken").unwrap();
        cfg.current_setpoint = 0.25;
        assert!(cfg.save_on_exit(&root).unwrap());
        let (reloaded, report) = Config::load(&root, Some(&base)).unwrap();
        assert!(!report.managed);
        assert_eq!(json!(reloaded), json!(cfg));
    }
    #[test]
    fn settings_guard_checks_for_changes_before_and_after_slow_operations() {
        let root = std::env::temp_dir().join(id());
        let path = root.join(SETTINGS);
        let mut a = Config::load(&root, None).unwrap().0;
        let mut b = a.clone();
        a.save(&root).unwrap();
        let original = std::fs::read(&path).unwrap();
        assert_eq!(
            b.save_with(&root, || panic!("stale writer entered device code")),
            Err(CHANGED)
        );
        let lock = Config::write_lock(&root).unwrap();
        assert_eq!(a.save_with(&root, || panic!("contended lock")), Err(BUSY));
        drop(lock);
        assert_eq!(a.save_with(&root, || Err(UNKNOWN)), Err(UNKNOWN));
        assert_eq!(std::fs::read(&path).unwrap(), original);
        let mut other = a.clone();
        let external = b"external edit";
        assert_eq!(
            a.save_with(&root, || {
                assert_eq!(other.save(&root), Err(BUSY));
                std::fs::write(&path, external)?;
                Ok(())
            }),
            Err(CHANGED)
        );
        assert_eq!(std::fs::read(&path).unwrap(), external);
        assert_eq!(other.save(&root), Err(CHANGED));
        assert_eq!(Config::default().save(&root), Err(UNREADABLE));
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
    }
    #[test]
    fn simulator_keeps_50_hz_and_applies_managed_scaling_and_ripple() {
        let mut s = Sim::new(&Config::default());
        let start = s.start;
        s.v = 30.;
        s.i = 10.;
        s.ohms = 3.;
        s.output(true);
        assert!(s.advance(start + Duration::from_millis(19)).is_none());
        let first = s.advance(start + Duration::from_millis(20)).unwrap();
        assert!(first.output_on && first.power > 0.);
        let stable = s.advance(start + Duration::from_millis(500)).unwrap();
        assert!((stable.voltage - 20.).abs() < 0.15);
        assert!((stable.current - 20. / 3.).abs() < 0.15);
        assert_ne!(stable.voltage, s.measured[0]);
        assert!(s.advance(start + Duration::from_millis(501)).is_none());
        s.output(false);
        let off = s.advance(start + Duration::from_millis(520)).unwrap();
        assert_eq!(
            (off.voltage, off.current, off.power, off.mode),
            (0., 0., 0., "Off")
        );
        assert_eq!(off.energy_wh, stable.energy_wh);
    }
    #[test]
    fn simulator_dynamic_loads_follow_session_time_without_overwriting_steady_ohms() {
        let mut s = Sim::new(&Config::default());
        s.v = 5.;
        s.i = 3.;
        s.ohms = 4.25;
        s.output(true);
        for (ms, profile, ohms) in [
            (230, 1, 10.),
            (250, 1, 4.),
            (500, 1, 10.),
            (1980, 2, 2.),
            (2000, 2, 4.),
            (18000, 2, 20.),
            (20000, 2, 2.),
            (20200, 0, 4.25),
        ] {
            s.profile = profile;
            let now = s.start + Duration::from_millis(ms);
            let dt = now.duration_since(s.previous).as_secs_f64();
            let before = s.measured[1];
            let sample = s.advance(now).unwrap();
            // Recover the target before first-order settling and display ripple.
            let target = before + (s.measured[1] - before) / (1. - (-dt / 0.015).exp());
            assert!((target - 5. / ohms).abs() < 1e-10, "at {ms} ms");
            assert_eq!((s.ohms, s.v, s.i, sample.output_on), (4.25, 5., 3., true));
        }
    }
    #[test]
    fn simulator_protection_latches_and_reports_zero_in_same_sample() {
        for protection in 1..=4 {
            let mut s = Sim::new(&Config::default());
            if protection == 4 {
                s.last.temperature = 90.;
            } else {
                s.limits[protection - 1] = 0.01;
            }
            s.output(true);
            let fault = s.advance(s.start + Duration::from_millis(20)).unwrap();
            assert_eq!(
                (fault.protection, fault.output_on, fault.mode),
                (protection as u32, false, "Fault")
            );
            assert_eq!((fault.voltage, fault.current, fault.power), (0., 0., 0.));
            assert_eq!(s.measured, [0., 0.]);
        }
    }
}
