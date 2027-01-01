//! Compile immutable programs. Repetition is represented by counters, not expanded copies.
use super::*;

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Step {
    name: String,
    voltage: Option<f64>,
    current: Option<f64>,
    output: Option<bool>,
    dwell_seconds: f64,
}
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Group {
    name: String,
    repeat_count: usize,
    steps: Vec<Step>,
}
// The v1 wire format requires this flag. Like AutomationEngine.cs we restore the
// verified startup snapshot on completion, irrespective of the legacy flag.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sequence {
    r#loop: bool,
    loop_count: usize,
    groups: Vec<Group>,
    #[serde(rename = "outputOffAtEnd")]
    _off: bool,
}
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sweep {
    target: String,
    start: f64,
    stop: f64,
    step: f64,
    dwell_seconds: f64,
    #[serde(rename = "outputOffAtEnd")]
    _off: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Timer {
    total_seconds: f64,
    #[serde(rename = "outputOffAtEnd")]
    _off: bool,
}
// File import only, never a fallback for the strict API decoder. Parse bytes
// directly so duplicate properties cannot silently replace an edit.
pub fn import_sequence(bytes: &[u8]) -> Result<Value> {
    // Untagged struct variants require maps, unlike ordinary derived structs
    // which also accept a positional array (including for output edits).
    #[derive(Deserialize)]
    #[serde(untagged, rename_all_fields = "PascalCase", deny_unknown_fields)]
    enum FileStep {
        Step {
            name: Option<String>,
            voltage: Option<f64>,
            current: Option<f64>,
            output: Option<bool>,
            dwell_seconds: f64,
        },
    }
    #[derive(Deserialize)]
    #[serde(untagged, rename_all_fields = "PascalCase", deny_unknown_fields)]
    enum FileGroup {
        Group {
            name: Option<String>,
            repeat_count: usize,
            steps: Vec<FileStep>,
        },
    }
    #[derive(Deserialize)]
    #[serde(untagged, deny_unknown_fields, rename_all_fields = "PascalCase")]
    enum File {
        Grouped {
            version: u32,
            r#loop: bool,
            loop_count: usize,
            output_off_at_end: bool,
            groups: Vec<FileGroup>,
        },
        Flat {
            r#loop: bool,
            loop_count: usize,
            output_off_at_end: bool,
            steps: Vec<FileStep>,
        },
    }
    let file = serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes))
        .map_err(|_| INVALID)?;
    let (enabled, count, off, groups) = match file {
        File::Grouped {
            version,
            r#loop,
            loop_count,
            output_off_at_end,
            groups,
        } => {
            ensure(version == 2)?;
            (r#loop, loop_count, output_off_at_end, groups)
        }
        File::Flat {
            r#loop,
            loop_count,
            output_off_at_end,
            steps,
        } => (
            r#loop,
            loop_count,
            output_off_at_end,
            vec![FileGroup::Group {
                name: None,
                repeat_count: 1,
                steps,
            }],
        ),
    };
    let step = |FileStep::Step {
                    name,
                    voltage,
                    current,
                    output,
                    dwell_seconds,
                }| {
        json!({
            "name": name.as_deref().unwrap_or("步骤"), "voltage": voltage,
            "current": current, "output": output, "dwellSeconds": dwell_seconds
        })
    };
    let groups: Vec<_> = groups.into_iter().map(|FileGroup::Group { name, repeat_count, steps }| {
        let steps: Vec<_> = steps.into_iter().map(step).collect();
        json!({"name":name.as_deref().unwrap_or("分组"), "repeatCount":repeat_count, "steps":steps})
    }).collect();
    let draft = json!({"loop":enabled,"loopCount":count,"outputOffAtEnd":off,"groups":groups});
    Plan::compile("sequence", &draft)?;
    Ok(draft)
}

