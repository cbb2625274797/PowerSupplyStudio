use super::*;
use chrono::{DateTime, TimeDelta};
use std::path::Path;
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rules {
    match_mode: String,
    conditions: Vec<Condition>,
    pre_trigger_seconds: f64,
    post_trigger_seconds: f64,
    single_shot: bool,
    auto_save: bool,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Condition {
    signal: String,
    comparison: String,
    threshold: f64,
    upper_threshold: f64,
    duration_milliseconds: u32,
    enabled: bool,
}
impl Default for Rules {
    fn default() -> Self {
        Self {
            match_mode: "All".into(),
            conditions: vec![Condition {
                signal: "Current".into(),
                comparison: "GreaterThan".into(),
                threshold: 2.,
                upper_threshold: 0.,
                duration_milliseconds: 100,
                enabled: true,
            }],
            pre_trigger_seconds: 30.,
            post_trigger_seconds: 15.,
            single_shot: true,
            auto_save: true,
        }
    }
}
impl Rules {
    pub fn validate(&self) -> Result<()> {
        ensure(
            matches!(self.match_mode.as_str(), "All" | "Any")
                && self.conditions.len() <= 8
                && self.conditions.iter().any(|c| c.enabled)
                && (0.0..=300.).contains(&self.pre_trigger_seconds)
                && (0.0..=120.).contains(&self.post_trigger_seconds),
        )?;
        for c in &self.conditions {
            let signal = c.signal.as_str();
            let max = match signal {
                "Current" => 10.,
                "Voltage" => 30.,
                "Power" => 300.,
                "Temperature" => 200.,
                "CurrentSlewRate" => 10000.,
                "OperatingMode" => 3.,
                "Output" | "ConnectionLoss" => 1.,
                "Protection" => 6.,
                "SampleGap" => 60000.,
                _ => return Err(INVALID),
            };
            let min = if signal == "CurrentSlewRate" {
                -max
            } else {
                0.
            };
            ensure(
                [c.threshold, c.upper_threshold]
                    .into_iter()
                    .all(|x| (min..=max).contains(&x))
                    && c.duration_milliseconds <= 600000
                    && (signal != "ConnectionLoss" || c.duration_milliseconds == 0),
            )?;
            let event = matches!(signal, "ConnectionLoss" | "SampleGap");
            ensure(match c.comparison.as_str() {
                "RisingEdge" | "FallingEdge" | "Changed" => c.duration_milliseconds == 0,
                "Equal" | "NotEqual" => !event,
                "InsideRange" | "OutsideRange" => !event && c.upper_threshold > c.threshold,
                "GreaterThan" | "GreaterThanOrEqual" | "LessThan" | "LessThanOrEqual" => true,
                _ => false,
            })?;
        }
        Ok(())
    }
}
#[derive(Default, Clone, Copy)]
struct Watch {
    last: Option<f64>,
    since: Option<DateTime<Utc>>,
    satisfied: bool,
    observed: Option<DateTime<Utc>>,
}
impl Watch {
    fn matches(&mut self, c: &Condition, v: f64, t: DateTime<Utc>) -> bool {
        let old = self.last.replace(v);
        let a = c.threshold;
        let b = c.upper_threshold;
        let hit = match c.comparison.as_str() {
            "GreaterThan" => v > a,
            "GreaterThanOrEqual" => v >= a,
            "LessThan" => v < a,
            "LessThanOrEqual" => v <= a,
            "Equal" => v == a,
            "NotEqual" => v != a,
            "InsideRange" => v >= a && v <= b,
            "OutsideRange" => v < a || v > b,
            "RisingEdge" => old.is_some_and(|x| x <= a && v > a),
            "FallingEdge" => old.is_some_and(|x| x >= a && v < a),
            "Changed" => old.is_some_and(|x| x != v),
            _ => false,
        };
        if !hit {
            self.since = None;
            return false;
        }
        t - *self.since.get_or_insert(t)
            >= TimeDelta::milliseconds(i64::from(c.duration_milliseconds))
    }
}
use archive::{Capture, MAX_RECORDS, MAX_SAMPLES, Metadata};
use std::{sync::Arc, thread::JoinHandle};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Event {
    Sample,
    Status,
    Silence,
    Lost,
}
pub struct Context<'a> {
    pub rules: &'a Rules,
    pub history: &'a History,
    pub source: &'a str,
    pub session: &'a str,
    pub dir: &'a Path,
}
struct Active {
    meta: Metadata,
    end: DateTime<Utc>,
    rows: Vec<Sample>,
    gap: bool,
}
use tokio::sync::oneshot;
pub type Confirmation = oneshot::Receiver<Result<()>>;
struct Save {
    id: Uuid,
    task: JoinHandle<Result<Option<String>>>,
    notify: Option<oneshot::Sender<Result<()>>>,
}
impl Save {
    fn start(
        capture: &Capture,
        dir: &Path,
        notify: Option<oneshot::Sender<Result<()>>>,
    ) -> Result<Self> {
        let snapshot = capture.clone();
        let path = dir.to_owned();
        let task = std::thread::Builder::new()
            .name("capture-save".into())
            .spawn(move || snapshot.publish(&path))
            .map_err(|_| SAVE_FAILED)?;
        Ok(Self {
            id: capture.meta.id,
            task,
            notify,
        })
    }
}
const MISSING: Error = Error(409, "capture_not_found");
const SAVE_FAILED: Error = Error(409, "save_failed");
#[derive(Default)]
pub struct Trigger {
    pub armed: bool,
    rearm: bool,
    watch: [Watch; 8],
    intervals: VecDeque<i64>,
    active: Option<Active>,
    captures: VecDeque<Capture>,
    pending: Vec<Save>,
    error: Option<&'static str>,
}
// Nanoseconds preserve the 100 ns ticks in managed timestamps. Truncating
// intervals to microseconds can discard distinct points as duplicates.
const MS: i64 = 1_000_000;
fn median(mut intervals: Vec<i64>) -> i64 {
    if intervals.is_empty() {
        return 10 * MS;
    }
    intervals.sort_unstable();
    intervals[intervals.len() / 2]
}
fn interval(a: &Sample, b: &Sample) -> i64 {
    (b.timestamp - a.timestamp)
        .num_nanoseconds()
        .unwrap_or(i64::MAX)
}
fn status_signal(s: &str) -> bool {
    matches!(
        s,
        "Temperature" | "Protection" | "OperatingMode" | "Output" | "ConnectionLoss"
    )
}
fn value(signal: &str, s: Sample, gap: f64, slew: f64, lost: bool) -> f64 {
    match signal {
        "Voltage" => s.voltage,
        "Current" => s.current,
        "Power" => s.power,
        "Temperature" => s.temperature,
        "Output" => s.output_on as u8 as f64,
        "Protection" => s.protection as f64,
        "SampleGap" => gap,
        "ConnectionLoss" => lost as u8 as f64,
        "CurrentSlewRate" => slew,
        "OperatingMode" => match s.mode {
            "Cv" => 1.,
            "Cc" => 2.,
            "Fault" => 3.,
            _ => 0.,
        },
        _ => 0.,
    }
}
impl Trigger {
    pub fn restore(dir: &Path, legacy: Option<PathBuf>) -> Self {
        Self {
            captures: archive::recent(dir, legacy),
            ..Default::default()
        }
    }
    pub fn status(&self, live: bool) -> Value {
        let progress = self
            .active
            .as_ref()
            .map(|c| {
                ((Utc::now() - c.meta.triggered_at).num_milliseconds() as f64
                    / (c.end - c.meta.triggered_at).num_milliseconds().max(1) as f64)
                    .clamp(0., 1.)
            })
            .unwrap_or(0.);
        let status = if self.active.is_some() {
            "捕获中"
        } else if self.rearm {
            "等待条件解除"
        } else if self.armed {
            "监听中"
        } else {
            "未布防"
        };
        json!({"isArmed":self.armed,"isCapturing":self.active.is_some(),"progress":progress,
            "activeCaptureId":self.active.as_ref().map(|c|c.meta.id),"status":status,
            "canArm":live&&!self.armed,"saveError":self.error})
    }
    pub fn list(&self) -> Value {
        Value::Array(self.captures.iter().map(|c| c.meta.view()).collect())
    }
    pub fn page(&self, id: Uuid, cursor: usize, limit: usize) -> Result<data::Page> {
        let c = self
            .captures
            .iter()
            .find(|c| c.meta.id == id)
            .ok_or(MISSING)?;
        ensure(cursor <= c.rows.len())?;
        let end = (cursor + limit).min(c.rows.len());
        Ok(data::Page::Capture {
            capture_id: id,
            next_cursor: end,
            total: c.rows.len(),
            samples: c.rows[cursor..end].to_vec(),
        })
    }
    // Manual requests await publication without holding the device queue. Only
    // acknowledge after both files are committed and the in-memory view is updated.
    pub fn save(&mut self, id: Uuid, dir: &Path) -> Result<(String, Option<Confirmation>)> {
        self.poll_saves();
        if self.pending.iter().any(|p| p.id == id) {
            return Err(BUSY);
        }
        let c = self
            .captures
            .iter()
            .find(|c| c.meta.id == id)
            .ok_or(MISSING)?;
        let session = c.meta.session_id.clone();
        if c.saved {
            return Ok((session, None));
        }
        if self.pending.len() >= 2 {
            return Err(BUSY);
        }
        let (tx, rx) = oneshot::channel();
        self.pending.push(Save::start(c, dir, Some(tx))?);
        Ok((session, Some(rx)))
    }
    fn collect(&mut self, i: usize) {
        let Save { id, task, notify } = self.pending.swap_remove(i);
        let result = match task.join() {
            Ok(Ok(name)) => {
                if let Some(c) = self.captures.iter_mut().find(|c| c.meta.id == id) {
                    c.meta.csv_file_name = name;
                    c.saved = true;
                }
                if notify.is_some() {
                    self.error = None;
                }
                Ok(())
            }
            _ => {
                self.error = Some("捕获保存失败，请检查磁盘");
                Err(SAVE_FAILED)
            }
        };
        if let Some(tx) = notify {
            let _ = tx.send(result);
        }
    }
    pub fn poll_saves(&mut self) {
        for i in (0..self.pending.len()).rev() {
            if self.pending[i].task.is_finished() {
                self.collect(i);
            }
        }
    }
    pub fn flush(&mut self) {
        while !self.pending.is_empty() {
            self.collect(0);
        }
    }
    pub fn arm(&mut self, r: &Rules, h: &History) {
        self.armed = true;
        self.rearm = false;
        self.watch = Default::default();
        self.intervals.clear();
        self.error = None;
        if let Some(baseline) = h.samples.back() {
            for (i, c) in r.conditions.iter().enumerate() {
                self.watch[i].last = Some(value(&c.signal, *baseline, 0., 0., false));
            }
        }
        let start = h.samples.len().saturating_sub(128);
        for (a, b) in h
            .samples
            .range(start..)
            .zip(h.samples.range(start..).skip(1))
        {
            let dt = interval(a, b);
            if dt > 0 {
                self.intervals.push_back(dt);
            }
        }
    }
    pub fn stop(&mut self, dir: &Path) {
        self.finish(dir, Some("采集结束"));
        self.armed = false;
        self.rearm = false;
    }
    fn finish(&mut self, dir: &Path, why: Option<&str>) {
        let Some(Active {
            mut meta,
            rows,
            gap,
            ..
        }) = self.active.take()
        else {
            return;
        };
        meta.post_trigger_complete = !gap && why.is_none();
        meta.completed_at = Some(
            rows.last()
                .map_or(meta.triggered_at, |s| s.timestamp.max(meta.triggered_at)),
        );
        meta.sample_count = rows.len();
        if !meta.post_trigger_complete {
            meta.incomplete_reason = Some(why.unwrap_or("触发后采样间断").into());
        }
        self.armed = !meta.configuration.single_shot;
        self.rearm = self.armed;
        let capture = Capture {
            meta,
            rows: Arc::new(rows),
            saved: false,
        };
        if capture.meta.configuration.auto_save {
            // Bounded concurrent writes, immutable rows shared with paging. Never
            // block the device worker on an automatic CSV flush.
            if self.pending.len() < 2 {
                match Save::start(&capture, dir, None) {
                    Ok(save) => self.pending.push(save),
                    Err(_) => self.error = Some("无法启动保存任务"),
                }
            } else {
                self.error = Some("自动保存队列已满，请手动保存");
            }
        }
        self.captures.push_front(capture);
        while self.captures.len() > MAX_RECORDS
            || self.captures.iter().map(|c| c.rows.len()).sum::<usize>() > MAX_SAMPLES
        {
            self.captures.pop_back();
        }
    }
    fn gap_limit(&self) -> i64 {
        if self.intervals.is_empty() {
            return 100 * MS;
        }
        (median(self.intervals.iter().copied().collect()).saturating_mul(7) / 2).max(50 * MS)
    }
    // A status response, lost connection or silent interval carries an event time,
    // not a waveform sample. Never add a copy of the previous reading at that time.
    pub fn observe(&mut self, ctx: Context<'_>, s: Sample, event: Event) {
        if !self.armed {
            return;
        }
        let r = ctx.rules;
        let prev = ctx.history.samples.back();
        let gap = prev.map_or(0, |p| interval(p, &s));
        let limit = self.gap_limit();
        if event == Event::Sample && prev.is_some() {
            if gap <= 0 {
                if let Some(c) = &mut self.active {
                    c.gap = true;
                }
                return;
            }
            if self.intervals.len() == 128 {
                self.intervals.pop_front();
            }
            self.intervals.push_back(gap);
        }
        if let Some(c) = &mut self.active {
            match event {
                Event::Lost => self.finish(ctx.dir, Some("连接中断")),
                Event::Silence if s.timestamp >= c.end && gap > limit => {
                    self.finish(ctx.dir, Some("触发后采样中断"))
                }
                Event::Sample => {
                    if s.timestamp <= c.meta.triggered_at {
                        return;
                    }
                    c.gap |= gap > limit;
                    if s.timestamp <= c.end
                        && c.rows
                            .last()
                            .is_none_or(|last| last.timestamp < s.timestamp)
                    {
                        if c.rows.len() >= MAX_SAMPLES {
                            self.finish(ctx.dir, Some("样本超限"));
                            return;
                        }
                        c.rows.push(s);
                    }
                    if s.timestamp >= c.end {
                        self.finish(ctx.dir, None);
                    }
                }
                _ => (),
            }
            return;
        }
        let slew = if gap > 0 && gap <= limit {
            (s.current - prev.unwrap().current) / (gap as f64 / 1e9)
        } else {
            0.
        };
        let now = s.timestamp;
        let mut all = true;
        let mut first = None;
        let mut gap_match = false;
        let mut future = false;
        for (i, c) in r.conditions.iter().enumerate().filter(|(_, c)| c.enabled) {
            let w = &mut self.watch[i];
            let status = status_signal(&c.signal);
            let update = match event {
                Event::Lost | Event::Status => status,
                Event::Silence => c.signal == "SampleGap",
                Event::Sample => !status || ctx.source != "hardware",
            };
            let newer = w.observed.is_some_and(|t| t > now);
            future |= newer;
            if update && !newer {
                if event == Event::Sample && gap > limit && c.signal != "SampleGap" {
                    w.since = None;
                }
                let v = value(
                    &c.signal,
                    s,
                    gap.max(0) as f64 / MS as f64,
                    slew,
                    event == Event::Lost,
                );
                w.satisfied = w.matches(c, v, now);
                w.observed = Some(now);
            }
            if w.satisfied && !newer {
                first.get_or_insert(c.signal.as_str());
                gap_match |= c.signal == "SampleGap";
            } else {
                all = false;
            }
        }
        let hit = first.is_some() && (r.match_mode == "Any" || all);
        if self.rearm {
            if !hit && !future {
                self.rearm = false;
            }
            return;
        }
        if !hit || event == Event::Silence && !gap_match {
            return;
        }
        let reason = if event == Event::Silence {
            "SampleGap"
        } else {
            first.unwrap()
        };
        self.start(ctx, s, event, reason);
    }
    fn start(&mut self, ctx: Context<'_>, s: Sample, event: Event, reason: &str) {
        let r = ctx.rules;
        let at = s.timestamp;
        // TimeSpan.FromSeconds truncates fractional ticks.
        let window = |seconds: f64| TimeDelta::nanoseconds((seconds * 1e7) as i64 * 100);
        let start = at - window(r.pre_trigger_seconds);
        let end = at + window(r.post_trigger_seconds);
        let mut rows: Vec<_> = ctx
            .history
            .samples
            .iter()
            .rev()
            .skip_while(|s| s.timestamp > at)
            .take_while(|s| s.timestamp >= start)
            .copied()
            .collect();
        rows.reverse();
        if event == Event::Sample {
            rows.push(s);
        }
        let dt = median(
            rows.windows(2)
                .map(|w| interval(&w[0], &w[1]))
                .filter(|dt| *dt > 0)
                .collect(),
        );
        let gap_limit = (dt.saturating_mul(7) / 2).max(50 * MS);
        let pre = start == at
            || (rows.first().is_some_and(|s| {
                s.timestamp <= start + TimeDelta::nanoseconds(dt.saturating_mul(2).max(20 * MS))
            }) && rows.last().is_some_and(|s| {
                (at - s.timestamp).num_nanoseconds().unwrap_or(i64::MAX) <= gap_limit.max(500 * MS)
            }) && rows
                .windows(2)
                .all(|w| (1..=gap_limit).contains(&interval(&w[0], &w[1]))));
        let incomplete = if !pre {
            Some("预触发历史不足或采样间断".into())
        } else if reason == "SampleGap" {
            Some("触发时检测到采样间断".into())
        } else {
            None
        };
        let meta = Metadata {
            id: Uuid::new_v4(),
            session_id: ctx.session.into(),
            source_kind: ctx.source.into(),
            triggered_at: at,
            reason: reason.into(),
            configuration: r.clone(),
            trigger_index: rows.len().saturating_sub(1),
            pre_trigger_complete: pre,
            post_trigger_complete: false,
            completed_at: None,
            csv_file_name: None,
            sample_count: 0,
            incomplete_reason: incomplete,
        };
        self.active = Some(Active {
            meta,
            end,
            rows,
            gap: false,
        });
        if end == at {
            self.finish(ctx.dir, None);
        } else if event == Event::Lost {
            self.finish(ctx.dir, Some("连接中断"));
        } else if event == Event::Silence {
            self.finish(ctx.dir, Some("采样中断后未收到真实样本"));
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn rules(signal: &str, threshold: f64) -> Rules {
        let mut r = Rules {
            pre_trigger_seconds: 0.04,
            post_trigger_seconds: 0.04,
            auto_save: false,
            ..Default::default()
        };
        let c = &mut r.conditions[0];
        c.signal = signal.into();
        c.threshold = threshold;
        c.duration_milliseconds = 0;
        r.validate().unwrap();
        r
    }
    fn observe(
        t: &mut Trigger,
        h: &mut History,
        r: &Rules,
        dir: &Path,
        event: Event,
        ms: i64,
        current: f64,
    ) {
        let s = Sample {
            current,
            timestamp: DateTime::from_timestamp_millis(1_800_000_000_000 + ms).unwrap(),
            ..Sample::blank()
        };
        t.observe(
            Context {
                rules: r,
                history: h,
                session: "test",
                source: "hardware",
                dir,
            },
            s,
            event,
        );
        if event == Event::Sample {
            h.push(s);
        }
    }
    #[test]
    fn exact_windows_auto_save_restore_and_reject_damaged_pair() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.auto_save = true;
        let dir = std::env::temp_dir().join(format!("pss-trigger-{}", id()));
        t.arm(&r, &h);
        for n in 0..10 {
            observe(
                &mut t,
                &mut h,
                &r,
                &dir,
                Event::Sample,
                n * 20,
                if n == 4 { 3. } else { 1. },
            );
        }
        assert!(!t.armed);
        t.flush();
        assert!(t.error.is_none());
        assert_eq!(t.captures.len(), 1);
        let c = &t.captures[0];
        assert!(c.saved);
        assert_eq!(c.meta.view()["isComplete"], true);
        assert_eq!(c.meta.trigger_index, 2);
        assert_eq!(
            c.rows.as_slice(),
            &h.samples.range(2..7).copied().collect::<Vec<_>>()
        );
        let mut restored = Trigger::restore(&dir, Some(dir.clone()));
        assert_eq!(restored.captures.len(), 1);
        assert_eq!(restored.captures[0].rows, c.rows);
        let capture_id = c.meta.id;
        assert_eq!(restored.save(capture_id, &dir).unwrap().0, "test");
        assert_eq!(
            json!(restored.page(capture_id, 2, 2).unwrap())["nextCursor"],
            4
        );
        assert_eq!(restored.page(capture_id, 6, 1), Err(INVALID));
        let path = dir.join(c.meta.csv_file_name.as_deref().unwrap());
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.extend_from_slice(b"broken\r\n");
        std::fs::write(&path, &bytes).unwrap();
        assert!(Trigger::restore(&dir, None).captures.is_empty());
        assert!(c.publish(&dir).is_err());
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    }
    #[test]
    fn manual_publication_only_confirms_after_commit_and_propagates_failures() {
        for blocked in [true, false] {
            let mut t = Trigger::default();
            let mut h = History::default();
            let mut r = rules("Current", 2.);
            r.pre_trigger_seconds = 0.;
            r.post_trigger_seconds = 0.;
            let dir = std::env::temp_dir().join(format!("pss-save-{}", id()));
            if blocked {
                std::fs::write(&dir, "not a directory").unwrap();
            }
            t.arm(&r, &h);
            observe(&mut t, &mut h, &r, &dir, Event::Sample, 0, 3.);
            let key = t.captures[0].meta.id;
            let (sid, rx) = t.save(key, &dir).unwrap();
            assert_eq!(sid, "test");
            let mut rx = rx.unwrap();
            assert!(matches!(
                rx.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));
            assert!(!t.captures[0].saved);
            t.flush();
            assert_eq!(t.captures[0].saved, !blocked);
            if blocked {
                assert_eq!(rx.blocking_recv().unwrap(), Err(SAVE_FAILED));
                assert!(t.error.is_some());
                assert_eq!(std::fs::read_to_string(dir).unwrap(), "not a directory");
            } else {
                rx.blocking_recv().unwrap().unwrap();
                assert!(t.save(key, &dir).unwrap().1.is_none());
                assert_eq!(Trigger::restore(&dir, None).captures.len(), 1);
            }
        }
    }
    #[test]
    fn gaps_and_disconnects_are_events_not_fabricated_samples() {
        for (event, signal, threshold) in [
            (Event::Silence, "SampleGap", 100.),
            (Event::Lost, "ConnectionLoss", 0.5),
        ] {
            let mut t = Trigger::default();
            let mut h = History::default();
            let mut r = rules(signal, threshold);
            r.pre_trigger_seconds = 1.;
            let dir = Path::new(".");
            t.arm(&r, &h);
            for n in 0..=5 {
                observe(&mut t, &mut h, &r, dir, Event::Sample, n * 20, 0.25);
            }
            observe(&mut t, &mut h, &r, dir, event, 250, 9.);
            assert_eq!(t.captures.len(), 1);
            let c = &t.captures[0];
            assert_eq!(c.meta.reason, signal);
            assert_eq!(c.meta.trigger_index, 5);
            assert_eq!(c.rows.len(), 6);
            assert!(
                c.rows
                    .iter()
                    .all(|row| row.current == 0.25 && row.timestamp < c.meta.triggered_at)
            );
            assert!(!c.meta.post_trigger_complete && c.meta.incomplete_reason.is_some());
        }
    }
    #[test]
    fn continuous_mode_requires_condition_to_clear_before_rearming() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        r.single_shot = false;
        t.arm(&r, &h);
        for (i, value) in [3., 3., 3., 1., 3., 3.].into_iter().enumerate() {
            observe(
                &mut t,
                &mut h,
                &r,
                Path::new("."),
                Event::Sample,
                i as i64 * 20,
                value,
            );
        }
        assert_eq!(t.captures.len(), 2);
        assert_eq!(t.captures[0].rows[0], h.samples[4]);
        assert!(t.armed);
    }
    #[test]
    fn tick_window_retains_distinct_samples() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.pre_trigger_seconds = 0.0000001;
        r.post_trigger_seconds = 0.0000001;
        t.arm(&r, &h);
        for i in 0..3 {
            let s = Sample {
                current: if i == 1 { 3. } else { 0. },
                timestamp: DateTime::from_timestamp_nanos(100 * i),
                ..Sample::blank()
            };
            t.observe(
                Context {
                    rules: &r,
                    history: &h,
                    session: "test",
                    source: "simulation",
                    dir: Path::new("."),
                },
                s,
                Event::Sample,
            );
            h.push(s);
        }
        let capture = &t.captures[0];
        assert_eq!(capture.meta.trigger_index, 1);
        assert_eq!(capture.rows.len(), 3);
        assert!(capture.meta.pre_trigger_complete && capture.meta.post_trigger_complete);
    }
    #[test]
    fn edges_and_dwell() {
        let mut r = Rules::default();
        let mut w = Watch::default();
        let c = &mut r.conditions[0];
        let at = DateTime::from_timestamp_nanos(999_900);
        assert!(!w.matches(c, 3., at));
        assert!(!w.matches(c, 3., DateTime::from_timestamp_nanos(100_000_000)));
        assert!(w.matches(c, 3., at + TimeDelta::milliseconds(100)));
        c.comparison = "FallingEdge".into();
        c.duration_milliseconds = 0;
        assert!(w.matches(c, 1., at + TimeDelta::milliseconds(110)));
        assert!(!w.matches(c, 1., at + TimeDelta::milliseconds(120)));
    }
}
