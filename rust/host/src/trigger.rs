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
    fault_without_code: bool,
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
use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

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
    progress_at: DateTime<Utc>,
    gap: bool,
    invalid_time: bool,
}
impl Active {
    fn note(&mut self, reason: &str) {
        if reason.trim().is_empty() {
            return;
        }
        match &mut self.meta.incomplete_reason {
            Some(existing) if !existing.split('；').any(|r| r == reason) => {
                existing.push('；');
                existing.push_str(reason);
            }
            None => self.meta.incomplete_reason = Some(reason.into()),
            _ => {}
        }
    }
}
use tokio::sync::oneshot;
pub type Confirmation = oneshot::Receiver<Result<()>>;
// Read-only startup work. Dropping the receiver cancels the scan; it never
// waits for a slow filesystem and it cannot publish into a newer host.
struct Restore {
    cancel: Arc<AtomicBool>,
    rx: mpsc::Receiver<archive::Recovery>,
}
impl Restore {
    fn start(dir: PathBuf, legacy: Option<PathBuf>) -> Result<Self> {
        let (tx, rx) = mpsc::sync_channel(1);
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        std::thread::Builder::new()
            .name("capture-restore".into())
            .spawn(move || {
                let archives = archive::recent_until(&dir, legacy, &flag);
                let _ = tx.send(archives);
            })?;
        Ok(Self { cancel, rx })
    }
}
impl Drop for Restore {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
    }
}
const SAVE_SLOTS: usize = 2;
// Only SAVE_SLOTS jobs can complete before the owner collects results.
type Publication = (Uuid, Result<Option<String>>);
struct Completions {
    tx: mpsc::Sender<Publication>,
    rx: mpsc::Receiver<Publication>,
}
impl Default for Completions {
    fn default() -> Self {
        let (tx, rx) = mpsc::channel();
        Self { tx, rx }
    }
}
struct Save {
    id: Uuid,
    notify: Option<oneshot::Sender<Result<()>>>,
}
impl Save {
    fn start(
        capture: &Capture,
        completed: &mpsc::Sender<Publication>,
        dir: &Path,
        notify: Option<oneshot::Sender<Result<()>>>,
    ) -> Result<Self> {
        let snapshot = capture.clone();
        let path = dir.to_owned();
        let id = capture.meta.id;
        let tx = completed.clone();
        std::thread::Builder::new()
            .name("capture-save".into())
            .spawn(move || {
                // A publisher unwinding must release its slot too. Send only
                // after the write has ended; polling never joins a thread.
                let result = std::panic::catch_unwind(move || snapshot.publish(&path))
                    .unwrap_or(Err(SAVE_FAILED));
                let _ = tx.send((id, result));
            })
            .map_err(|_| SAVE_FAILED)?;
        Ok(Self { id, notify })
    }
}
const MISSING: Error = Error(409, "capture_not_found");
const SAVE_FAILED: Error = Error(409, "save_failed");
#[derive(Default)]
pub struct Trigger {
    pub armed: bool,
    rearm: bool,
    state: String,
    previous: Option<Sample>,
    status_at: Option<DateTime<Utc>>,
    history_reversed: bool,
    watch: [Watch; 8],
    intervals: VecDeque<i64>,
    active: Option<Active>,
    restore: Option<Restore>,
    restore_incomplete: bool,
    captures: VecDeque<Capture>,
    auto_dir: Option<PathBuf>,
    pending: Vec<Save>,
    completed: Completions,
    // Unresolved records no longer retained for explicit retry.
    lost_saves: usize,
    failed: HashSet<Uuid>,
    warning: Option<&'static str>,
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
        .unwrap_or_else(|| {
            if b.timestamp < a.timestamp {
                i64::MIN
            } else {
                i64::MAX
            }
        })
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
        "Protection" if s.protection == 0 && s.mode == "Fault" => 1.,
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
// A mixed rule can be completed by the other stream. Use the selected
// watch's observation, not fields copied onto the completing event.
fn describe(signal: &str, w: Watch) -> String {
    let v = w.last.unwrap_or_default();
    let number = |digits: usize| {
        format!("{v:.digits$}")
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned()
    };
    match signal {
        "Current" => format!("电流触发 · {} A", number(3)),
        "Voltage" => format!("电压触发 · {} V", number(3)),
        "Power" => format!("功率触发 · {} W", number(3)),
        "Temperature" => format!("温度触发 · {} °C", number(1)),
        "CurrentSlewRate" => format!("电流变化率触发 · {} A/s", number(3)),
        "SampleGap" => format!("采样间断 · {} ms", v.round()),
        "ConnectionLoss" if v == 1. => "采集连接中断".into(),
        "ConnectionLoss" => "采集连接正常".into(),
        "Output" => format!("输出状态触发 · {}", if v == 1. { "ON" } else { "OFF" }),
        "OperatingMode" => format!(
            "工作模式触发 · {}",
            ["Off", "Cv", "Cc", "Fault"][v as usize]
        ),
        "Protection" if w.fault_without_code => "保护事件 · 波形进入保护模式".into(),
        "Protection" => {
            let name = match v as u32 {
                0 => "无保护",
                1 => "OVP 过压",
                2 => "OCP 过流",
                3 => "OPP 过功率",
                4 => "OTP 过温",
                5 => "RPP 反接保护",
                6 => "UVP 欠压",
                7 => "RCP 反向电流保护",
                _ => return format!("保护事件 · 未知保护码 {v}"),
            };
            format!("保护事件 · {name}")
        }
        _ => "组合触发条件已满足".into(),
    }
}
impl Trigger {
    #[cfg(test)]
    pub fn restore(dir: &Path, legacy: Option<PathBuf>) -> Self {
        Self {
            captures: archive::recent(dir, legacy),
            ..Default::default()
        }
    }
    pub fn restoring(dir: PathBuf, legacy: Option<PathBuf>) -> Self {
        let mut t = Self::default();
        match Restore::start(dir, legacy) {
            Ok(task) => t.restore = Some(task),
            Err(_) => {
                t.restore_incomplete = true;
                t.warning = Some("历史捕获恢复任务未能启动");
            }
        }
        t
    }
    pub fn poll_restore(&mut self) -> Option<archive::RecoveryStats> {
        let task = self.restore.as_ref()?;
        let mut loaded = match task.rx.try_recv() {
            Err(mpsc::TryRecvError::Empty) => return None,
            Err(mpsc::TryRecvError::Disconnected) => {
                self.warning = Some("历史捕获恢复任务意外结束");
                self.restore_incomplete = true;
                self.restore = None;
                return None;
            }
            Ok(data) => data,
        };
        self.restore = None;
        self.restore_incomplete = loaded.stats.incomplete();
        // Live captures (including pending writes) always take precedence.
        // Keep a smaller/zero-row capture even if a larger one didn't fit.
        let before = self.captures.len();
        let mut remaining = MAX_SAMPLES - self.captures.iter().map(|c| c.rows.len()).sum::<usize>();
        for c in loaded.captures {
            if self.captures.len() == MAX_RECORDS {
                break;
            }
            if c.rows.len() <= remaining
                && !self.captures.iter().any(|item| item.meta.id == c.meta.id)
            {
                remaining -= c.rows.len();
                self.captures.push_back(c);
            }
        }
        loaded.stats.loaded = self.captures.len() - before;
        Some(loaded.stats)
    }
    pub fn take_warning(&mut self) -> Option<&'static str> {
        self.warning.take()
    }
    pub fn status(&self, live: bool) -> Value {
        let progress = self
            .active
            .as_ref()
            .map(|c| {
                let elapsed = c.progress_at.min(c.end) - c.meta.triggered_at;
                elapsed.num_nanoseconds().unwrap() as f64
                    / (c.end - c.meta.triggered_at).num_nanoseconds().unwrap() as f64
            })
            .unwrap_or(0.);
        let status = if self.state.is_empty() {
            "未布防"
        } else {
            &self.state
        };
        let status = if self.restore.is_some() {
            format!("{status} · 正在恢复历史档案")
        } else if self.restore_incomplete && self.captures.is_empty() {
            format!("{status} · 历史档案无法恢复，请查看系统日志")
        } else {
            status.to_owned()
        };
        let save_error = if self.lost_saves > 0 {
            Some(format!(
                "{} 条捕获未能保存且已移出保留区，无法重试；请检查磁盘及其余未保存记录",
                self.lost_saves
            ))
        } else {
            (!self.failed.is_empty())
                .then(|| "捕获保存失败，请检查磁盘后手动保存未写入的记录".to_owned())
        };
        json!({"isArmed":self.armed,"isCapturing":self.active.is_some(),"progress":progress,
            "activeCaptureId":self.active.as_ref().map(|c|c.meta.id),"status":status,
            "canArm":live&&!self.armed,"saveError":save_error})
    }
    pub fn list(&self) -> Value {
        Value::Array(self.captures.iter().map(|c| c.meta.view()).collect())
    }
    pub fn rows(&self, id: Uuid) -> Result<&Arc<Vec<Sample>>> {
        self.captures
            .iter()
            .find(|c| c.meta.id == id)
            .map(|c| &c.rows)
            .ok_or(MISSING)
    }
    pub fn page(&self, id: Uuid, cursor: usize, limit: usize) -> Result<data::Page> {
        let rows = self.rows(id)?;
        ensure(cursor <= rows.len())?;
        let end = cursor.saturating_add(limit).min(rows.len());
        Ok(data::Page::Capture {
            capture_id: id,
            next_cursor: end,
            total: rows.len(),
            samples: rows[cursor..end].to_vec(),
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
        if self.pending.len() >= SAVE_SLOTS {
            return Err(BUSY);
        }
        let (tx, rx) = oneshot::channel();
        match Save::start(c, &self.completed.tx, dir, Some(tx)) {
            Ok(save) => self.pending.push(save),
            Err(e) => {
                self.mark_failed(id);
                return Err(e);
            }
        }
        Ok((session, Some(rx)))
    }
    fn mark_failed(&mut self, id: Uuid) {
        if self.captures.iter().any(|c| c.meta.id == id) {
            self.failed.insert(id);
        } else {
            self.lost_saves = self.lost_saves.saturating_add(1);
        }
        self.warning = Some("捕获保存失败，未自动重试，请检查磁盘");
    }
    // The retention ring doubles as our bounded queue. Never copy sample
    // vectors into a second backlog. Oldest unsaved first, excluding both
    // active and failed jobs. Only an explicit manual request retries a failure.
    fn promote(&mut self) {
        while self.pending.len() < SAVE_SLOTS {
            let Some(dir) = &self.auto_dir else { break };
            let Some(c) = self.captures.iter().rev().find(|c| {
                c.meta.configuration.auto_save
                    && !c.saved
                    && !self.failed.contains(&c.meta.id)
                    && !self.pending.iter().any(|s| s.id == c.meta.id)
            }) else {
                break;
            };
            match Save::start(c, &self.completed.tx, dir, None) {
                Ok(save) => self.pending.push(save),
                Err(_) => self.mark_failed(c.meta.id),
            }
        }
    }
    fn collect(&mut self, (id, published): Publication) {
        let i = self
            .pending
            .iter()
            .position(|p| p.id == id)
            .expect("unknown publication");
        let Save { notify, .. } = self.pending.swap_remove(i);
        let result = match published {
            Ok(name) => {
                if let Some(c) = self.captures.iter_mut().find(|c| c.meta.id == id) {
                    c.meta.csv_file_name = name;
                    c.saved = true;
                }
                self.failed.remove(&id);
                Ok(())
            }
            _ => {
                self.mark_failed(id);
                Err(SAVE_FAILED)
            }
        };
        if let Some(tx) = notify {
            let _ = tx.send(result);
        }
    }
    pub fn poll_saves(&mut self) {
        let before = self.pending.len();
        while !self.pending.is_empty()
            && let Ok(done) = self.completed.rx.try_recv()
        {
            self.collect(done);
        }
        if self.pending.len() < before {
            self.promote();
        }
    }
    pub fn saving(&self) -> bool {
        !self.pending.is_empty()
    }
    // Count unresolved records, not attempts. A successful explicit retry
    // resolves its failure; eviction alone never erases a failure.
    pub fn flush(&mut self) -> usize {
        self.restore = None;
        self.promote();
        while !self.pending.is_empty() {
            let done = self.completed.rx.recv().expect("owner retains sender");
            self.collect(done);
            self.promote();
        }
        self.lost_saves.saturating_add(self.failed.len())
    }
    pub fn arm(&mut self, r: &Rules, h: &History) {
        self.armed = true;
        self.state = "已布防 · 等待触发".into();
        self.previous = h.samples.back().copied();
        self.status_at = None;
        self.history_reversed = h.has_reversed_time();
        self.rearm = false;
        self.watch = Default::default();
        self.intervals.clear();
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
    // Called only on a confirmed clock reset, alongside a new History epoch.
    // A single out-of-order sample must not clear a latch or a dwell timer.
    pub fn rebase(&mut self, dir: &Path) {
        self.finish(dir, Some("本机时间基准变化，触发后窗口中断"));
        self.previous = None;
        self.status_at = None;
        self.history_reversed = false;
        self.intervals.clear();
        self.watch = Default::default();
        self.rearm = false;
        if self.armed {
            self.state = "时间基准已重建 · 已重新布防".into();
        }
    }
    // A meter event may start a capture before the first waveform. There
    // is no sample to drive Silence in that case; never synthesize one.
    pub fn poll_deadline(&mut self, now: DateTime<Utc>, dir: &Path) {
        if self.previous.is_none()
            && let Some(c) = &mut self.active
        {
            c.progress_at = c.progress_at.max(now);
            if now >= c.end {
                self.finish(dir, Some("触发后窗口未收到真实波形样本"));
            }
        }
    }
    pub fn stop(&mut self, dir: &Path) {
        self.stop_with_reason(dir, "用户停止监听");
    }
    pub fn stop_with_reason(&mut self, dir: &Path, reason: &str) {
        if !self.armed && self.active.is_none() {
            return;
        }
        let reason = match reason.trim() {
            "" => "采集在触发后窗口完成前结束",
            "采样中断" => "采样中断，未收到完整触发后窗口",
            other => other,
        };
        let partial = self.active.is_some();
        self.finish(dir, Some(reason));
        self.armed = false;
        self.rearm = false;
        self.state = if partial {
            "监听已停止 · 保留部分捕获"
        } else {
            reason
        }
        .into();
    }
    fn finish(&mut self, dir: &Path, why: Option<&str>) {
        let Some(mut active) = self.active.take() else {
            return;
        };
        if let Some(reason) = why {
            active.note(reason);
        }
        let Active {
            mut meta,
            rows,
            gap,
            invalid_time,
            ..
        } = active;
        meta.post_trigger_complete = !gap && !invalid_time && why.is_none();
        meta.completed_at = Some(
            rows.last()
                .map_or(meta.triggered_at, |s| s.timestamp.max(meta.triggered_at)),
        );
        meta.sample_count = rows.len();
        self.armed = !meta.configuration.single_shot;
        self.rearm = self.armed;
        let complete = meta.pre_trigger_complete
            && meta.post_trigger_complete
            && meta.incomplete_reason.is_none();
        self.state = match (self.armed, complete) {
            (false, true) => "单次捕获完成 · 监听已停止",
            (false, false) => "部分捕获已保全 · 监听已停止",
            (true, true) => "捕获完成 · 等待条件解除后重新布防",
            (true, false) => "部分捕获已保全 · 等待重新布防",
        }
        .into();
        let capture = Capture {
            meta,
            rows: Arc::new(rows),
            saved: false,
        };
        if capture.meta.configuration.auto_save {
            self.auto_dir.get_or_insert_with(|| dir.to_owned());
        }
        self.captures.push_front(capture);
        while self.captures.len() > MAX_RECORDS
            || self.captures.iter().map(|c| c.rows.len()).sum::<usize>() > MAX_SAMPLES
        {
            if let Some(c) = self.captures.pop_back() {
                let failed = self.failed.remove(&c.meta.id);
                // An in-flight retry owns the final outcome even if its
                // prior failure was already registered in the ring.
                if (failed || c.meta.configuration.auto_save)
                    && !c.saved
                    && !self.pending.iter().any(|p| p.id == c.meta.id)
                {
                    self.lost_saves = self.lost_saves.saturating_add(1);
                    self.warning = Some("捕获超出保留容量，较早的未保存记录已被覆盖");
                }
            }
        }
        self.promote();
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
        let now = s.timestamp;
        let gap = self.previous.as_ref().map_or(0, |p| interval(p, &s));
        if event == Event::Status {
            if self.status_at.is_some_and(|at| now <= at)
                || !r
                    .conditions
                    .iter()
                    .any(|c| c.enabled && status_signal(&c.signal))
            {
                return;
            }
            self.status_at = Some(now);
        }
        if event == Event::Silence {
            if self.previous.is_none() || gap <= 0 {
                return;
            }
            let limit = self.gap_limit();
            if let Some(c) = &mut self.active {
                c.progress_at = c.progress_at.max(now);
                if now >= c.end && gap > limit {
                    c.note("触发后窗口未收到完整的真实遥测样本");
                    self.finish(ctx.dir, Some("触发后窗口采样中断，部分数据已保全"));
                }
                return;
            }
        }
        let mut interrupted = false;
        let mut slew = 0.;
        if event == Event::Sample {
            // History also receives rejected timestamps; never let one move
            // the baseline used for subsequent durations or slopes backwards.
            if let Some(previous) = self.previous {
                if gap <= 0 {
                    self.history_reversed |= gap < 0;
                    if let Some(c) = &mut self.active
                        && !c.invalid_time
                    {
                        c.invalid_time = true;
                        c.note("采样时间戳重复或倒退");
                    }
                    return;
                }
                // ObserveSample tests continuity BEFORE enqueueing. The managed
                // CurrentSlewRate reads the updated median AFTER enqueueing.
                interrupted = gap > self.gap_limit();
                if self.intervals.len() == 128 {
                    self.intervals.pop_front();
                }
                self.intervals.push_back(gap);
                if r.conditions
                    .iter()
                    .any(|c| c.enabled && c.signal == "CurrentSlewRate")
                    && gap <= self.gap_limit()
                {
                    slew = (s.current - previous.current) / (gap as f64 / 1e9);
                }
            }
            // A first wave strictly beyond the window can race the timer.
            // Keep the inclusive endpoint, but never report an empty post
            // window as complete merely because there is no prior gap.
            if self.previous.is_none()
                && let Some(c) = &mut self.active
                && now > c.end
            {
                c.gap = true;
                c.note("触发后窗口未收到真实波形样本");
            }
            self.previous = Some(s);
        }
        let gap_ms = gap.max(0) as f64 / MS as f64;
        let (hit, first, future) = self.update_watches(&ctx, s, event, gap_ms, interrupted, slew);
        // Refresh every watch through the closing point, but never use that
        // point to start another capture or clear the new rearm latch.
        if let Some(c) = &mut self.active {
            if event == Event::Lost {
                self.stop_with_reason(ctx.dir, "连接中断");
            } else if event == Event::Sample && now > c.meta.triggered_at {
                c.progress_at = c.progress_at.max(now);
                if interrupted && !c.gap {
                    c.gap = true;
                    c.note(&format!("触发后存在 {} ms 采样间断", gap_ms.round()));
                }
                if now <= c.end && c.rows.last().is_none_or(|last| last.timestamp < now) {
                    if c.rows.len() >= MAX_SAMPLES {
                        self.finish(ctx.dir, Some("捕获已达到样本内存上限"));
                        return;
                    }
                    c.rows.push(s);
                }
                if now >= c.end {
                    self.finish(ctx.dir, None);
                }
            }
            return;
        }
        let triggered = !self.rearm && hit && first.is_some();
        if self.rearm {
            if !hit && !future {
                self.rearm = false;
                self.state = "已重新布防 · 等待下一次触发".into();
            }
        } else if hit && let Some(i) = first {
            self.start(&ctx, s, event, i);
        }
        if event == Event::Lost {
            self.armed = false;
            self.rearm = false;
            self.state = if triggered {
                "连接中断 · 已保全故障前波形"
            } else {
                "采集结束 · 监听已停止"
            }
            .into();
        }
    }
    fn update_watches(
        &mut self,
        ctx: &Context<'_>,
        s: Sample,
        event: Event,
        gap_ms: f64,
        interrupted: bool,
        slew: f64,
    ) -> (bool, Option<usize>, bool) {
        let r = ctx.rules;
        let now = s.timestamp;
        let mut all = true;
        let mut any = false;
        let mut first = None;
        let mut future = false;
        for (i, c) in r.conditions.iter().enumerate().filter(|(_, c)| c.enabled) {
            let w = &mut self.watch[i];
            let status = status_signal(&c.signal);
            let update = match event {
                Event::Lost | Event::Status => status,
                Event::Silence => c.signal == "SampleGap",
                Event::Sample => {
                    !status
                        || (ctx.source != "hardware" && self.status_at.is_none_or(|at| now > at))
                }
            };
            let newer = w.observed.is_some_and(|t| t > now);
            future |= newer;
            if update && !newer {
                if interrupted && c.signal != "SampleGap" && c.duration_milliseconds > 0 {
                    w.since = None;
                }
                let v = value(&c.signal, s, gap_ms, slew, event == Event::Lost);
                w.satisfied = w.matches(c, v, now);
                w.observed = Some(now);
                w.fault_without_code = s.protection == 0 && s.mode == "Fault";
            }
            if w.satisfied && !newer {
                any = true;
                if event != Event::Silence || c.signal == "SampleGap" {
                    first.get_or_insert(i);
                }
            } else {
                all = false;
            }
        }
        let hit = if r.match_mode == "Any" { any } else { all };
        (hit, first, future)
    }
    fn start(&mut self, ctx: &Context<'_>, s: Sample, event: Event, selected: usize) {
        let r = ctx.rules;
        let at = s.timestamp;
        // TimeSpan.FromSeconds truncates fractional ticks.
        let window = |seconds: f64| TimeDelta::nanoseconds((seconds * 1e7) as i64 * 100);
        let start = at - window(r.pre_trigger_seconds);
        let end = at + window(r.post_trigger_seconds);
        let history = &ctx.history.samples;
        let mut rows: Vec<_> = if self.history_reversed {
            // SnapshotWindow preserves arrival order for ties after a clock reversal.
            let mut window: Vec<_> = history
                .iter()
                .filter(|s| (start..=at).contains(&s.timestamp))
                .copied()
                .collect();
            window.sort_by_key(|s| s.timestamp);
            window
        } else {
            let lo = history.partition_point(|s| s.timestamp < start);
            let hi = history.partition_point(|s| s.timestamp <= at);
            history.range(lo..hi).copied().collect()
        };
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
        let has_gap = rows.last().is_some_and(|s| {
            (at - s.timestamp).num_nanoseconds().unwrap_or(i64::MAX) > gap_limit.max(500 * MS)
        }) || rows
            .windows(2)
            .any(|w| !(1..=gap_limit).contains(&interval(&w[0], &w[1])));
        let pre = start == at
            || (!has_gap
                && rows.first().is_some_and(|s| {
                    s.timestamp <= start + TimeDelta::nanoseconds(dt.saturating_mul(2).max(20 * MS))
                }));
        let incomplete = if pre {
            None
        } else if has_gap {
            Some("预触发窗口存在采样间断".into())
        } else {
            Some("预触发窗口历史不足".into())
        };
        let signal = &r.conditions[selected].signal;
        let meta = Metadata {
            id: Uuid::new_v4(),
            session_id: ctx.session.into(),
            source_kind: ctx.source.into(),
            triggered_at: at,
            reason: describe(signal, self.watch[selected]),
            configuration: r.clone(),
            trigger_index: rows.len().saturating_sub(1),
            pre_trigger_complete: pre,
            post_trigger_complete: false,
            completed_at: None,
            csv_file_name: None,
            sample_count: 0,
            incomplete_reason: incomplete,
        };
        let mut active = Active {
            meta,
            end,
            rows,
            gap: false,
            invalid_time: false,
            progress_at: at,
        };
        if signal == "SampleGap" {
            active.note("触发时检测到采样间断，捕获按真实可用样本保全");
        }
        self.active = Some(active);
        self.state = "触发后采集中".into();
        if end == at {
            self.finish(ctx.dir, None);
        } else if event == Event::Lost {
            self.finish(ctx.dir, Some("连接中断"));
        } else if event == Event::Silence {
            self.finish(ctx.dir, Some("采样中断后未收到后续真实样本"));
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
    fn saturated_auto_saves_drain_on_exit_including_the_last_partial_capture() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.auto_save = true;
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        let dir = std::env::temp_dir().join(format!("pss-backlog-{}", id()));
        // No polls between triggers. Even finished threads still occupy slots
        // until their results have been collected by the device owner.
        for i in 0..8 {
            t.arm(&r, &h);
            observe(&mut t, &mut h, &r, &dir, Event::Sample, i * 20, 3.);
        }
        assert_eq!(t.pending.len(), SAVE_SLOTS);
        assert_eq!(t.captures.len(), 8);
        assert!(t.failed.is_empty());
        r.post_trigger_seconds = 5.;
        t.arm(&r, &h);
        observe(&mut t, &mut h, &r, &dir, Event::Sample, 160, 3.);
        t.stop_with_reason(&dir, "应用关闭");
        let last = t.captures[0].meta.id;
        assert_eq!(t.flush(), 0);
        assert!(t.captures.iter().all(|c| c.saved));
        assert!(t.pending.is_empty() && t.failed.is_empty());
        let loaded = archive::recent(&dir, None);
        assert_eq!(loaded.len(), 9);
        assert_eq!(loaded[0].meta.id, last);
        assert_eq!(
            loaded[0].meta.incomplete_reason.as_deref(),
            Some("应用关闭")
        );
        assert!(!loaded[0].meta.post_trigger_complete);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 18);
    }
    #[test]
    fn shutdown_reports_failed_partial_capture() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.auto_save = true;
        let blocked = std::env::temp_dir().join(format!("pss-shutdown-{}", id()));
        std::fs::write(&blocked, b"not a directory").unwrap();
        t.arm(&r, &h);
        observe(&mut t, &mut h, &r, &blocked, Event::Sample, 0, 3.);
        t.stop_with_reason(&blocked, "应用关闭");
        assert_eq!(t.flush(), 1);
        assert_eq!(t.flush(), 1);
        assert!(!t.captures[0].meta.post_trigger_complete);
        assert!(t.status(false)["saveError"].is_string());
    }
    #[test]
    fn shutdown_drains_second_slot_while_first_publisher_is_blocked() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.auto_save = true;
        r.post_trigger_seconds = 0.;
        let dir = std::env::temp_dir().join(format!("pss-slow-{}", id()));
        // Hold the first slot until both real archives (one queued) have
        // published their visibility markers. No dependence on disk speed.
        let slow = Uuid::new_v4();
        t.pending.push(Save {
            id: slow,
            notify: None,
        });
        for ms in [0, 10] {
            t.arm(&r, &h);
            observe(&mut t, &mut h, &r, &dir, Event::Sample, ms, 3.);
        }
        assert_eq!(t.pending.len(), SAVE_SLOTS);
        let tx = t.completed.tx.clone();
        let worker = std::thread::spawn(move || t.flush());
        let until = Instant::now() + Duration::from_secs(10);
        let mut published = 0;
        while Instant::now() < until {
            published = std::fs::read_dir(&dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|entry| entry.path().extension().is_some_and(|e| e == "json"))
                .count();
            if published == 2 {
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        tx.send((slow, Ok(None))).unwrap();
        assert_eq!(worker.join().unwrap(), 0);
        assert_eq!(published, 2);
    }
    #[test]
    fn overflow_and_drain_failures_count_once_each_across_repeated_flushes() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        r.auto_save = true;
        let blocked = std::env::temp_dir().join(format!("pss-overflow-{}", id()));
        std::fs::write(&blocked, b"not a directory").unwrap();
        let count = MAX_RECORDS + SAVE_SLOTS + 1;
        for ms in 0..count {
            t.arm(&r, &h);
            observe(&mut t, &mut h, &r, &blocked, Event::Sample, ms as i64, 3.);
        }
        // Two in-flight writes have been evicted, plus one waiting record.
        // Only the latter has a known outcome before collecting publications.
        assert_eq!(t.lost_saves, 1);
        assert_eq!(t.flush(), count);
        assert_eq!(t.lost_saves, SAVE_SLOTS + 1);
        assert_eq!(t.failed.len(), MAX_RECORDS);
        assert_eq!(t.flush(), count);
        // Evict a previously failed record with an opted-out capture.
        r.auto_save = false;
        t.arm(&r, &h);
        observe(
            &mut t,
            &mut h,
            &r,
            &blocked,
            Event::Sample,
            count as i64,
            3.,
        );
        assert_eq!(t.lost_saves, SAVE_SLOTS + 2);
        assert_eq!(t.flush(), count);
    }
    #[test]
    fn evicted_pending_failure_remains_visible_and_shared_rows_survive() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        let dir = Path::new(".");
        t.arm(&r, &h);
        observe(&mut t, &mut h, &r, dir, Event::Sample, 0, 3.);
        let key = t.captures[0].meta.id;
        let snapshot = Arc::clone(t.rows(key).unwrap());
        assert!(Arc::ptr_eq(&snapshot, &t.captures[0].rows));
        let data::Page::Capture {
            samples,
            total,
            next_cursor,
            ..
        } = t.page(key, 0, 1).unwrap()
        else {
            panic!()
        };
        assert_eq!((total, next_cursor), (1, 1));
        assert_eq!(samples, *snapshot);
        // Simulate an explicit retry after an earlier failed attempt.
        t.mark_failed(key);
        t.pending.push(Save {
            id: key,
            notify: None,
        });
        for ms in 1..=MAX_RECORDS {
            t.arm(&r, &h);
            observe(&mut t, &mut h, &r, dir, Event::Sample, ms as i64, 3.);
        }
        assert!(matches!(t.rows(key), Err(MISSING)));
        assert!(matches!(t.page(key, 0, 1), Err(MISSING)));
        assert_eq!(snapshot[0], h.samples[0]);
        assert_eq!(t.lost_saves, 0);
        t.completed.tx.send((key, Err(SAVE_FAILED))).unwrap();
        t.poll_saves();
        assert!(t.failed.is_empty());
        assert_eq!(t.flush(), 1);
        assert!(
            t.status(false)["saveError"]
                .as_str()
                .unwrap()
                .contains("无法重试")
        );
    }
    #[test]
    fn pending_auto_saves_progress_without_shutdown_and_exclude_opt_out() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        let dir = std::env::temp_dir().join(format!("pss-progress-{}", id()));
        for i in 0..12 {
            r.auto_save = i != 4;
            t.arm(&r, &h);
            observe(&mut t, &mut h, &r, &dir, Event::Sample, i * 20, 3.);
        }
        let timeout = Instant::now() + Duration::from_secs(10);
        while !t.pending.is_empty() {
            assert!(Instant::now() < timeout);
            t.poll_saves();
            assert!(t.pending.len() <= SAVE_SLOTS);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(
            t.captures
                .iter()
                .all(|c| c.saved == c.meta.configuration.auto_save)
        );
        t.flush();
        assert_eq!(archive::recent(&dir, None).len(), 11);
    }
    #[test]
    fn failed_automatic_publication_needs_explicit_retry_even_after_rearm() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.auto_save = true;
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        let dir = std::env::temp_dir().join(format!("pss-auto-failure-{}", id()));
        std::fs::write(&dir, b"not a directory").unwrap();
        t.arm(&r, &h);
        observe(&mut t, &mut h, &r, &dir, Event::Sample, 0, 3.);
        assert_eq!(t.flush(), 1);
        let capture_id = t.captures[0].meta.id;
        let good = std::env::temp_dir().join(format!("pss-retry-{}", id()));
        t.auto_dir = Some(good.clone());
        t.arm(&r, &h);
        assert!(t.status(true)["saveError"].is_string());
        assert_eq!(t.flush(), 1);
        assert!(!good.exists());
        assert_eq!(std::fs::read(dir).unwrap(), b"not a directory");
        let rx = t.save(capture_id, &good).unwrap().1.unwrap();
        assert_eq!(t.flush(), 0);
        assert!(rx.blocking_recv().unwrap().is_ok());
        assert!(t.status(true)["saveError"].is_null());
        assert!(t.captures[0].saved);
    }
    #[test]
    fn background_restore_keeps_live_captures_and_drops_stale_or_excess_rows() {
        let mut t = Trigger::default();
        let (tx, rx) = mpsc::sync_channel(1);
        let cancel = Arc::new(AtomicBool::new(false));
        t.restore = Some(Restore {
            cancel: cancel.clone(),
            rx,
        });
        assert!(t.poll_restore().is_none());
        assert!(
            t.status(false)["status"]
                .as_str()
                .unwrap()
                .contains("正在恢复历史档案")
        );
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        t.arm(&r, &h);
        observe(&mut t, &mut h, &r, Path::new("."), Event::Sample, 0, 3.);
        let live = t.captures[0].clone();
        let mut old = live.clone();
        old.saved = true;
        let mut loaded = VecDeque::from([old.clone()]);
        for _ in 0..MAX_RECORDS {
            old.meta.id = Uuid::new_v4();
            loaded.push_back(old.clone());
        }
        tx.send(archive::Recovery {
            captures: loaded,
            stats: Default::default(),
        })
        .unwrap();
        assert_eq!(t.poll_restore().unwrap().loaded, MAX_RECORDS - 1);
        assert_eq!(t.captures.len(), MAX_RECORDS);
        assert_eq!(t.captures[0].meta.id, live.meta.id);
        assert!(!t.captures[0].saved);
        assert!(cancel.load(Ordering::Relaxed));
        let (tx, rx) = mpsc::sync_channel(1);
        let cancel = Arc::new(AtomicBool::new(false));
        t.restore = Some(Restore {
            cancel: cancel.clone(),
            rx,
        });
        t.flush();
        assert!(cancel.load(Ordering::Relaxed));
        assert!(tx.send(archive::Recovery::default()).is_err());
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
        assert!(t.status(false)["saveError"].is_null());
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
                assert!(t.status(false)["saveError"].is_string());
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
            assert_eq!(
                c.meta.reason,
                if event == Event::Lost {
                    "采集连接中断"
                } else {
                    "采样间断 · 150 ms"
                }
            );
            let why = c.meta.incomplete_reason.as_deref().unwrap();
            assert!(why.contains("历史不足"));
            assert!(why.contains(if event == Event::Lost {
                "连接中断"
            } else {
                "未收到后续真实样本"
            }));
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
    fn continuous_edges_use_the_closing_sample_without_reentry() {
        for (comparison, baseline, hit) in [
            ("Changed", 1., 3.),
            ("RisingEdge", 1., 3.),
            ("FallingEdge", 3., 1.),
        ] {
            let mut t = Trigger::default();
            let mut h = History::default();
            let mut r = rules("Current", 2.);
            r.pre_trigger_seconds = 0.;
            r.single_shot = false;
            r.conditions[0].comparison = comparison.into();
            t.arm(&r, &h);
            for (i, v) in [baseline, hit, hit, baseline, baseline, hit, baseline, hit]
                .into_iter()
                .enumerate()
            {
                observe(
                    &mut t,
                    &mut h,
                    &r,
                    Path::new("."),
                    Event::Sample,
                    i as i64 * 20,
                    v,
                );
                match i {
                    2 => assert_eq!(t.status(true)["progress"], 0.5),
                    3 => {
                        assert_eq!(t.watch[0].last, Some(baseline));
                        assert_eq!(
                            t.status(true)["status"],
                            "捕获完成 · 等待条件解除后重新布防"
                        );
                    }
                    4 => assert_eq!(t.status(true)["status"], "已重新布防 · 等待下一次触发"),
                    _ => (),
                }
            }
            assert_eq!(t.captures.len(), 2);
            assert_eq!(t.captures[0].rows[0], h.samples[5]);
            assert_eq!(t.captures[1].rows.len(), 3);
        }
    }
    #[test]
    fn rejected_times_do_not_move_baseline_or_overwrite_partial_reasons() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.post_trigger_seconds = 1.;
        t.arm(&r, &h);
        let dir = Path::new(".");
        for at in [0, 10, 20, 20, 1, 9, 120] {
            observe(&mut t, &mut h, &r, dir, Event::Sample, at, 3.);
        }
        assert_eq!(t.intervals, [10 * MS, 10 * MS, 100 * MS]);
        observe(&mut t, &mut h, &r, dir, Event::Lost, 130, 0.);
        t.stop(dir);
        let c = &t.captures[0];
        assert_eq!(c.rows.len(), 4);
        assert_eq!(
            c.meta.incomplete_reason.as_deref(),
            Some("预触发窗口历史不足；采样时间戳重复或倒退；触发后存在 100 ms 采样间断；连接中断")
        );
        assert!(!t.armed && !c.meta.post_trigger_complete);
        assert_eq!(t.status(false)["status"], "监听已停止 · 保留部分捕获");
    }
    #[test]
    fn meter_dedup_and_mixed_rule_use_actual_observation() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Protection", 0.);
        r.conditions.push(rules("Current", 2.).conditions.remove(0));
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        r.single_shot = false;
        t.arm(&r, &h);
        for (ms, event, protection) in [
            (100, Event::Status, 2),
            (100, Event::Status, 0),
            (90, Event::Status, 0),
            (80, Event::Sample, 0),
            (110, Event::Sample, 0),
            (120, Event::Sample, 0),
        ] {
            let s = Sample {
                current: 3.,
                protection,
                timestamp: DateTime::from_timestamp_millis(ms).unwrap(),
                ..Sample::blank()
            };
            t.observe(
                Context {
                    rules: &r,
                    history: &h,
                    session: "test",
                    source: "hardware",
                    dir: Path::new("."),
                },
                s,
                event,
            );
            if event == Event::Sample {
                h.push(s);
            }
        }
        assert_eq!(t.captures.len(), 1);
        assert_eq!(t.captures[0].meta.reason, "保护事件 · OCP 过流");
        assert_eq!(t.captures[0].rows.as_slice(), &[h.samples[1]]);
        assert!(t.rearm);
    }
    #[test]
    fn slew_uses_updated_upper_median_but_dwell_uses_prior_limit() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("CurrentSlewRate", 5.);
        r.conditions[0].duration_milliseconds = 100;
        r.pre_trigger_seconds = 0.;
        r.post_trigger_seconds = 0.;
        t.arm(&r, &h);
        for (at, v) in [(0, 0.), (10, 1.), (110, 2.)] {
            observe(&mut t, &mut h, &r, Path::new("."), Event::Sample, at, v);
        }
        assert_eq!(t.gap_limit(), 350 * MS);
        assert_eq!(t.watch[0].last, Some(10.));
        assert_eq!(t.watch[0].since, Some(h.samples[2].timestamp));
        assert!(t.captures.is_empty());
        observe(&mut t, &mut h, &r, Path::new("."), Event::Sample, 210, 3.);
        assert_eq!(t.captures[0].meta.reason, "电流变化率触发 · 10 A/s");
        assert_eq!(t.status(true)["status"], "单次捕获完成 · 监听已停止");
    }
    #[test]
    fn silence_without_baseline_and_active_timeout_never_append_points() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.pre_trigger_seconds = 0.;
        let dir = Path::new(".");
        t.arm(&r, &h);
        observe(&mut t, &mut h, &r, dir, Event::Silence, 0, 4.);
        assert!(t.active.is_none());
        observe(&mut t, &mut h, &r, dir, Event::Sample, 10, 3.);
        observe(&mut t, &mut h, &r, dir, Event::Silence, 110, 3.);
        assert!(t.active.is_some());
        observe(&mut t, &mut h, &r, dir, Event::Silence, 111, 3.);
        assert_eq!(t.captures[0].rows.len(), 1);
        assert!(
            t.captures[0]
                .meta
                .incomplete_reason
                .as_ref()
                .unwrap()
                .contains("未收到完整的真实遥测样本")
        );
        assert_eq!(t.status(true)["status"], "部分捕获已保全 · 监听已停止");
    }
    #[test]
    fn status_only_deadline_preserves_empty_capture_without_fabricating_samples() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Temperature", 20.);
        r.auto_save = true;
        r.pre_trigger_seconds = 0.;
        let dir = std::env::temp_dir().join(format!("pss-no-wave-{}", id()));
        t.arm(&r, &h);
        observe(&mut t, &mut h, &r, &dir, Event::Status, 10, 0.);
        let at = t.active.as_ref().unwrap().meta.triggered_at;
        t.poll_deadline(at + TimeDelta::milliseconds(20), &dir);
        assert_eq!(t.status(true)["progress"], 0.5);
        observe(&mut t, &mut h, &r, &dir, Event::Status, 50, 0.);
        t.poll_deadline(at + TimeDelta::milliseconds(40), &dir);
        t.poll_deadline(at + TimeDelta::seconds(1), &dir);
        assert!(!t.armed && t.active.is_none() && h.samples.is_empty());
        assert_eq!(t.flush(), 0);
        let loaded = archive::recent(&dir, None);
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].rows.is_empty());
        assert!(!loaded[0].meta.post_trigger_complete);
        assert_eq!(
            loaded[0].meta.incomplete_reason.as_deref(),
            Some("触发后窗口未收到真实波形样本")
        );
    }
    #[test]
    fn first_wave_at_deadline_counts_but_late_first_wave_does_not() {
        for ms in [50, 51] {
            let mut t = Trigger::default();
            let mut h = History::default();
            let r = rules("Temperature", 20.);
            let dir = Path::new(".");
            t.arm(&r, &h);
            observe(&mut t, &mut h, &r, dir, Event::Status, 10, 0.);
            observe(&mut t, &mut h, &r, dir, Event::Sample, ms, 0.);
            assert_eq!(t.captures[0].meta.post_trigger_complete, ms == 50);
            assert_eq!(t.captures[0].rows.len(), usize::from(ms == 50));
        }
    }
    #[test]
    fn confirmed_clock_reset_preserves_active_capture_and_only_rearms_continuous() {
        for single in [true, false] {
            let mut t = Trigger::default();
            let mut h = History::default();
            let mut r = rules("Temperature", 20.);
            r.single_shot = single;
            let dir = Path::new(".");
            t.arm(&r, &h);
            observe(&mut t, &mut h, &r, dir, Event::Sample, 1000, 1.);
            observe(&mut t, &mut h, &r, dir, Event::Sample, 1010, 1.);
            observe(&mut t, &mut h, &r, dir, Event::Status, 1020, 1.);
            t.rebase(dir);
            assert_eq!(t.armed, !single);
            assert!(!t.rearm && t.active.is_none());
            assert!(t.previous.is_none() && t.status_at.is_none() && t.intervals.is_empty());
            assert!(t.watch.iter().all(|w| w.last.is_none()
                && w.observed.is_none()
                && w.since.is_none()
                && !w.satisfied));
            assert_eq!(t.captures[0].rows.len(), 2);
            assert!(!t.captures[0].meta.post_trigger_complete);
            assert!(
                t.captures[0]
                    .meta
                    .incomplete_reason
                    .as_ref()
                    .unwrap()
                    .contains("时间基准")
            );
            h = History::default();
            observe(&mut t, &mut h, &r, dir, Event::Status, 10, 1.);
            assert_eq!(t.active.is_some(), !single);
            assert_eq!(t.captures.len(), 1);
        }
    }
    #[test]
    fn clock_reset_does_not_invent_an_edge_or_restart_completed_single_shot() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Current", 2.);
        r.conditions[0].comparison = "RisingEdge".into();
        r.post_trigger_seconds = 0.;
        let dir = Path::new(".");
        t.arm(&r, &h);
        observe(&mut t, &mut h, &r, dir, Event::Sample, 1000, 1.);
        t.rebase(dir);
        h = History::default();
        observe(&mut t, &mut h, &r, dir, Event::Sample, 10, 3.);
        assert!(t.captures.is_empty() && t.armed);
        observe(&mut t, &mut h, &r, dir, Event::Sample, 20, 1.);
        observe(&mut t, &mut h, &r, dir, Event::Sample, 30, 3.);
        assert_eq!(t.captures.len(), 1);
        t.rebase(dir);
        assert!(!t.armed);
    }
    #[test]
    fn status_only_capture_stops_with_custom_reason_and_no_waveform() {
        let mut t = Trigger::default();
        let mut h = History::default();
        let mut r = rules("Temperature", 20.);
        r.single_shot = false;
        t.arm(&r, &h);
        let dir = Path::new(".");
        observe(&mut t, &mut h, &r, dir, Event::Status, 10, 0.);
        observe(&mut t, &mut h, &r, dir, Event::Status, 110, 0.);
        assert_eq!(t.status(true)["progress"], 0.);
        t.stop_with_reason(dir, "切换回放");
        let c = &t.captures[0];
        assert!(c.rows.is_empty());
        assert_eq!(c.meta.reason, "温度触发 · 26 °C");
        assert_eq!(c.meta.trigger_index, 0);
        assert_eq!(c.meta.completed_at, Some(c.meta.triggered_at));
        assert_eq!(
            c.meta.incomplete_reason.as_deref(),
            Some("预触发窗口历史不足；切换回放")
        );
        assert!(!t.armed && !t.rearm);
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