pub fn defaults() -> Value {
    json!({
        "sequence": {"loop":false,"loopCount":1,"outputOffAtEnd":false,"groups":[
            {"name":"分组","repeatCount":1,"steps":[]}
        ]},
        "sweep":{"target":"Voltage","start":0.0,"stop":5.0,"step":0.5,"dwellSeconds":1.0,"outputOffAtEnd":true},
        "timer":{"totalSeconds":60.0,"outputOffAtEnd":true}
    })
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Output {
    pub voltage: f64,
    pub current: f64,
    pub on: bool,
}
impl Output {
    pub fn units(self, max: u32) -> Result<(bool, u32, u32)> {
        let mv = millunits(self.voltage, max.min(30000))?;
        let ma = millunits(self.current, 10000)?;
        ensure(!self.on || mv * ma <= 200_000_000)?;
        Ok((self.on, mv, ma))
    }
    fn apply(self, s: &Step) -> Self {
        Self {
            voltage: s.voltage.unwrap_or(self.voltage),
            current: s.current.unwrap_or(self.current),
            on: s.output.unwrap_or(self.on),
        }
    }
}
impl Sweep {
    fn at(&self, old: Output, value: f64) -> Output {
        if self.target == "Voltage" {
            Output {
                voltage: value,
                ..old
            }
        } else {
            Output {
                current: value,
                ..old
            }
        }
    }
}
#[derive(Debug)]
enum Program {
    Sequence(Vec<Group>, usize),
    Sweep(Sweep),
    Timer(f64),
}
#[derive(Debug)]
pub struct Plan {
    program: Program,
    count: usize,
}
fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.encode_utf16().count() <= 64
}
impl Plan {
    pub fn compile(key: &str, v: &Value) -> Result<Self> {
        // Serde also accepts positional arrays for structs; the API does not.
        ensure(v.is_object())?;
        let (program, count) = match key {
            "sequence" => {
                let mut p: Sequence = parse(v)?;
                ensure((1..=10000).contains(&p.loop_count) && p.groups.len() <= 1000)?;
                let loops = if p.r#loop { p.loop_count } else { 1 };
                let (mut authored, mut total) = (0, 0);
                for (idx, g) in p.groups.iter().enumerate() {
                    ensure(v["groups"][idx].is_object())?;
                    ensure((1..=10000).contains(&g.repeat_count) && valid_name(&g.name))?;
                    authored += g.steps.len();
                    ensure(authored <= 10000)?;
                    total += g.steps.len() * g.repeat_count * loops;
                    ensure(total <= 1_000_000)?;
                    for (i, s) in g.steps.iter().enumerate() {
                        let raw = &v["groups"][idx]["steps"][i];
                        ensure(
                            valid_name(&s.name)
                                && ["output", "voltage", "current"]
                                    .iter()
                                    .all(|k| raw.get(k).is_some())
                                && s.voltage.is_none_or(|x| (0.0..=30.).contains(&x))
                                && s.current.is_none_or(|x| (0.0..=10.).contains(&x))
                                && (0.0..=86400.).contains(&s.dwell_seconds),
                        )?;
                    }
                }
                p.groups.retain(|g| !g.steps.is_empty());
                (Program::Sequence(p.groups, loops), total)
            }
            "sweep" => {
                let p: Sweep = parse(v)?;
                let max = match p.target.as_str() {
                    "Voltage" => 30.,
                    "Current" => 10.,
                    _ => return Err(INVALID),
                };
                ensure(
                    (0.0..=max).contains(&p.start)
                        && (0.0..=max).contains(&p.stop)
                        && (0.0..=86400.).contains(&p.dwell_seconds),
                )?;
                let delta = p.stop - p.start;
                let intervals = if delta.abs() < 1e-12 {
                    0.
                } else {
                    ensure(p.step != 0. && delta.signum() == p.step.signum())?;
                    (delta / p.step + 1e-10).floor()
                };
                ensure(intervals <= 19999.)?;
                (Program::Sweep(p), intervals as usize + 1)
            }
            "timer" => {
                let p: Timer = parse(v)?;
                ensure(p.total_seconds > 0. && p.total_seconds <= 604800.)?;
                (Program::Timer(p.total_seconds), 1)
            }
            _ => return Err(INVALID),
        };
        Ok(Self { program, count })
    }
    pub fn start(self, startup: Output, hardware_max: Option<u32>) -> Result<Run> {
        // Empty sequences are valid drafts, never valid executable plans.
        ensure(
            self.count > 0
                && (0.0..=30.).contains(&startup.voltage)
                && (0.0..=10.).contains(&startup.current),
        )?;
        if let Some(max) = hardware_max {
            // Transport tolerance for arithmetic noise must not round authored edits.
            let precise = |x: f64| (x * 1000.).round() / 1000. == x;
            startup.units(max)?;
            match &self.program {
                Program::Sequence(groups, loops) => {
                    // Each edit assigns a constant or holds. After a first traversal,
                    // a second traversal covers all inherited group/loop boundaries.
                    let mut next = startup;
                    for _ in 0..(*loops).min(2) {
                        for g in groups {
                            for _ in 0..g.repeat_count.min(2) {
                                for step in &g.steps {
                                    ensure(
                                        step.voltage.is_none_or(precise)
                                            && step.current.is_none_or(precise),
                                    )?;
                                    next = next.apply(step);
                                    next.units(max)?;
                                }
                            }
                        }
                    }
                }
                Program::Sweep(p) => {
                    ensure(precise(p.start) && precise(p.stop) && precise(p.step))?;
                    millunits(p.step.abs(), u32::MAX)?;
                    p.at(startup, p.start).units(max)?;
                    p.at(startup, p.stop).units(max)?;
                }
                Program::Timer(_) => (),
            }
        }
        Ok(Run {
            hardware: hardware_max.is_some(),
            plan: self,
            startup,
            expected: startup,
            index: 0,
            group: 0,
            repeat: 0,
            step: 0,
            deadline: Instant::now(),
            current: None,
            countdown: false,
        })
    }
}
#[derive(Debug)]
pub struct Run {
    hardware: bool,
    plan: Plan,
    pub startup: Output,
    pub expected: Output,
    index: usize,
    group: usize,
    repeat: usize,
    step: usize,
    deadline: Instant,
    current: Option<String>,
    countdown: bool,
}
pub struct Advance {
    pub target: Option<Output>,
    pub restore: bool,
    name: Option<String>,
    dwell: Duration,
}
impl Run {
    pub fn progress(&self) -> f64 {
        if self.index > 0
            && let Program::Timer(total) = self.plan.program
        {
            return (1.
                - self
                    .deadline
                    .saturating_duration_since(Instant::now())
                    .as_secs_f64()
                    / total)
                .clamp(0., 1.);
        }
        self.index.saturating_sub(1) as f64 / self.plan.count as f64
    }
    fn current(&self) -> Option<&str> {
        self.current.as_deref()
    }
    // Format only when a client asks. Polling must not change the deadline,
    // issue a write or start a new countdown after an overdue step.
    pub fn current_step(&self, now: Instant) -> Option<String> {
        let label = self.current()?;
        let remaining = self.deadline.saturating_duration_since(now).as_secs_f64();
        Some(if matches!(self.plan.program, Program::Timer(_)) {
            format!("剩余 {remaining:.1} 秒")
        } else if self.countdown {
            format!("{label} · 剩余 {remaining:.1} s")
        } else {
            label.to_owned()
        })
    }
    // Keep authored names out of the event history. A hold is not an SDK
    // confirmation; an already matching target does not need a write either.
    pub fn running_status(&self) -> &'static str {
        if matches!(self.plan.program, Program::Timer(_)) {
            "定时运行中"
        } else {
            "运行中"
        }
    }
    pub fn step_label(&self) -> String {
        match self.plan.program {
            Program::Sequence(..) => format!("序列 {}/{}", self.index + 1, self.plan.count),
            Program::Sweep(_) => format!("扫描 {}/{}", self.index + 1, self.plan.count),
            Program::Timer(seconds) => format!("定时 {seconds} s"),
        }
    }
    #[cfg(test)]
    pub fn point_event(&self, step: &Advance, started: Instant) -> String {
        self.point_event_with_verification(step, started, false)
    }
    pub fn point_event_with_verification(
        &self,
        step: &Advance,
        started: Instant,
        verified: bool,
    ) -> String {
        let label = self.step_label();
        let Some(target) = step.target else {
            return format!("{label} · 保持，无写入");
        };
        let output = if target.on { "开" } else { "关" };
        let timing = if !self.hardware {
            " · 仿真".to_owned()
        } else if target == self.expected {
            " · 已一致，无写入".to_owned()
        } else {
            format!(
                " · SDK 写出至确认 {:.1} ms",
                started.elapsed().as_secs_f64() * 1000.
            )
        };
        let verification = if verified { " · 只读复核" } else { "" };
        format!(
            "{label} · 已确认设定 {} V / {} A · 输出{output}{timing}{verification}",
            target.voltage, target.current
        )
    }
    pub fn due(&self) -> bool {
        Instant::now() >= self.deadline
    }
    // A BUSY interlock may discard this preview without consuming the step.
    pub fn advance(&self) -> Advance {
        if self.index == self.plan.count {
            return Advance {
                target: Some(self.startup),
                restore: true,
                name: None,
                dwell: Duration::ZERO,
            };
        }
        let (name, target, dwell) = match &self.plan.program {
            Program::Sequence(groups, loops) => {
                let group = &groups[self.group];
                let s = &group.steps[self.step];
                let target = (s.output.is_some() || s.voltage.is_some() || s.current.is_some())
                    .then(|| self.expected.apply(s));
                let name = format!(
                    "{}/{} · {} {}/{} · {}/{} · {}",
                    self.index / (self.plan.count / loops) + 1,
                    loops,
                    group.name,
                    self.repeat + 1,
                    group.repeat_count,
                    self.step + 1,
                    group.steps.len(),
                    s.name
                );
                (name, target, s.dwell_seconds)
            }
            Program::Sweep(p) => {
                let value = (p.start + self.index as f64 * p.step)
                    .clamp(p.start.min(p.stop), p.start.max(p.stop));
                let value = if self.hardware {
                    (value * 1000.).round() / 1000.
                } else {
                    value
                };
                let display = format!("{value:.3}");
                let unit = if p.target == "Voltage" { "V" } else { "A" };
                (
                    format!(
                        "扫描 {}/{} · {} {unit}",
                        self.index + 1,
                        self.plan.count,
                        display.trim_end_matches('0').trim_end_matches('.')
                    ),
                    Some(p.at(self.expected, value)),
                    p.dwell_seconds,
                )
            }
            Program::Timer(total) => ("定时".into(), None, *total),
        };
        Advance {
            target,
            restore: false,
            name: Some(name),
            dwell: Duration::from_secs_f64(dwell),
        }
    }
    pub fn confirmed(&mut self, step: Advance, dispatched: Instant) {
        // Restoration is not another authored step.
        if !step.restore {
            if let Program::Sequence(groups, _) = &self.plan.program {
                let group = &groups[self.group];
                self.step += 1;
                if self.step == group.steps.len() {
                    self.step = 0;
                    self.repeat += 1;
                    if self.repeat == group.repeat_count {
                        self.repeat = 0;
                        self.group = (self.group + 1) % groups.len();
                    }
                }
            }
            self.index += 1;
            self.current = step.name;
            self.countdown = step.dwell >= Duration::from_millis(200);
        }
        if let Some(next) = step.target {
            self.expected = next;
        }
        // Normal sequences include ACK/readback. Never catch up an already
        // expired dwell after a slow SDK call; sweeps always wait from now.
        let now = Instant::now();
        let anchor =
            if matches!(self.plan.program, Program::Sweep(_)) || dispatched + step.dwell <= now {
                now
            } else {
                dispatched
            };
        self.deadline = anchor + step.dwell;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    const OFF: Output = Output {
        voltage: 5.,
        current: 1.,
        on: false,
    };
    #[test]
    fn positional_arrays_are_not_program_objects() {
        assert!(Plan::compile("timer", &json!([60, true])).is_err());
        let mut draft = defaults()["sequence"].clone();
        draft["groups"] = json!([["g", 1, []]]);
        assert!(Plan::compile("sequence", &draft).is_err());
        let invalid =
            br#"{"Loop":false,"LoopCount":1,"OutputOffAtEnd":true,"Steps":[["set",5,1,true,0]]}"#;
        assert!(import_sequence(invalid).is_err());
        let duplicate=br#"{"Loop":false,"LoopCount":1,"OutputOffAtEnd":true,"Steps":[{"Output":false,"Output":true,"DwellSeconds":0}]}"#;
        assert!(import_sequence(duplicate).is_err());
    }
    #[test]
    fn managed_files_are_drafts_not_api_payloads() {
        let flat = json!({"Loop":true,"LoopCount":3,"OutputOffAtEnd":true,"Steps":[
            {"Name":"set","Voltage":5.5,"Current":null,"Output":true,"DwellSeconds":0.25},
            {"Name":null,"Current":0.3,"DwellSeconds":1}
        ]});
        assert!(Plan::compile("sequence", &flat).is_err());
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend(serde_json::to_vec(&flat).unwrap());
        let mut draft = import_sequence(&bytes).unwrap();
        assert_eq!(draft["groups"][0]["name"], "分组");
        assert_eq!(draft["groups"][0]["steps"][1]["name"], "步骤");
        let startup = Output { on: true, ..OFF };
        let mut run = Plan::compile("sequence", &draft)
            .unwrap()
            .start(startup, None)
            .unwrap();
        for i in 0..6 {
            let step = run.advance();
            assert!(!step.restore);
            assert_eq!(
                step.target,
                Some(Output {
                    voltage: 5.5,
                    current: if i == 0 { 1. } else { 0.3 },
                    on: true
                })
            );
            run.confirmed(step, Instant::now());
        }
        assert!(run.advance().restore);
        assert_eq!(run.advance().target, Some(startup));
        draft["groups"][0]["steps"][1]
            .as_object_mut()
            .unwrap()
            .remove("output");
        assert!(Plan::compile("sequence", &draft).is_err());
    }
    #[test]
    fn nullable_fields_are_optional_only_in_managed_files() {
        let steps = json!([
            {"DwellSeconds":1},
            {"Name":null,"Voltage":null,"Current":null,"Output":null,"DwellSeconds":1},
            {"Voltage":0,"Current":0,"Output":false,"DwellSeconds":2}
        ]);
        let flat = json!({"Loop":false,"LoopCount":1,"OutputOffAtEnd":true,"Steps":steps});
        let grouped = json!({"Version":2,"Loop":false,"LoopCount":1,"OutputOffAtEnd":true,
            "Groups":[{"Name":null,"RepeatCount":1,"Steps":steps}]});
        let mut unnamed = grouped.clone();
        unnamed["Groups"][0].as_object_mut().unwrap().remove("Name");
        let hold =
            json!({"name":"步骤","voltage":null,"current":null,"output":null,"dwellSeconds":1.});
        let expected = json!({"loop":false,"loopCount":1,"outputOffAtEnd":true,
            "groups":[{"name":"分组","repeatCount":1,"steps":[hold,hold,
                {"name":"步骤","voltage":0.,"current":0.,"output":false,"dwellSeconds":2.}]}]});
        for file in [flat, grouped, unnamed] {
            assert_eq!(
                import_sequence(&serde_json::to_vec(&file).unwrap()).unwrap(),
                expected
            );
        }
        for key in ["name", "voltage", "current", "output"] {
            let mut bad = expected.clone();
            bad["groups"][0]["steps"][0]
                .as_object_mut()
                .unwrap()
                .remove(key);
            assert!(Plan::compile("sequence", &bad).is_err());
        }
        for step in [
            r#"{"DwellSeconds":1,"Output":null,"Out\u0070ut":false}"#,
            r#"{"DwellSeconds":1,"Extra":null}"#,
            r#"{"DwellSeconds":1,"Name":false}"#,
            r#"{"Output":false}"#,
        ] {
            let file =
                format!(r#"{{"Loop":false,"LoopCount":1,"OutputOffAtEnd":true,"Steps":[{step}]}}"#);
            assert!(import_sequence(file.as_bytes()).is_err());
        }
    }
    #[test]
    fn grouped_file_rejects_mixed_versions_and_invalid_steps() {
        let file = json!({"Version":2,"Loop":false,"LoopCount":1,"OutputOffAtEnd":false,
            "Groups":[{"Name":"g","RepeatCount":2,"Steps":[{"DwellSeconds":1}]}]});
        let import = |v: &Value| import_sequence(&serde_json::to_vec(v).unwrap());
        let draft = import(&file).unwrap();
        assert_eq!(Plan::compile("sequence", &draft).unwrap().count, 2);
        for (path, value) in [
            ("/Version", json!(3)),
            ("/Groups/0/RepeatCount", json!(0)),
            ("/Groups/0/Steps/0", Value::Null),
            ("/Groups/0/Steps/0/DwellSeconds", json!(-1)),
        ] {
            let mut bad = file.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(import(&bad).is_err());
        }
        let mut mixed = file;
        mixed["Steps"] = json!([]);
        assert!(import(&mixed).is_err());
        mixed.as_object_mut().unwrap().remove("Version");
        assert!(import(&mixed).is_err());
    }
    #[test]
    fn simulation_validates_snapshot_without_hardware_quantization() {
        let p = defaults();
        assert!(
            Plan::compile("sequence", &p["sequence"])
                .unwrap()
                .start(OFF, None)
                .is_err()
        );
        for bad in [
            Output {
                voltage: f64::NAN,
                ..OFF
            },
            Output {
                current: 10.01,
                ..OFF
            },
            Output {
                voltage: -0.1,
                ..OFF
            },
        ] {
            assert!(
                Plan::compile("timer", &p["timer"])
                    .unwrap()
                    .start(bad, None)
                    .is_err()
            );
        }
        let mut sweep = p["sweep"].clone();
        sweep["start"] = json!(1.00000000001);
        let plan = || Plan::compile("sweep", &sweep).unwrap();
        assert!(plan().start(OFF, Some(30000)).is_err());
        let sim = plan()
            .start(
                Output {
                    current: 0.12345,
                    ..OFF
                },
                None,
            )
            .unwrap();
        assert_eq!(
            sim.advance().target,
            Some(Output {
                voltage: 1.00000000001,
                current: 0.12345,
                ..OFF
            })
        );
    }
    #[test]
    fn hardware_sweep_rounds_generated_points_not_authored_inputs() {
        let p = json!({"target":"Current","start":0.1,"stop":0.45,"step":0.1,"dwellSeconds":0,"outputOffAtEnd":true});
        let mut r = Plan::compile("sweep", &p)
            .unwrap()
            .start(OFF, Some(30000))
            .unwrap();
        for current in [0.1, 0.2, 0.3, 0.4] {
            let a = r.advance();
            assert_eq!(a.target, Some(Output { current, ..OFF }));
            r.confirmed(a, Instant::now());
        }
        assert_eq!(r.current(), Some("扫描 4/4 · 0.4 A"));
        assert!(r.advance().restore);
    }
    #[test]
    fn bounded_drafts() {
        let mut p = defaults();
        p["sequence"]["groups"][0]["steps"] =
            json!([{"name":"hold","voltage":null,"current":null,"output":null,"dwellSeconds":0}]);
        p["sequence"]["loop"] = json!(true);
        p["sequence"]["loopCount"] = json!(10000);
        p["sequence"]["groups"][0]["repeatCount"] = json!(10000);
        assert!(Plan::compile("sequence", &p["sequence"]).is_err());
        p["sequence"]["groups"] = json!([]);
        assert!(
            Plan::compile("sequence", &p["sequence"])
                .unwrap()
                .start(OFF, None)
                .is_err()
        );
        p["sweep"]["step"] = json!(-1.);
        assert!(Plan::compile("sweep", &p["sweep"]).is_err());
    }
    #[test]
    fn inherited_limits_before_any_hardware_write() {
        let mut p = defaults()["sequence"].clone();
        p["groups"][0]["steps"] = json!([
            {"name":"a","voltage":30,"current":null,"output":true,"dwellSeconds":0},
            {"name":"b","voltage":3,"current":10,"output":true,"dwellSeconds":0}
        ]);
        let plan = || Plan::compile("sequence", &p).unwrap();
        assert!(plan().start(OFF, Some(30000)).is_ok());
        assert!(plan().start(OFF, Some(29000)).is_err());
        p["groups"][0]["repeatCount"] = json!(2);
        assert!(
            Plan::compile("sequence", &p)
                .unwrap()
                .start(OFF, Some(30000))
                .is_err()
        );
        p["groups"][0]["repeatCount"] = json!(1);
        p["loop"] = json!(true);
        p["loopCount"] = json!(2);
        assert!(
            Plan::compile("sequence", &p)
                .unwrap()
                .start(OFF, Some(30000))
                .is_err()
        );
    }
    #[test]
    fn discarded_previews_preserve_nested_sequence_and_restore() {
        let p = json!({
            "loop":true,"loopCount":2,"outputOffAtEnd":false,"groups":[
                {"name":"A","repeatCount":2,"steps":[
                    {"name":"set","voltage":3,"current":null,"output":true,"dwellSeconds":1},
                    {"name":"hold","voltage":null,"current":null,"output":null,"dwellSeconds":1}
                ]},
                {"name":"B","repeatCount":1,"steps":[
                    {"name":"end","voltage":4,"current":null,"output":null,"dwellSeconds":1}
                ]}
            ]
        });
        let mut r = Plan::compile("sequence", &p)
            .unwrap()
            .start(OFF, None)
            .unwrap();
        let set = Output {
            voltage: 3.,
            on: true,
            ..OFF
        };
        let end = Output { voltage: 4., ..set };
        let cycle = [
            ("A 1/2 · 1/2 · set", Some(set)),
            ("A 1/2 · 2/2 · hold", None),
            ("A 2/2 · 1/2 · set", Some(set)),
            ("A 2/2 · 2/2 · hold", None),
            ("B 1/1 · 1/1 · end", Some(end)),
        ];
        for (i, (label, target)) in cycle.into_iter().cycle().take(10).enumerate() {
            let cursor = (r.index, r.group, r.repeat, r.step);
            let before = (r.expected, r.deadline, r.current.clone(), r.progress());
            let discarded = r.advance();
            assert!(!discarded.restore);
            assert_eq!(discarded.target, target);
            assert_eq!((r.index, r.group, r.repeat, r.step), cursor);
            assert_eq!(
                (r.expected, r.deadline, r.current.clone(), r.progress()),
                before
            );
            let step = r.advance();
            assert_eq!(step.target, target);
            let dispatched = Instant::now();
            r.confirmed(step, dispatched);
            assert_eq!(r.index, i + 1);
            assert_eq!(r.current().unwrap(), format!("{}/2 · {label}", i / 5 + 1));
            assert_eq!(r.expected, target.unwrap_or(before.0));
            assert_eq!(r.deadline, dispatched + Duration::from_secs(1));
        }
        for _ in 0..2 {
            let restore = r.advance();
            assert!(restore.restore);
            assert_eq!(restore.target, Some(OFF));
            assert_eq!(r.expected, end);
            assert_eq!(r.current(), Some("2/2 · B 1/1 · 1/1 · end"));
            assert_eq!((r.index, r.group, r.repeat, r.step), (10, 0, 0, 0));
        }
    }
    #[test]
    fn overdue_ack_does_not_run_the_next_sequence_point_immediately() {
        let mut p = defaults();
        p["sequence"]["groups"][0]["steps"] = json!([
            {"name":"short", "voltage":4., "current":null, "output":null, "dwellSeconds":0.05}
        ]);
        let mut run = Plan::compile("sequence", &p["sequence"])
            .unwrap()
            .start(OFF, Some(30000))
            .unwrap();
        let now = Instant::now();
        run.confirmed(run.advance(), now - Duration::from_millis(300));
        assert!(run.deadline >= now + Duration::from_millis(50));
    }
    #[test]
    fn countdown_and_point_history_follow_only_confirmed_steps() {
        let mut p = defaults();
        p["sequence"]["groups"][0]["steps"] = json!([
            {"name":"private", "voltage":4., "current":null,"output":null,"dwellSeconds":1.25},
            {"name":"hold", "voltage":null, "current":null,"output":null,"dwellSeconds":0.199}
        ]);
        let mut r = Plan::compile("sequence", &p["sequence"])
            .unwrap()
            .start(OFF, None)
            .unwrap();
        let at = Instant::now();
        let first = r.advance();
        assert!(r.current_step(at).is_none());
        assert_eq!(
            r.point_event(&first, at),
            "序列 1/2 · 已确认设定 4 V / 1 A · 输出关 · 仿真"
        );
        r.confirmed(first, at);
        assert!(
            r.current_step(at + Duration::from_millis(250))
                .unwrap()
                .ends_with("剩余 1.0 s")
        );
        assert!(
            r.current_step(at + Duration::from_secs(2))
                .unwrap()
                .ends_with("剩余 0.0 s")
        );
        assert_eq!(r.deadline, at + Duration::from_millis(1250));
        let second = r.advance();
        assert_eq!(r.point_event(&second, at), "序列 2/2 · 保持，无写入");
        r.confirmed(second, r.deadline);
        assert!(!r.current_step(r.deadline).unwrap().contains("剩余"));
        let mut t = Plan::compile("timer", &p["timer"])
            .unwrap()
            .start(OFF, None)
            .unwrap();
        t.confirmed(t.advance(), at);
        assert_eq!(
            t.current_step(at + Duration::from_millis(300)).unwrap(),
            "剩余 59.7 秒"
        );
    }
    #[test]
    fn sweep_and_timer_only_start_on_confirmation() {
        let p = defaults();
        for key in ["sweep", "timer"] {
            let mut r = Plan::compile(key, &p[key])
                .unwrap()
                .start(OFF, None)
                .unwrap();
            let deadline = r.deadline;
            let first = r.advance();
            let retry = r.advance();
            assert_eq!(r.index, 0);
            assert_eq!(r.current(), None);
            assert_eq!(r.deadline, deadline);
            assert_eq!(r.progress(), 0.);
            assert!(!retry.restore);
            assert_eq!(first.target, retry.target);
            r.confirmed(retry, deadline);
            assert_eq!(r.index, 1);
            if key == "timer" {
                assert_eq!(r.current(), Some("定时"));
                assert_eq!(r.deadline, deadline + Duration::from_secs(60));
                assert!(r.advance().restore);
            } else {
                assert_eq!(r.current(), Some("扫描 1/11 · 0 V"));
                assert_eq!(r.expected.voltage, 0.);
                assert_eq!(r.advance().target.unwrap().voltage, 0.5);
            }
        }
    }
    #[test]
    fn repeated_steps_and_restoration() {
        let mut p = defaults()["sequence"].clone();
        p["groups"][0]["repeatCount"] = json!(3);
        p["groups"][0]["steps"] =
            json!([{"name":"set","voltage":3.3,"current":null,"output":null,"dwellSeconds":1}]);
        let mut r = Plan::compile("sequence", &p)
            .unwrap()
            .start(OFF, None)
            .unwrap();
        for _ in 0..3 {
            let a = r.advance();
            assert_eq!(a.target.unwrap().voltage, 3.3);
            r.confirmed(a, Instant::now());
        }
        let last = r.advance();
        assert!(last.restore);
        assert_eq!(last.target, Some(OFF));
    }
}
