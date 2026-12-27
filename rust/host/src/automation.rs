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
pub fn defaults() -> Value {
    json!({
        "sequence": {"loop":false,"loopCount":1,"outputOffAtEnd":false,"groups":[
            {"name":"分组 1","repeatCount":1,"steps":[
                {"name":"步骤 1","voltage":5.0,"current":1.0,"output":null,"dwellSeconds":1.0}
            ]}
        ]},
        "sweep":{"target":"Voltage","start":1.0,"stop":5.0,"step":1.0,"dwellSeconds":1.0,"outputOffAtEnd":true},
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
        let (program, count) = match key {
            "sequence" => {
                let mut p: Sequence = parse(v)?;
                ensure((1..=10000).contains(&p.loop_count) && p.groups.len() <= 1000)?;
                let loops = if p.r#loop { p.loop_count } else { 1 };
                let (mut authored, mut total) = (0, 0);
                for (idx, g) in p.groups.iter().enumerate() {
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
        ensure(self.count > 0)?;
        if let Some(max) = hardware_max {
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
                                    next = next.apply(step);
                                    next.units(max)?;
                                }
                            }
                        }
                    }
                }
                Program::Sweep(p) => {
                    millunits(p.step.abs(), u32::MAX)?;
                    p.at(startup, p.start).units(max)?;
                    p.at(startup, p.stop).units(max)?;
                }
                Program::Timer(_) => (),
            }
        }
        Ok(Run {
            plan: self,
            startup,
            expected: startup,
            index: 0,
            group: 0,
            repeat: 0,
            step: 0,
            deadline: Instant::now(),
            current: None,
        })
    }
}
#[derive(Debug)]
pub struct Run {
    plan: Plan,
    pub startup: Output,
    pub expected: Output,
    index: usize,
    group: usize,
    repeat: usize,
    step: usize,
    deadline: Instant,
    current: Option<String>,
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
    pub fn current(&self) -> Option<&str> {
        self.current.as_deref()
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
            Program::Sequence(groups, _) => {
                let group = &groups[self.group];
                let s = &group.steps[self.step];
                let target = (s.output.is_some() || s.voltage.is_some() || s.current.is_some())
                    .then(|| self.expected.apply(s));
                let name = format!(
                    "{}/{} · {} · {}",
                    self.index + 1,
                    self.plan.count,
                    group.name,
                    s.name
                );
                (name, target, s.dwell_seconds)
            }
            Program::Sweep(p) => {
                let value = (p.start + self.index as f64 * p.step)
                    .clamp(p.start.min(p.stop), p.start.max(p.stop));
                (
                    format!("扫描 {}/{} · {:.3}", self.index + 1, self.plan.count, value),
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
        }
        if let Some(next) = step.target {
            self.expected = next;
        }
        // Sequence dwell includes ACK/readback, sweep dwell starts after confirmation.
        let anchor = if matches!(self.plan.program, Program::Sweep(_)) {
            Instant::now()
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
    fn bounded_drafts() {
        let mut p = defaults();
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
            ("A · set", Some(set)),
            ("A · hold", None),
            ("A · set", Some(set)),
            ("A · hold", None),
            ("B · end", Some(end)),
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
            assert_eq!(r.current().unwrap(), format!("{}/10 · {label}", i + 1));
            assert_eq!(r.expected, target.unwrap_or(before.0));
            assert_eq!(r.deadline, dispatched + Duration::from_secs(1));
        }
        for _ in 0..2 {
            let restore = r.advance();
            assert!(restore.restore);
            assert_eq!(restore.target, Some(OFF));
            assert_eq!(r.expected, end);
            assert_eq!(r.current(), Some("10/10 · B · end"));
            assert_eq!((r.index, r.group, r.repeat, r.step), (10, 0, 0, 0));
        }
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
                assert_eq!(r.current(), Some("扫描 1/5 · 1.000"));
                assert_eq!(r.expected.voltage, 1.);
                assert_eq!(r.advance().target.unwrap().voltage, 2.);
            }
        }
    }
    #[test]
    fn repeated_steps_and_restoration() {
        let mut p = defaults()["sequence"].clone();
        p["groups"][0]["repeatCount"] = json!(3);
        p["groups"][0]["steps"][0]["voltage"] = json!(3.3);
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
