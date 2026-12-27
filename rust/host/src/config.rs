use super::*;
use std::{fs::File, io::Write, path::Path};
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preset {
    pub name: String,
    pub voltage: f64,
    pub current: f64,
    pub enabled: bool,
}
impl Preset {
    pub fn validate(&self) -> Result<()> {
        ensure(
            !self.name.trim().is_empty()
                && self.name.encode_utf16().count() <= 64
                && (0.0..=30.).contains(&self.voltage)
                && (0.0..=10.).contains(&self.current),
        )
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub voltage_setpoint: f64,
    pub current_setpoint: f64,
    pub meter_index: usize,
    pub wave_index: usize,
    pub presets: Vec<Preset>,
    pub rules: trigger::Rules,
    pub programs: Value,
}
impl Default for Config {
    fn default() -> Self {
        Self {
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
    pub fn rate(&self) -> u32 {
        [10, 50, 100][self.wave_index]
    }
    pub fn ms(&self) -> u32 {
        [200, 200, 100][self.meter_index]
    }
    pub fn settings(&self) -> Value {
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
        json!({"voltageSetpoint":self.voltage_setpoint,"currentSetpoint":self.current_setpoint,"meterIndex":self.meter_index,"waveIndex":self.wave_index,"presets":presets})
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
    fn legacy(dir: &Path) -> Result<Self> {
        fn camel(value: Value) -> Value {
            match value {
                Value::Object(obj) => Value::Object(
                    obj.into_iter()
                        .map(|(k, v)| {
                            let mut key = k;
                            if let Some(head) = key.get_mut(..1) {
                                head.make_ascii_lowercase();
                            }
                            (key, camel(v))
                        })
                        .collect(),
                ),
                Value::Array(items) => Value::Array(items.into_iter().map(camel).collect()),
                other => other,
            }
        }
        let path = dir.join("settings.json");
        if !path.try_exists()? {
            return Ok(Self::default());
        }
        let bytes = data::read_bounded(&path, 1_048_576)?;
        let original = camel(
            serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
                .map_err(|_| IO)?,
        );
        ensure(original.is_object())?;
        let mut cfg = Self::default();
        if let Ok(v) = number(&original, "voltageSetpoint")
            && (0.0..=30.).contains(&v)
        {
            cfg.voltage_setpoint = v;
        }
        if let Ok(i) = number(&original, "currentSetpoint")
            && (0.0..=10.).contains(&i)
        {
            cfg.current_setpoint = i;
        }
        cfg.meter_index = index(&original["meterIndex"], 2).unwrap_or(1);
        cfg.wave_index = index(&original["waveIndex"], 2).unwrap_or(1);
        for (i, p) in cfg.presets.iter_mut().enumerate() {
            if let Ok(slot) = parse::<Preset>(&original["presets"][i])
                && slot.validate().is_ok()
            {
                *p = slot;
            }
        }
        if let Ok(rules) = parse::<trigger::Rules>(&original["captureRules"])
            && rules.validate().is_ok()
        {
            cfg.rules = rules;
        }
        cfg.validate()?;
        Ok(cfg)
    }
    pub fn load(root: &Path, legacy: Option<&Path>) -> Result<Self> {
        let path = root.join("settings.rust.json");
        if !path.try_exists()? {
            return match legacy {
                Some(dir) => Self::legacy(dir),
                None => Ok(Self::default()),
            };
        }
        let v: Self =
            serde_json::from_slice(&data::read_bounded(&path, 1_048_576)?).map_err(|_| IO)?;
        v.validate()?;
        Ok(v)
    }
    pub fn save(&self, root: &Path) -> Result<()> {
        self.validate()?;
        data::safe_dir(root)?;
        std::fs::create_dir_all(root)?;
        let tmp = root.join(format!("{}.tmp", id()));
        let mut f = File::create_new(&tmp)?;
        let bytes = serde_json::to_vec(self).map_err(|_| IO)?;
        ensure(bytes.len() <= 1_048_576)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(tmp, root.join("settings.rust.json"))?;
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
        let mut config = Config::load(&local, Some(&legacy)).unwrap();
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
            json!(Config::load(&local, Some(&legacy)).unwrap()),
            json!(config)
        );
        assert_eq!(std::fs::read(path).unwrap(), bytes);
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
