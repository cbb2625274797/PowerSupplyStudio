use super::*;
use config::{Config, Sim};
use data::{Recorder, Replay};
use http::Call;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
const HARDWARE_DISABLED: Error = Error(409, "hardware_disabled");
const LOG_CAPACITY: usize = 1000;
const LOG_PAGE: usize = 100;
pub enum Reply {
    Json(Value),
    Page(data::Page),
    Block(wave::Block),
    Pending(Value, trigger::Confirmation),
    Discovery(tokio::sync::oneshot::Receiver<Result<Value>>),
}
impl Reply {
    pub fn into_json(self) -> Result<Value> {
        match self {
            Self::Json(v) => Ok(v),
            _ => Err(INVALID),
        }
    }
}
const REFUSED: Error = Error(409, "not_controllable");
const SCAN_FAILED: Error = Error(409, "operation_unconfirmed");
struct Scan {
    startup: bool,
    stop: Option<DiscoveryReply>,
    cancel: Arc<AtomicBool>,
    worker: std::thread::JoinHandle<Result<Vec<sdk::Device>>>,
}
// A manual POST keeps its own completion and absolute HTTP deadline. The
// owner loop stays free to serve state reads; only it may install a new handle.
struct DiscoveryReply {
    tx: tokio::sync::oneshot::Sender<Result<Value>>,
    expires: Instant,
}
struct Opening {
    worker: std::thread::JoinHandle<Result<sdk::Session>>,
    reply: Option<DiscoveryReply>,
}
pub struct Engine {
    pub interlock: http::Interlock,
    root: PathBuf,
    offline: bool,
    pub recordings: data::Recordings,
    next_silence: Instant,
    cfg: Config,
    logs: VecDeque<Value>,
    log_cursor: u64,
    session: String,
    sim: Option<Sim>,
    device: Option<sdk::Session>,
    devices: Vec<sdk::Device>,
    scanning: Option<Scan>,
    opening: Option<Opening>,
    last_poll: Instant,
    replay: Option<Replay>,
    recorder: Option<Recorder>,
    history: History,
    trigger: trigger::Trigger,
    run: Option<automation::Run>,
    status: &'static str,
    events: VecDeque<Value>,
}
fn only(q: &HashMap<String, String>, keys: &[&str]) -> Result<()> {
    ensure(q.keys().all(|k| keys.contains(&k.as_str())))
}
fn integer(
    q: &HashMap<String, String>,
    key: &str,
    default: u64,
    min: u64,
    max: u64,
) -> Result<u64> {
    let n = match q.get(key) {
        None => default,
        Some(s) => s.parse().map_err(|_| INVALID)?,
    };
    ensure((min..=max).contains(&n))?;
    Ok(n)
}
pub(crate) fn group(s: &str) -> Result<usize> {
    ensure(s.len() == 1 && s.as_bytes()[0].is_ascii_digit())?;
    Ok((s.as_bytes()[0] - b'0') as usize)
}
// Keep the normal instrument precision without rounding a real setting away
// (e.g. a small OCP threshold). Rust's shortest form bounds extreme values.
fn sim_value(x: f64, precision: usize) -> String {
    let compact = format!("{x:?}");
    if !compact.contains('e')
        && compact
            .split_once('.')
            .is_some_and(|(_, f)| f.len() < precision)
    {
        format!("{x:.precision$}")
    } else {
        compact
    }
}
impl Engine {
    pub fn new(root: PathBuf, offline: bool) -> Self {
        let legacy = (!offline).then(|| root.with_file_name("PowerSupplyStudio"));
        let loaded = Config::load(&root, legacy.as_deref());
        let recordings = data::Recordings {
            local: root.join("recordings"),
            legacy: legacy.as_ref().map(|p| p.join("recordings")),
        };
        // Archive validation can read half a million rows. Never delay
        // discovery or the first state request on that work.
        let trigger = trigger::Trigger::restoring(
            root.join("captures"),
            legacy.as_ref().map(|p| p.join("captures")),
        );
        let failed = loaded.is_err();
        let (cfg, imported) = loaded.unwrap_or_default();
        let mut e = Self {
            interlock: Default::default(),
            root,
            offline,
            recordings,
            next_silence: Instant::now(),
            cfg,
            logs: VecDeque::new(),
            log_cursor: 0,
            session: "none".into(),
            sim: None,
            device: None,
            devices: vec![],
            scanning: None,
            opening: None,
            last_poll: Instant::now(),
            replay: None,
            recorder: None,
            history: History::default(),
            trigger,
            run: None,
            status: "就绪",
            events: VecDeque::new(),
        };
        e.log(
            "INFO",
            if offline {
                "Rust 宿主 · 无硬件模式"
            } else {
                "Rust 迁移 6 · 启动设备发现"
            },
        );
        if !offline && e.scan(true).is_err() {
            e.log("WARN", "无法启动设备发现");
        }
        if failed {
            e.log("WARN", "本地设置读取失败，暂用默认值，已阻止覆盖。请备份并检查设置文件，修复后重启客户端。");
        } else if imported.managed {
            e.log(
                "INFO",
                "已读取旧版 .NET 设置。仅导入本地偏好，原文件不变，未向设备下发。",
            );
            if !imported.presets.is_empty() {
                e.log(
                    "WARN",
                    &format!(
                        "已修复旧版快捷预设 {:?} 的无效字段，电压或电流异常的组已禁用，请核对",
                        imported.presets
                    ),
                );
            }
            if !imported.defaults.is_empty() {
                e.log(
                    "WARN",
                    &format!(
                        "旧版设置无效：{}。这些项目已使用默认值，请核对。",
                        imported.defaults.join("、")
                    ),
                );
            }
        }
        e
    }
    // Fixed descriptions and non-identifying counters only. Do not include
    // raw SDK text, paths, addresses, arbitrary names or request bodies.
    fn log(&mut self, level: &'static str, message: &str) {
        if self.logs.len() == LOG_CAPACITY {
            self.logs.pop_front();
        }
        // Bound even a full desktop page below the 256 KiB child pipe limit.
        let message: String = message
            .chars()
            .filter(|c| !c.is_control())
            .take(512)
            .collect();
        self.log_cursor += 1;
        self.logs
            .push_back(json!({"timestamp":Utc::now(),"level":level,"message":message}));
    }
    fn log_page(&self, body: &Value) -> Result<Value> {
        exact(body, &["cursor"])?;
        let cursor = body["cursor"].as_u64().ok_or(INVALID)?;
        ensure(cursor <= self.log_cursor)?;
        // Never recycle cursors on clear, even when the log is refilled
        // before the desktop next polls it.
        let oldest = self.log_cursor - self.logs.len() as u64;
        let offset = cursor.saturating_sub(oldest) as usize;
        let rows: Vec<_> = self.logs.iter().skip(offset).take(LOG_PAGE).collect();
        Ok(json!({"oldest":oldest,"end":self.log_cursor,"entries":rows}))
    }
    fn event(&mut self, level: &'static str, status: &'static str) {
        self.status = status;
        self.log(level, status);
        self.push_event(self.logs.back().unwrap().clone());
    }
    fn event_detail(&mut self, level: &'static str, status: &'static str, message: &str) {
        self.status = status;
        self.log(level, message);
        self.push_event(self.logs.back().unwrap().clone());
    }
    fn push_event(&mut self, entry: Value) {
        if self.events.len() == 100 {
            self.events.pop_front();
        }
        self.events.push_back(entry);
    }
    fn source(&self) -> &'static str {
        if self.replay.is_some() {
            "replay"
        } else if self.sim.is_some() {
            "simulation"
        } else if self.device.is_some() {
            "hardware"
        } else {
            "none"
        }
    }
    fn live(&self) -> bool {
        self.sim.is_some() || self.device.is_some()
    }
    pub fn active(&self) -> bool {
        self.live() || self.replay.is_some()
    }
    pub fn managed_sequence(&self) -> Option<PathBuf> {
        (!self.offline).then(|| {
            self.root
                .with_file_name("PowerSupplyStudio")
                .join("sequence.json")
        })
    }
    fn guard(&self, s: &str) -> Result<()> {
        self.guard_live(s)?;
        if self.replay.is_some() {
            return Err(Error(409, "replay_read_only"));
        }
        Ok(())
    }
    fn guard_live(&self, s: &str) -> Result<()> {
        ensure(s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit()))?;
        if !self.live() {
            return Err(Error(409, "no_device"));
        }
        if self.session != s {
            return Err(STALE_SESSION);
        }
        Ok(())
    }
    fn idle(&self) -> Result<()> {
        if self.run.is_some() {
            Err(BUSY)
        } else {
            Ok(())
        }
    }
    fn ready(&self) -> Result<()> {
        if self.opening.is_some() {
            return Err(BUSY);
        }
        if self.recorder.is_some() {
            return Err(Error(409, "recording_active"));
        }
        if self.active() {
            return Err(Error(409, "session_exists"));
        }
        if self.scanning.is_some() {
            Err(BUSY)
        } else {
            Ok(())
        }
    }
    fn session(&mut self) {
        let next = id();
        self.interlock.session(self.live().then_some(next.as_str()));
        self.start_session(next);
    }
    fn start_session(&mut self, next: String) {
        self.session = next;
        self.history = History::default();
        self.status = "就绪";
        if let Some(d) = &self.device {
            self.log(
                "INFO",
                &format!(
                    "{} · 会话已启动（波形 {} Hz）",
                    d.transport,
                    self.cfg.rate()
                ),
            );
        } else {
            self.log("INFO", "会话已启动");
        }
    }
    fn close(&mut self, reason: &str) {
        self.interlock.session(None);
        self.run = None;
        self.trigger
            .stop_with_reason(&self.root.join("captures"), reason);
        self.device = None;
        self.sim = None;
        self.replay = None;
        self.session = "none".to_string();
        self.history = History::default();
        self.log("INFO", "会话已结束");
    }
    pub fn shutdown(&mut self) {
        // Closing the host cancels automation, not manual output. Never run the
        // natural-completion restore or retry an ambiguous write on teardown.
        if self.run.is_some() && self.device.as_ref().is_none_or(|d| !d.uncertain) {
            let _ = self.stop_output(false);
        }
        // The interlock is stopped by the router. A late handle is dropped
        // without publication. Keep the SDK loaded through its final close.
        if let Some(opening) = self.opening.take() {
            if !opening.worker.is_finished() {
                eprintln!("PSS_ELECTRON_FLUSH connect");
            }
            drop(opening.worker.join());
            if let Some(reply) = opening.reply {
                let _ = reply.tx.send(Err(UNAVAILABLE));
            }
        }
        if let Some(scan) = self.scanning.take() {
            // The stop deadline bounds only the HTTP reply, not SDK cleanup.
            // Discard late candidates instead of running discovery on exit.
            scan.cancel.store(true, Ordering::Relaxed);
            if !scan.worker.is_finished() {
                eprintln!("PSS_ELECTRON_FLUSH scan");
            }
            if let Some(reply) = scan.stop {
                let _ = reply.tx.send(Err(UNAVAILABLE));
            }
            drop(scan.worker.join());
        }
        self.detach("应用关闭");
        // Only shutdown waits for disk. A lost link must not block the next
        // state request or the UI while pending captures are being committed.
        if self.trigger.saving() {
            // Only after the device handle is released. Let Electron extend
            // its bounded close timeout specifically for outstanding disk I/O.
            eprintln!("PSS_ELECTRON_FLUSH captures");
        }
        let failed = self.trigger.flush();
        if failed > 0 {
            eprintln!("PSS_ELECTRON_ERROR capture-save {failed}");
        }
        // Release any hardware first. This preference is only ever changed
        // by a manual simulation setpoint or a confirmed local preset.
        if self.cfg.save_on_exit(&self.root).is_err() {
            eprintln!("PSS_ELECTRON_ERROR simulation-settings");
        }
    }
    fn detach(&mut self, reason: &str) {
        if let Some(rec) = self.recorder.take() {
            if rec.stop().is_err() {
                self.log("ERROR", "录制收尾失败，请检查文件完整性");
            }
        }
        self.close(reason);
    }
    fn connection_lost(&mut self, reason: &str) {
        if let Some(d) = &self.device
            && self.trigger.armed
        {
            let mut last = d.meter.sample();
            last.timestamp = Utc::now();
            self.observe(last, trigger::Event::Lost);
        }
        self.log(
            "ERROR",
            &format!("设备失联：{reason}。未重试写入，请检查设备面板"),
        );
        self.detach("连接中断");
    }
    // A settings transaction or a manual resume may report a dead handle even
    // when the monitor queue is silent. Never let another job use that handle.
    fn check_handle(&mut self) {
        if let Some(reason) = self
            .device
            .as_ref()
            .and_then(sdk::Session::disconnect_reason)
        {
            self.connection_lost(&reason);
        }
    }
    fn measuring(&self) -> bool {
        self.replay.is_none()
            && (self.sim.is_some() || self.device.as_ref().is_some_and(sdk::Session::ready))
    }
    fn end_replay(&mut self) {
        // The underlying device/preview and its session guard survive a read-only
        // replay. A new epoch prevents old CSV points leaking into live samples.
        self.replay = None;
        self.history = History::default();
        self.log("INFO", "CSV 回放已结束");
    }
    fn latest(&self) -> Option<Sample> {
        if self.replay.is_some() {
            return self.history.samples.back().copied();
        }
        if let Some(d) = &self.device {
            (d.ready() || d.has_off_readback()).then(|| d.meter.sample())
        } else if let Some(sim) = &self.sim {
            Some(sim.last)
        } else {
            self.history.samples.back().copied()
        }
    }
    fn state(&self) -> Value {
        let sim = self.sim.as_ref();
        let hw = self.device.as_ref();
        let reading = hw.filter(|d| d.ready());
        // Explicit emergency OFF can be verified directly with the producer
        // paused. Keep normal controls locked and distinguish this one-shot
        // reply from a resumed stream. Subsequent or expired data invalidate it.
        let off_only = reading.is_none() && hw.is_some_and(|d| d.has_off_readback());
        // A session write lock is not a hardware protection. Report both
        // independently, including when a protection interrupted confirmation.
        let verifying = hw.is_some_and(sdk::Session::automation_verifying);
        let fault = sim.and_then(|s| s.fault).or_else(|| {
            hw.filter(|d| d.meter.sample().protection != 0)
                .map(|_| "DP200 保护")
        });
        json!({
            "sessionId":self.session,"sourceKind":self.source(),"isConnected":self.live(),
            "isSimulated":sim.is_some(),"isReplaying":self.replay.is_some(),
            "canControl":sim.is_some() && self.replay.is_none(),
            "hasTelemetry":if self.source()=="hardware" {reading.is_some() || off_only} else {self.latest().is_some()},
            "offReadbackOnly":off_only && self.source()=="hardware",
            "monitorPaused":hw.is_some_and(|d|!d.measuring()),
            "writeVerificationPending":verifying,
            "writeUnconfirmed":!verifying && hw.is_some_and(|d| d.uncertain),
            "controlSurface":if self.replay.is_some(){"none"}else if sim.is_some(){"simulation-generic"}else if reading.is_some_and(|d|!d.uncertain){"dp200-dedicated-edit"}else{"none"},
            "isScanning":self.scanning.is_some(),"isRecording":self.recorder.is_some(),
            "recordingFileName":self.recorder.as_ref().map(|r|&r.name),
            "replayFileName":self.replay.as_ref().map(|r|&r.name),
            "isAutomationRunning":self.run.is_some(),"automationStatus":self.status,
            "automationProgress":self.run.as_ref().map(|x|x.progress()),"isBusy":self.opening.is_some(),
            "model":if sim.is_some(){Some("SIM-BENCH")}else{hw.map(|_|"DP200")},
            "transport":if sim.is_some(){Some("仿真")}else{hw.map(|d|d.transport)},
            "maskedSerial":hw.and_then(|d|d.serial.as_deref()),"fault":fault,
            "outputOn":sim.map(|s|s.on).or_else(||reading.map(|d|d.meter.sample().output_on)).or(off_only.then_some(false)),
            "voltageSetpoint":sim.map(|s|s.v).or_else(||reading.map(|d|d.meter.mv as f64/1000.)),
            "currentSetpoint":sim.map(|s|s.i).or_else(||reading.map(|d|d.meter.ma as f64/1000.)),
            "limits":sim.filter(|_|self.replay.is_none()).map(|s|json!({"ovp":s.limits[0],"ocp":s.limits[1],"opp":s.limits[2]})),
            "sampleRateHz":self.history.rate(Utc::now()),
            "rustTools":true,"simulationLoad":sim.map(|s|json!({"profile":s.profile,"ohms":s.ohms}))
        })
    }
    fn diagnostic(&self) -> Value {
        let hw = self.device.as_ref();
        let measuring = hw.is_some_and(sdk::Session::measuring);
        let device = hw
            .map(sdk::Session::diagnostic_identity)
            .unwrap_or_else(|| {
                json!({
                    "model":"--","firmware":"--","hardware":"--","serial":null,"transport":"--"
                })
            });
        json!({
            "timestamp":Utc::now().timestamp_millis(),"sessionId":self.session,"connected":hw.is_some(),
            "measuring":measuring,"hasTelemetry":if self.source()=="hardware" {self.measuring()} else {self.latest().is_some()},"isSimulated":self.sim.is_some(),
            "isReplaying":self.replay.is_some(),"isRecording":self.recorder.is_some(),
            "isAutomationRunning":self.run.is_some(),"canManage":hw.is_some()&&self.replay.is_none()&&self.run.is_none()&&self.recorder.is_none(),
            "statusText":hw.map_or("未连接设备",sdk::Session::status_text),
            "device":device,"sampleRateHz":self.history.rate(Utc::now()),"sdk":hw.map(sdk::Session::diagnostic_stats),
            "supportsGatt":false,"supportsRawFrames":false,"services":[],"frames":[]
        })
    }
    fn observe(&mut self, s: Sample, event: trigger::Event) {
        self.trigger.observe(
            trigger::Context {
                rules: &self.cfg.rules,
                history: &self.history,
                session: &self.session,
                source: self.source(),
                dir: &self.root.join("captures"),
            },
            s,
            event,
        );
    }
    fn push(&mut self, s: Sample) {
        if self.replay.is_some() {
            return;
        }
        if self.trigger.armed {
            self.observe(s, trigger::Event::Sample);
        }
        if self.recorder.as_ref().is_some_and(|r| !r.push(s)) {
            let _ = self.recorder.take().unwrap().stop();
            self.log("ERROR", "录制写入失败或队列过载，录制已中止");
        }
        self.history.push(s);
    }
    fn log_manual_setpoints(&mut self, prefix: &'static str) {
        if let Some(s) = &self.sim {
            let message = format!(
                "{prefix}：设定电压 {} V / 设定电流 {} A（仿真）",
                sim_value(s.v, 3),
                sim_value(s.i, 3)
            );
            self.log("INFO", &message);
        } else {
            self.log("INFO", prefix);
        }
    }
    fn manual_setpoints(&mut self, v: f64, i: f64) -> Result<()> {
        self.apply(Some(v), Some(i), None)?;
        if self.sim.is_some() {
            self.cfg.voltage_setpoint = v;
            self.cfg.current_setpoint = i;
        }
        Ok(())
    }
    fn apply(&mut self, v: Option<f64>, i: Option<f64>, on: Option<bool>) -> Result<()> {
        if let Some(s) = &mut self.sim {
            if s.fault.is_some() && (on != Some(false) || v.is_some() || i.is_some()) {
                return Err(Error(409, "fault_latched"));
            }
            if let Some(v) = v {
                s.v = v;
            }
            if let Some(i) = i {
                s.i = i;
            }
            if let Some(on) = on {
                s.output(on);
            }
            Ok(())
        } else if let Some(d) = &mut self.device {
            let pair = if v.is_some() || i.is_some() {
                Some((
                    millunits(v.unwrap_or(d.meter.mv as f64 / 1000.), 30000)?,
                    millunits(i.unwrap_or(d.meter.ma as f64 / 1000.), 10000)?,
                ))
            } else {
                None
            };
            if pair.is_none() && on.is_none() {
                return Ok(());
            }
            d.edit(on, pair)
        } else {
            Err(REFUSED)
        }
    }
    fn start_program(&mut self, kind: &str) -> Result<()> {
        self.idle()?;
        let plan = automation::Plan::compile(kind, &self.cfg.programs[kind])?;
        let (startup, max) = if let Some(s) = &self.sim {
            if s.fault.is_some() {
                return Err(Error(409, "fault_latched"));
            }
            (
                automation::Output {
                    voltage: s.v,
                    current: s.i,
                    on: s.on,
                },
                None,
            )
        } else {
            let d = self.device.as_mut().ok_or(REFUSED)?;
            let (startup, max) = d.startup()?;
            (startup, Some(max))
        };
        self.run = Some(plan.start(startup, max)?);
        self.event(
            "INFO",
            if kind == "timer" {
                "定时运行中"
            } else {
                "运行中"
            },
        );
        Ok(())
    }
    fn stop_output(&mut self, emergency: bool) -> Result<()> {
        let had_run = self.run.take().is_some();
        if let Some(d) = &mut self.device {
            // The stop/emergency owner is allowed to end an unresolved
            // automation transaction. Do not let a later tick perform the
            // deferred read-only verification after OFF has taken over.
            d.cancel_automation_verification();
        }
        if had_run && emergency {
            self.event("WARN", "自动化已中止，紧急关断接管");
        }
        let result = if let Some(d) = &mut self.device {
            d.off(emergency)
        } else {
            self.apply(None, None, Some(false))
        };
        match (emergency, result.is_ok()) {
            (true, true) => self.event("WARN", "紧急关断已确认"),
            (false, true) => self.event("INFO", "已停止，已确认关闭输出"),
            _ => self.event("ERROR", "关断未确认，请核对设备面板"),
        }
        result
    }
    fn abort_stale_plan(&mut self) {
        if let Some(d) = &mut self.device {
            d.cancel_automation_verification();
        }
        if self.run.take().is_some() {
            self.event(
                "ERROR",
                "仪表状态失效，自动化已中止。输出是否关闭未确认，请核对设备面板",
            );
        }
    }
    fn finish_automation_step(
        &mut self,
        mut run: automation::Run,
        step: automation::Advance,
        result: Result<sdk::AutomationOutcome>,
    ) {
        match result {
            // An interlock took over between the preflight and the SDK call.
            // Leave the run for the owner to cancel, without advancing it again.
            Err(BUSY) => self.run = Some(run),
            Err(_) => {
                let detail = self
                    .device
                    .as_ref()
                    .and_then(|d| d.automation_failure())
                    .unwrap_or_else(|| "设备写入未确认；未重发".to_owned());
                let message = if step.restore {
                    format!("恢复启动状态 · {detail}")
                } else {
                    format!("步骤未确认 · {} · {detail}", run.step_label())
                };
                let status = if step.restore {
                    "恢复启动状态未确认，未重发"
                } else {
                    "步骤未确认，自动化已中止，未重试"
                };
                self.event_detail("ERROR", status, &message);
            }
            Ok(sdk::AutomationOutcome::VerifyPending) => {
                // Keep the same step at the head of the plan. No next step is
                // eligible until the bounded read-only verification succeeds.
                self.run = Some(run);
                self.status = "等待只读复核";
            }
            Ok(sdk::AutomationOutcome::Confirmed { started, verified }) => {
                if step.restore {
                    self.event("INFO", "已完成");
                } else {
                    // Like the managed host, keep per-point details separate
                    // from the system log, so a fast sweep won't evict warnings.
                    let message = run.point_event_with_verification(&step, started, verified);
                    let running_status = run.running_status();
                    // A delayed confirmation must not consume the next dwell.
                    run.confirmed(step, if verified { Instant::now() } else { started });
                    self.run = Some(run);
                    self.status = running_status;
                    self.push_event(
                        json!({"timestamp":Utc::now(),"level":"INFO","message":message}),
                    );
                }
            }
        }
    }
    fn step(&mut self) {
        if self.interlock.writable(false).is_err() {
            return;
        }
        // A deferred verification is the only operation allowed while a write
        // is unresolved. It is strictly read-only and cannot send the next step.
        if self
            .device
            .as_ref()
            .is_some_and(sdk::Session::automation_verifying)
        {
            if self.run.is_none() || self.device.as_ref().is_some_and(|d| d.expired()) {
                self.abort_stale_plan();
                return;
            }
            let run = self.run.take().unwrap();
            let step = run.advance();
            let result = self.device.as_mut().unwrap().verify_automation();
            self.finish_automation_step(run, step, result);
            return;
        }
        if !self.run.as_ref().is_some_and(|r| r.due()) {
            return;
        }
        // One bad packet during a dwell may clear before the deadline, but
        // never advance or catch up a step that was due without a valid meter.
        if self
            .device
            .as_ref()
            .is_some_and(|d| !d.ready() || d.uncertain)
        {
            self.abort_stale_plan();
            return;
        }
        let run = self.run.take().unwrap();
        let step = run.advance();
        let result = match (step.target, &mut self.device) {
            (Some(target), Some(d)) => d.automation(run.expected, target),
            (Some(target), None) => self
                .apply(Some(target.voltage), Some(target.current), Some(target.on))
                .and_then(|_| {
                    if self.sim.as_ref().is_some_and(|s| {
                        s.fault.is_none()
                            && (s.v, s.i, s.on) == (target.voltage, target.current, target.on)
                    }) {
                        Ok(sdk::AutomationOutcome::Confirmed {
                            started: Instant::now(),
                            verified: false,
                        })
                    } else {
                        Err(Error(409, "operation_unconfirmed"))
                    }
                }),
            (None, _) => Ok(sdk::AutomationOutcome::Confirmed {
                started: Instant::now(),
                verified: false,
            }),
        };
        self.finish_automation_step(run, step, result);
    }
    fn scan(&mut self, startup: bool) -> Result<()> {
        if self.offline {
            return Err(HARDWARE_DISABLED);
        }
        self.ready()?;
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        let worker = std::thread::Builder::new()
            .name("dp200-discovery".into())
            .spawn(move || sdk::scan(|| flag.load(Ordering::Relaxed)))?;
        self.devices.clear();
        self.scanning = Some(Scan {
            startup,
            cancel,
            stop: None,
            worker,
        });
        Ok(())
    }
    fn auto_connect(&mut self) -> Result<()> {
        if self.offline {
            return Err(HARDWARE_DISABLED);
        }
        self.ready()?;
        let Some(device) = sdk::startup_candidate(&self.devices).cloned() else {
            if !self.devices.is_empty() {
                self.log("INFO", "请在设备页手动选择连接对象");
            }
            return Ok(());
        };
        self.begin_open(device, None)?;
        self.log("INFO", "发现唯一 DP200，正在连接并启动监控");
        Ok(())
    }
    fn begin_open(&mut self, device: sdk::Device, reply: Option<DiscoveryReply>) -> Result<()> {
        self.ready()?;
        let gate = self.interlock.clone();
        let hz = self.cfg.rate();
        let ms = self.cfg.ms();
        let worker = std::thread::Builder::new()
            .name("dp200-connect".into())
            .spawn(move || sdk::Session::open(&device, hz, ms, gate))?;
        self.opening = Some(Opening { worker, reply });
        Ok(())
    }
    fn finish_open(&mut self, opening: Opening) {
        let Opening { worker, reply } = opening;
        let result = worker.join().unwrap_or(Err(UNAVAILABLE));
        if reply.as_ref().is_some_and(|r| r.tx.is_closed()) {
            // The original manual request is gone. Drop even a successful
            // late handle; there must be no ghost session or second attempt.
            return;
        }
        let outcome = result.and_then(|device| {
            // Do not rely solely on Tokio having polled the timeout yet.
            if reply.as_ref().is_some_and(|r| Instant::now() >= r.expires) {
                return Err(UNKNOWN);
            }
            self.ready()?;
            let next = id();
            self.interlock.try_session(Some(&next))?;
            self.device = Some(device);
            self.start_session(next);
            Ok(())
        });
        if let Some(DiscoveryReply { tx, .. }) = reply {
            let attached = outcome.is_ok();
            let result = outcome.map(|()| self.receipt(None));
            if tx.send(result).is_err() && attached {
                self.close("手动连接请求已结束");
            }
        } else if outcome.is_err() {
            self.log("WARN", "自动连接未确认，请手动选择设备");
        }
    }
    fn receipt(&self, correlation: Option<&str>) -> Value {
        json!({"operationId":Uuid::new_v4(),"sessionId":correlation.unwrap_or(&self.session),
            "outcome":"confirmed","state":self.state()})
    }
    fn discovery(&mut self) {
        if let Some(scan) = &mut self.scanning {
            // A stop suppresses auto-connect immediately, even if its HTTP
            // caller leaves. Do not release the scan slot until the SDK ends.
            if scan
                .stop
                .as_ref()
                .is_some_and(|s| Instant::now() >= s.expires)
                && let Some(stopped) = scan.stop.take()
            {
                let _ = stopped.tx.send(Err(SCAN_FAILED));
            }
            if scan.worker.is_finished() {
                let Scan {
                    startup,
                    stop,
                    worker,
                    ..
                } = self.scanning.take().unwrap();
                let result = worker.join().unwrap_or(Err(SCAN_FAILED));
                let success = result.is_ok();
                if let Ok(list) = result {
                    self.devices = list;
                    self.log("INFO", "扫描完成");
                    if startup && self.auto_connect().is_err() {
                        self.log("WARN", "无法启动自动连接");
                    }
                } else {
                    self.log("WARN", "设备扫描失败");
                }
                if let Some(stop) = stop {
                    let response = if success {
                        Ok(self.receipt(None))
                    } else {
                        Err(SCAN_FAILED)
                    };
                    let _ = stop.tx.send(response);
                }
            }
        }
        if self
            .opening
            .as_ref()
            .is_some_and(|o| o.worker.is_finished())
        {
            let opening = self.opening.take().unwrap();
            self.finish_open(opening);
        }
    }
    // The read-only preset path may drain the monitor between SDK calls. Keep
    // fault handling here but leave discovery and normal plan writes to tick.
    fn poll_device(&mut self) {
        if self.device.as_ref().is_some_and(sdk::Session::measuring)
            && self.last_poll.elapsed() >= Duration::from_millis(10)
        {
            self.last_poll = Instant::now();
            let d = self.device.as_mut().unwrap();
            let was_expired = d.expired();
            let before = d.meter;
            let result = d.poll();
            let rebased = d.meter.clock_rebased_since(before);
            let protected = d.poll_fault || d.meter.sample().protection != 0;
            let expired = was_expired || d.expired() || (d.uncertain && !d.automation_verifying());
            for (level, message) in d.take_notices() {
                self.log(level, &message);
            }
            match result {
                Ok((rows, status)) => {
                    if protected && self.run.take().is_some() {
                        self.log("ERROR", "触发保护，自动化已中止");
                        let _ = self.stop_output(false);
                    } else if expired {
                        self.abort_stale_plan();
                    }
                    self.accept_batch(rows, status, rebased);
                }
                Err(reason) => self.connection_lost(&reason),
            }
        }
    }
    fn accept_batch(&mut self, rows: Vec<Sample>, status: Vec<Sample>, rebased: bool) {
        if rebased {
            // The probe has confirmed a new clock base. Never combine it
            // with a pending capture or a pre-trigger window from the future.
            self.trigger.rebase(&self.root.join("captures"));
            self.history = History::default();
        }
        // Both streams are ordered. A status threshold may fall between two
        // points in this very batch. Feed real points at equal times first;
        // a status event must never fabricate a waveform or update the meter.
        let mut events = status.into_iter().peekable();
        for row in rows {
            while self.trigger.armed && events.peek().is_some_and(|e| e.timestamp < row.timestamp) {
                self.observe(events.next().unwrap(), trigger::Event::Status);
            }
            self.push(row);
        }
        if self.trigger.armed {
            for event in events {
                self.observe(event, trigger::Event::Status);
            }
        }
    }
    pub fn tick(&mut self) {
        self.discovery();
        if let Some(sim) = &mut self.sim {
            let protected = sim.fault.is_some();
            if let Some(sample) = sim.next() {
                if !protected && let Some(fault) = sim.fault {
                    self.log("ERROR", &format!("仿真保护触发：{fault}"));
                    if self.run.take().is_some() {
                        self.event("ERROR", "触发保护，自动化已中止");
                    }
                }
                self.push(sample);
            }
        } else {
            self.poll_device();
        }
        if self.replay.is_some() {
            for _ in 0..512 {
                let Some(s) = self.replay.as_mut().and_then(|r| r.due()) else {
                    break;
                };
                // Historical timestamps remain on samples, but rate is playback throughput.
                self.history.push_at(s, Utc::now());
            }
            if self.replay.as_ref().is_some_and(|r| r.queue.is_empty()) {
                self.end_replay();
            }
        }
        self.poll_trigger();
        self.step();
        self.check_handle();
    }
    fn poll_trigger(&mut self) {
        if self.trigger.armed && Instant::now() >= self.next_silence {
            self.next_silence = Instant::now() + Duration::from_millis(50);
            let now = Utc::now();
            if let Some(mut s) = self.history.samples.back().copied() {
                s.timestamp = now;
                self.observe(s, trigger::Event::Silence);
            }
            self.trigger.poll_deadline(now, &self.root.join("captures"));
        }
        self.trigger.poll_saves();
        if let Some(report) = self.trigger.poll_restore() {
            if report.loaded > 0 {
                self.log("INFO", &format!("已恢复 {} 条历史捕获档案", report.loaded));
            }
            if report.incomplete() {
                self.log("WARN", &format!("部分历史捕获无法恢复：读取失败 {}，元数据无效 {}，样本无效 {}。原文件已保留",
                    report.unreadable, report.invalid_metadata, report.invalid_rows));
            }
        }
        if let Some(warning) = self.trigger.take_warning() {
            self.log("WARN", warning);
        }
    }
    fn save(&mut self, mut cfg: Config) -> Result<()> {
        let (hz, ms) = (cfg.rate(), cfg.ms());
        let mut refreshed = false;
        let result = cfg.save_with(&self.root, || {
            if let Some(d) = &mut self.device
                && d.measuring()
                && (self.cfg.rate() != hz || self.cfg.ms() != ms)
            {
                d.refresh(hz, ms)?;
                refreshed = true;
            }
            Ok(())
        });
        if let Err(error) = result {
            if refreshed {
                // The SDK acknowledged the new parameters. Don't replay the
                // transaction or report the old rate as applied to this session.
                self.cfg.keep_session_refresh(&cfg);
                self.log(
                    "WARN",
                    "采集参数已在本次会话调整，但未能保存到本地。请核对设置，未重试。",
                );
                return Err(Error(409, "refresh_not_saved"));
            }
            if error == config::CHANGED {
                self.log(
                    "WARN",
                    "本地设置已被其他实例或程序更改，未覆盖。请在安全退出后重新打开客户端。",
                );
            }
            return Err(error);
        }
        self.cfg = cfg;
        Ok(())
    }
    fn get(
        &mut self,
        path: &str,
        q: &HashMap<String, String>,
        between_groups: &mut dyn FnMut(&mut Self) -> Result<()>,
    ) -> Result<Reply> {
        if !matches!(path, "telemetry/samples" | "trigger/samples" | "logs")
            && !path.starts_with("dp200/")
        {
            ensure(q.is_empty())?;
        }
        Ok(Reply::Json(match path {
            "state" => self.state(),
            "telemetry/latest" => json!({"sourceKind":self.source(),"sample":self.latest()}),
            "telemetry/samples" => {
                only(q, &["cursor", "limit", "epoch"])?;
                let cursor = integer(q, "cursor", 0, 0, i64::MAX as u64)?;
                let limit = integer(q, "limit", 200, 1, 2000)?;
                let epoch = q.get("epoch").map(|x| guid(x)).transpose()?;
                return Ok(Reply::Page(self.history.page(
                    self.source(),
                    cursor,
                    limit as usize,
                    epoch,
                )));
            }
            "settings" => self.cfg.settings(),
            "automation/programs" => self.cfg.programs.clone(),
            "automation" => {
                json!({"isRunning":self.run.is_some(),"progress":self.run.as_ref().map_or(if self.status=="已完成" {1.}else{0.},|r|r.progress()),"currentStep":self.run.as_ref().and_then(|r|r.current_step(Instant::now())),"status":self.status,"events":self.events})
            }
            "ble/devices" => {
                Value::Array(self.devices.iter().map(|d| d.descriptor.clone()).collect())
            }
            "logs" => {
                only(q, &["limit"])?;
                let n = integer(q, "limit", 100, 1, 200)? as usize;
                Value::Array(
                    self.logs
                        .iter()
                        .skip(self.logs.len().saturating_sub(n))
                        .cloned()
                        .collect(),
                )
            }
            "trigger/config" => json!(self.cfg.rules),
            "trigger/status" => self.trigger.status(self.measuring()),
            "trigger/captures" => self.trigger.list(),
            "trigger/samples" => {
                only(q, &["captureId", "cursor", "limit"])?;
                return Ok(Reply::Page(self.trigger.page(
                    guid(q.get("captureId").ok_or(INVALID)?)?,
                    integer(q, "cursor", 0, 0, i32::MAX as u64)? as usize,
                    integer(q, "limit", 200, 1, 2000)? as usize,
                )?));
            }
            k if k.starts_with("dp200/") => {
                only(q, &["expectedSessionId"])?;
                let sid = q.get("expectedSessionId").ok_or(INVALID)?;
                let mut read = sdk::PresetRead::default();
                loop {
                    self.guard(sid)?;
                    if !matches!(k, "dp200/settings" | "dp200/presets") {
                        self.idle()?;
                    }
                    if k == "dp200/presets" && self.run.as_ref().is_some_and(|run| run.due()) {
                        return Err(BUSY);
                    }
                    let device = self.device.as_mut().ok_or(REFUSED)?;
                    if device.automation_verifying() {
                        return Err(BUSY);
                    }
                    if let Some(value) = device.snapshot_step(&k[6..], sid, &mut read)? {
                        break value;
                    }
                    // Ten BLE transactions can outlast the meter and the request
                    // queue. Never carry a device borrow across a poll.
                    self.interlock.writable(false)?;
                    self.poll_device();
                    self.poll_trigger();
                    self.check_handle();
                    between_groups(self)?;
                }
            }
            _ => return Err(NOT_FOUND),
        }))
    }
    pub fn dispatch(&mut self, c: Call) -> Result<Reply> {
        self.dispatch_yielding(c, &mut |_| Ok(()))
    }
    pub fn dispatch_yielding(
        &mut self,
        c: Call,
        between_groups: &mut dyn FnMut(&mut Self) -> Result<()>,
    ) -> Result<Reply> {
        let result = if c.method == "GET" {
            self.get(&c.path, &c.query, between_groups)
        } else {
            self.dispatch_inner(c)
        };
        self.check_handle();
        result
    }
    fn dispatch_inner(&mut self, c: Call) -> Result<Reply> {
        let Call {
            method,
            path,
            query: _,
            body: b,
            replay,
            expires,
        } = c;
        let mut confirmation = None;
        let mut correlation = None;
        let mut extra = json!({});
        let dir = self.root.join("captures");
        let recdir = self.root.join("recordings");
        if let Some(value) = b.get("expectedSessionId") {
            let sid = value.as_str().ok_or(INVALID)?;
            if method == "POST" && path == "control/emergency-stop" {
                self.guard_live(sid)?;
            } else {
                self.guard(sid)?;
            }
            correlation = Some(sid.to_string());
        }
        let session_body = || exact(&b, &["expectedSessionId"]);
        let parts = path.split('/').collect::<Vec<_>>();
        match (method.as_str(), parts.as_slice()) {
            ("POST", ["simulation", "start"]) => {
                exact(&b, &[])?;
                self.ready()?;
                self.sim = Some(Sim::new(&self.cfg));
                self.session();
            }
            ("DESKTOP", ["snapshot"]) => {
                exact(&b, &[])?;
                return Ok(Reply::Json(self.diagnostic()));
            }
            ("DESKTOP", ["stop-measure" | "resume-measure"]) => {
                session_body()?;
                self.idle()?;
                if self.recorder.is_some() {
                    return Err(Error(409, "recording_active"));
                }
                let d = self.device.as_mut().ok_or(REFUSED)?;
                if path == "stop-measure" {
                    d.pause()?;
                    self.trigger.stop_with_reason(&dir, "暂停采集");
                } else {
                    d.resume(self.cfg.rate(), self.cfg.ms())?;
                }
                // A pause/resume affects the acquisition, not the physical
                // handle. Rotate the guard atomically with emergency admission.
                self.history = History::default();
                let next = id();
                if self.interlock.try_session(Some(&next)).is_err() {
                    self.log("WARN", "采集状态已变，关断优先，请刷新状态");
                    return Err(BUSY);
                }
                self.session = next;
                self.log(
                    "INFO",
                    if path == "stop-measure" {
                        "已暂停采集，设备保持连接"
                    } else {
                        "已启动采集，等待新数据"
                    },
                );
                return Ok(Reply::Json(self.diagnostic()));
            }
            ("DESKTOP", ["simulation-load"]) => {
                exact(&b, &["expectedSessionId", "ohms", "profile"])?;
                self.idle()?;
                if self.recorder.is_some() {
                    return Err(Error(409, "recording_active"));
                }
                let s = self.sim.as_mut().ok_or(REFUSED)?;
                if s.fault.is_some() {
                    return Err(Error(409, "fault_latched"));
                }
                let ohms = number(&b, "ohms")?;
                ensure((0.2..=100000.).contains(&ohms))?;
                s.profile = index(&b["profile"], 2)?;
                s.ohms = ohms;
                // Dynamic profiles do not use the stored steady resistance.
                let load = match s.profile {
                    0 => format!("恒阻 {} Ω", sim_value(s.ohms, 2)),
                    1 => "脉冲".to_owned(),
                    _ => "阶梯".to_owned(),
                };
                self.log("INFO", &format!("仿真负载已更新：{load}"));
            }
            ("DESKTOP", ["simulation-stop"]) => {
                session_body()?;
                self.idle()?;
                if self.sim.is_none() || self.recorder.is_some() {
                    return Err(BUSY);
                }
                self.interlock.try_session(None)?;
                self.close("结束仿真");
            }
            ("DESKTOP", ["wave-block"]) => {
                return wave::Block::live(&self.history, &b).map(Reply::Block);
            }
            ("DESKTOP", ["capture-block" | "capture-plot"]) => {
                return wave::Block::capture(&self.trigger, &b, path == "capture-plot")
                    .map(Reply::Block);
            }
            ("DESKTOP", ["log-page"]) => return self.log_page(&b).map(Reply::Json),
            ("DESKTOP", ["clear-host-logs"]) => {
                exact(&b, &[])?;
                self.logs.clear();
            }
            ("PUT", ["control", "output"]) => {
                exact(&b, &["expectedSessionId", "enabled"])?;
                self.idle()?;
                let enabled = b["enabled"].as_bool().ok_or(INVALID)?;
                self.apply(None, None, Some(enabled))?;
                self.log(
                    "INFO",
                    match self.sim.as_ref().map(|s| s.on) {
                        Some(true) => "已确认开启输出（仿真）",
                        Some(false) => "已确认关闭输出（仿真）",
                        None if enabled => "已确认开启输出",
                        None => "已确认关闭输出",
                    },
                );
            }
            ("PUT", ["control", "setpoints"]) => {
                exact(&b, &["expectedSessionId", "voltage", "current"])?;
                self.idle()?;
                let v = number(&b, "voltage")?;
                let i = number(&b, "current")?;
                millunits(v, 30000)?;
                millunits(i, 10000)?;
                self.manual_setpoints(v, i)?;
                self.log_manual_setpoints("电压与电流设定已确认");
            }
            ("POST", ["control", "emergency-stop"]) => {
                session_body()?;
                if self.replay.is_some() {
                    self.end_replay();
                }
                self.stop_output(true)?;
            }
            ("PUT", ["control", "limits"]) => {
                exact(&b, &["expectedSessionId", "ovp", "ocp", "opp"])?;
                self.idle()?;
                let s = self.sim.as_mut().ok_or(REFUSED)?;
                if s.fault.is_some() {
                    return Err(Error(409, "fault_latched"));
                }
                let l = [number(&b, "ovp")?, number(&b, "ocp")?, number(&b, "opp")?];
                ensure(l.iter().all(|x| *x > 0.))?;
                s.limits = l;
                let [ovp, ocp, opp] = s.limits.map(|x| sim_value(x, 1));
                self.log(
                    "INFO",
                    &format!("保护限值 OVP {ovp} V / OCP {ocp} A / OPP {opp} W（仿真）"),
                );
            }
            ("POST", ["control", "fault", "clear"]) => {
                session_body()?;
                self.idle()?;
                let sim = self.sim.as_mut().ok_or(REFUSED)?;
                sim.fault = None;
                sim.output(false);
                self.log("INFO", "仿真故障已复位，输出保持关闭");
            }
            ("POST", ["recording", "start"]) => {
                session_body()?;
                if !self.measuring() {
                    return Err(Error(409, "no_live_telemetry"));
                }
                if self.recorder.is_some() {
                    return Err(Error(409, "already_recording"));
                }
                self.recorder = Some(Recorder::start(&recdir)?);
                self.log("INFO", "开始录制");
            }
            ("POST", ["recording", "stop"]) => {
                session_body()?;
                self.recorder
                    .take()
                    .ok_or(Error(409, "not_recording"))?
                    .stop()?;
                self.log("INFO", "结束录制");
            }
            ("POST", ["replay", "start"]) => {
                exact(&b, &["fileName"])?;
                self.idle()?;
                if self.scanning.is_some() || self.opening.is_some() {
                    return Err(BUSY);
                }
                if self.recorder.is_some() {
                    return Err(Error(409, "recording_active"));
                }
                let mut r = replay.ok_or(INVALID)?;
                ensure(r.name == string(&b, "fileName")?)?;
                r.start = Instant::now();
                let first = r.due().ok_or(INVALID)?;
                self.trigger.stop_with_reason(&dir, "切换回放");
                self.history = History::default();
                self.history.push_at(first, Utc::now());
                if r.skipped != 0 {
                    self.log("WARN", &format!("CSV 回放已跳过 {} 行无效数据", r.skipped));
                }
                self.replay = Some(r);
                self.log("INFO", "已开始只读 CSV 回放");
            }
            ("POST", ["replay", "stop"]) => {
                exact(&b, &[])?;
                if self.replay.is_none() {
                    return Err(Error(409, "not_replaying"));
                }
                self.end_replay();
            }
            ("PUT", ["trigger", "config"]) => {
                if self.trigger.armed {
                    return Err(Error(409, "trigger_armed"));
                }
                let mut next = self.cfg.clone();
                next.rules = parse(&b)?;
                self.save(next)?;
            }
            ("POST", ["trigger", "arm"]) => {
                session_body()?;
                if self.trigger.armed {
                    return Err(Error(409, "trigger_armed"));
                }
                if !self.measuring() {
                    return Err(Error(409, "no_live_telemetry"));
                }
                self.trigger.arm(&self.cfg.rules, &self.history);
                self.log("INFO", "已启用触发监听");
            }
            ("POST", ["trigger", "disarm"]) => {
                session_body()?;
                if !self.trigger.armed {
                    return Err(Error(409, "trigger_not_armed"));
                }
                self.trigger.stop(&dir);
                self.log("INFO", "已停止触发监听");
            }
            ("POST", ["trigger", "save"]) => {
                exact(&b, &["captureId"])?;
                let (sid, pending) = self.trigger.save(guid(string(&b, "captureId")?)?, &dir)?;
                correlation = Some(sid);
                confirmation = pending;
            }
            ("PUT", ["settings", "refresh"]) => {
                exact(&b, &["meterIndex", "waveIndex"])?;
                self.idle()?;
                if self.opening.is_some() || self.replay.is_some() && self.device.is_some() {
                    return Err(BUSY);
                }
                let mut next = self.cfg.clone();
                next.set_refresh(index(&b["meterIndex"], 2)?, index(&b["waveIndex"], 2)?);
                self.save(next)?;
                return Ok(Reply::Json(self.cfg.settings()));
            }
            ("PUT", ["settings", "presets", i]) => {
                let mut next = self.cfg.clone();
                next.presets[group(i)?] = parse(&b)?;
                self.save(next)?;
                return Ok(Reply::Json(self.cfg.settings()));
            }
            ("POST", ["settings", "presets", i, "apply"]) => {
                session_body()?;
                self.idle()?;
                let p = &self.cfg.presets[group(i)?];
                if !p.enabled {
                    return Err(Error(409, "preset_disabled"));
                }
                if self.sim.is_none() {
                    return Err(REFUSED);
                }
                self.manual_setpoints(p.voltage, p.current)?;
                self.log_manual_setpoints("本地快捷预设已应用至仿真");
            }
            ("POST", ["settings", "save"]) => {
                exact(&b, &[])?;
                self.save(self.cfg.clone())?;
            }
            ("PUT", ["automation", "programs", kind]) => {
                self.idle()?;
                automation::Plan::compile(kind, &b)?;
                let mut next = self.cfg.clone();
                next.programs[*kind] = b;
                self.save(next)?;
                return Ok(Reply::Json(self.cfg.programs.clone()));
            }
            ("POST", ["automation", "run"]) => {
                exact(&b, &["expectedSessionId", "program"])?;
                self.start_program(string(&b, "program")?)?;
            }
            ("POST", ["automation", "stop"]) => {
                session_body()?;
                if self.run.is_some() {
                    self.stop_output(false)?;
                }
                // A plan can be aborted between the UI snapshot and this
                // request. Don't replay its shutdown, or call it confirmed.
                if self.state()["outputOn"] != false {
                    return Err(Error(409, "operation_unconfirmed"));
                }
            }
            ("POST", ["ble", "scan", "start"]) => {
                exact(&b, &[])?;
                if self.offline {
                    return Err(HARDWARE_DISABLED);
                }
                self.scan(false)?;
            }
            ("POST", ["ble", "scan", "stop"]) => {
                exact(&b, &[])?;
                if self.offline {
                    return Err(HARDWARE_DISABLED);
                }
                if let Some(scan) = &mut self.scanning {
                    if scan.stop.is_some() {
                        return Err(BUSY);
                    }
                    scan.startup = false;
                    scan.cancel.store(true, Ordering::Relaxed);
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    scan.stop = Some(DiscoveryReply {
                        tx,
                        expires: expires.min(Instant::now() + Duration::from_secs(6)),
                    });
                    return Ok(Reply::Discovery(rx));
                }
            }
            ("POST", ["ble", "connect"]) => {
                exact(&b, &["address"])?;
                if self.offline {
                    return Err(HARDWARE_DISABLED);
                }
                self.ready()?;
                let address = string(&b, "address")?;
                ensure(address.len() == 12 && address.bytes().all(|x| x.is_ascii_hexdigit()))?;
                let d = self
                    .devices
                    .iter()
                    .find(|d| d.address.eq_ignore_ascii_case(address))
                    .ok_or(Error(409, "stale_device"))?;
                let (reply, completion) = tokio::sync::oneshot::channel();
                self.begin_open(d.clone(), Some(DiscoveryReply { tx: reply, expires }))?;
                return Ok(Reply::Discovery(completion));
            }
            ("POST", ["ble", "disconnect"]) => {
                session_body()?;
                self.idle()?;
                if self.offline {
                    return Err(HARDWARE_DISABLED);
                }
                if self.device.is_none() {
                    return Err(Error(409, "not_ble_session"));
                }
                if self.recorder.is_some() {
                    return Err(Error(409, "recording_active"));
                }
                self.interlock.try_session(None)?;
                self.close("手动断开设备");
            }
            ("PUT", ["dp200", "settings" | "presets" | "bluetooth-name"])
            | ("POST", ["dp200", "presets", _, "select"])
            | ("POST", ["dp200", "statistics", "clear"]) => {
                if !matches!(path.as_str(), "dp200/settings" | "dp200/presets") {
                    self.idle()?;
                }
                self.guard(string(&b, "expectedSessionId")?)?;
                let d = self.device.as_mut().ok_or(REFUSED)?;
                if d.automation_verifying() {
                    return Err(BUSY);
                }
                let result = d.change(&parts[1..], &b);
                if d.uncertain && self.run.take().is_some() {
                    self.event("ERROR", "设备事务未确认，自动化已停止，未重试");
                }
                extra = result?;
            }
            _ => return Err(NOT_FOUND),
        }
        let mut response = self.receipt(correlation.as_deref());
        response
            .as_object_mut()
            .unwrap()
            .append(extra.as_object_mut().unwrap());
        Ok(match confirmation {
            Some(rx) => Reply::Pending(response, rx),
            None => Reply::Json(response),
        })
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use sdk::tests::{expire, fake, monitor_error, queue_meter, read_error, write_count};
    pub(crate) fn connected() -> Engine {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        let mut d = fake();
        d.transport = "BLE";
        sdk::tests::use_gate(&mut d, e.interlock.clone());
        e.device = Some(d);
        e.session();
        e
    }
    fn poll(e: &mut Engine) {
        e.last_poll = Instant::now() - Duration::from_millis(50);
        e.tick();
    }
    fn session_call(e: &mut Engine, method: &str, path: &str) -> Result<Value> {
        e.dispatch(Call {
            expires: Instant::now() + Duration::from_secs(18),
            method: method.into(),
            path: path.into(),
            query: Default::default(),
            body: json!({"expectedSessionId":e.session}),
            replay: None,
        })?
        .into_json()
    }
    #[test]
    fn status_in_middle_of_batch_retains_real_post_window_without_meter_copies() {
        let mut e = connected();
        let mut rules = json!(e.cfg.rules);
        rules["autoSave"] = json!(false);
        rules["preTriggerSeconds"] = json!(0.02);
        rules["postTriggerSeconds"] = json!(0.03);
        rules["conditions"][0]["signal"] = json!("Temperature");
        rules["conditions"][0]["durationMilliseconds"] = json!(0);
        e.cfg.rules = parse(&rules).unwrap();
        e.trigger.arm(&e.cfg.rules, &e.history);
        let base = Utc::now();
        let row = |i| Sample {
            timestamp: base + chrono::TimeDelta::milliseconds(i),
            voltage: i as f64,
            ..Sample::blank()
        };
        e.accept_batch(
            (0..=50).step_by(10).map(row).collect(),
            vec![row(15)],
            false,
        );
        let item = &e.trigger.list()[0];
        assert_eq!(item["sampleCount"], 5);
        assert_eq!(item["triggerIndex"], 1);
        let id = guid(item["id"].as_str().unwrap()).unwrap();
        let samples = e.trigger.rows(id).unwrap();
        assert_eq!(
            samples.iter().map(|s| s.voltage).collect::<Vec<_>>(),
            vec![0., 10., 20., 30., 40.]
        );
        assert_eq!(e.history.samples.len(), 6);
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn confirmed_clock_recovery_rotates_history_not_device_session() {
        let mut e = connected();
        let sid = e.session.clone();
        let now = Sample::blank();
        let future = Sample {
            timestamp: now.timestamp + chrono::TimeDelta::minutes(10),
            ..now
        };
        let epoch = |e: &Engine| json!(e.history.page("hardware", 0, 1, None))["epoch"].clone();
        e.push(future);
        let old = epoch(&e);
        e.trigger.arm(&e.cfg.rules, &e.history);
        e.accept_batch(vec![now], vec![], false);
        assert_eq!(epoch(&e), old); // a single bad packet is not a clock reset
        assert!(e.history.has_reversed_time());
        e.accept_batch(vec![now], vec![], true);
        assert_ne!(epoch(&e), old);
        assert!(e.trigger.armed && !e.history.has_reversed_time());
        assert_eq!(e.history.samples.len(), 1);
        assert_eq!(e.session, sid);
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn point_events_are_bounded_and_never_evict_system_warnings() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        e.sim = Some(Sim::new(&e.cfg));
        e.session();
        e.cfg.programs["sweep"] = json!({"target":"Voltage","start":0.,"stop":12.,"step":0.1,
            "dwellSeconds":0.,"outputOffAtEnd":false});
        e.log("WARN", "system marker");
        e.start_program("sweep").unwrap();
        for _ in 0..122 {
            e.step();
        }
        assert!(e.run.is_none());
        assert_eq!(e.status, "已完成");
        assert_eq!(e.events.len(), 100);
        assert!(
            e.events[98]["message"]
                .as_str()
                .unwrap()
                .starts_with("扫描 121/121")
        );
        assert_eq!(e.events[99]["message"], "已完成");
        assert_eq!(e.logs.len(), 5);
        assert_eq!(e.logs[2]["message"], "system marker");
    }
    #[test]
    fn simulation_log_precision_keeps_fractional_settings() {
        for x in [0.00005, 0.20005, 1.025, 30.0, f64::MAX, f64::MIN_POSITIVE] {
            for precision in 1..=3 {
                let text = sim_value(x, precision);
                assert!(text.len() < 32);
                assert_eq!(text.parse::<f64>().unwrap(), x);
            }
        }
    }
    #[test]
    fn simulation_manual_logs_are_confirmed_and_redacted() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        e.sim = Some(Sim::new(&e.cfg));
        e.session();
        let call = |e: &mut Engine, method: &str, path: &str, mut body: Value| {
            body["expectedSessionId"] = json!(e.session);
            e.dispatch(Call {
                expires: Instant::now() + Duration::from_secs(18),
                method: method.into(),
                path: path.into(),
                query: Default::default(),
                body,
                replay: None,
            })?
            .into_json()
        };
        let start = e.logs.len();
        call(
            &mut e,
            "PUT",
            "control/setpoints",
            json!({"voltage":5.125,"current":0.6}),
        )
        .unwrap();
        for profile in 0..=2 {
            call(
                &mut e,
                "DESKTOP",
                "simulation-load",
                json!({"profile":profile,"ohms":4.5}),
            )
            .unwrap();
        }
        call(
            &mut e,
            "PUT",
            "control/limits",
            json!({"ovp":6,"ocp":3,"opp":10}),
        )
        .unwrap();
        e.cfg.presets[0] =
            parse(&json!({"name":"private-name","voltage":4,"current":1,"enabled":true})).unwrap();
        session_call(&mut e, "POST", "settings/presets/0/apply").unwrap();
        call(&mut e, "PUT", "control/output", json!({"enabled":true})).unwrap();
        let messages: Vec<_> = e
            .logs
            .iter()
            .skip(start)
            .map(|row| {
                assert_eq!(row["level"], "INFO");
                row["message"].as_str().unwrap()
            })
            .collect();
        assert_eq!(
            messages,
            [
                "电压与电流设定已确认：设定电压 5.125 V / 设定电流 0.600 A（仿真）",
                "仿真负载已更新：恒阻 4.50 Ω",
                "仿真负载已更新：脉冲",
                "仿真负载已更新：阶梯",
                "保护限值 OVP 6.0 V / OCP 3.0 A / OPP 10.0 W（仿真）",
                "本地快捷预设已应用至仿真：设定电压 4.000 V / 设定电流 1.000 A（仿真）",
                "已确认开启输出（仿真）",
            ]
        );
        let cursor = e.log_cursor;
        assert_eq!(
            call(
                &mut e,
                "PUT",
                "control/limits",
                json!({"ovp":0,"ocp":3,"opp":10})
            ),
            Err(INVALID)
        );
        assert_eq!(
            call(
                &mut e,
                "DESKTOP",
                "simulation-load",
                json!({"profile":3,"ohms":4})
            ),
            Err(INVALID)
        );
        e.sim.as_mut().unwrap().fault = Some("OVP");
        assert_eq!(
            call(
                &mut e,
                "PUT",
                "control/setpoints",
                json!({"voltage":2,"current":1})
            ),
            Err(Error(409, "fault_latched"))
        );
        assert_eq!(
            session_call(&mut e, "POST", "settings/presets/0/apply"),
            Err(Error(409, "fault_latched"))
        );
        assert_eq!(e.log_cursor, cursor);
    }
    #[test]
    fn simulation_automation_step_has_no_manual_log() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        e.sim = Some(Sim::new(&e.cfg));
        e.session();
        e.cfg.programs["sequence"]["groups"][0]["steps"] = json!([
            {"name":"hold", "voltage":22., "current":3., "output":true, "dwellSeconds":60.}
        ]);
        e.start_program("sequence").unwrap();
        let cursor = e.log_cursor;
        e.step();
        assert_eq!(e.sim.as_ref().unwrap().v, 22.);
        assert_eq!(e.log_cursor, cursor);
    }
    #[test]
    fn simulation_shutdown_keeps_manual_pair_not_an_automation_step_or_output() {
        let root = std::env::temp_dir().join(id());
        let mut e = Engine::new(root.clone(), true);
        e.cfg.programs["sequence"]["groups"][0]["steps"] = json!([
            {"name":"hold", "voltage":22., "current":3., "output":true, "dwellSeconds":60.}
        ]);
        e.cfg.save(&root).unwrap();
        e.sim = Some(Sim::new(&e.cfg));
        e.session();
        e.manual_setpoints(7.5, 0.6).unwrap();
        e.start_program("sequence").unwrap();
        e.step();
        let state = e.state();
        assert_eq!(state["voltageSetpoint"], 22.);
        assert_eq!(state["outputOn"], true);
        assert_eq!(e.cfg.settings()["voltageSetpoint"], 7.5);
        e.shutdown();
        let next = Sim::new(&Config::load(&root, None).unwrap().0);
        assert_eq!((next.v, next.i, next.on), (7.5, 0.6, false));
    }
    #[test]
    fn failed_load_does_not_replace_corrupt_settings_on_exit() {
        let root = std::env::temp_dir().join(id());
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("settings.rust.json");
        std::fs::write(&path, b"{broken").unwrap();
        let mut e = Engine::new(root.clone(), true);
        assert_eq!(e.logs.back().unwrap()["level"], "WARN");
        e.sim = Some(Sim::new(&e.cfg));
        e.session();
        e.manual_setpoints(7.5, 0.6).unwrap();
        e.shutdown();
        assert_eq!(std::fs::read(path).unwrap(), b"{broken");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
    }
    #[test]
    fn settings_failure_and_external_edits_block_all_persistence_without_touching_monitor() {
        for failed in [true, false] {
            let mut e = connected();
            let root = e.root.clone();
            let path = root.join("settings.rust.json");
            std::fs::create_dir_all(&root).unwrap();
            let external = b"invalid settings";
            std::fs::write(&path, external).unwrap();
            if failed {
                let mut reloaded = Engine::new(root.clone(), true);
                std::mem::swap(&mut reloaded.cfg, &mut e.cfg);
            }
            let before = json!(e.cfg);
            assert!(e.device.as_ref().unwrap().ready());
            for (method, route, body) in [
                ("POST", "settings/save", json!({})),
                (
                    "PUT",
                    "settings/refresh",
                    json!({"meterIndex":2,"waveIndex":2}),
                ),
                (
                    "PUT",
                    "settings/presets/1",
                    json!({"name":"新版","voltage":1.,"current":2.,"enabled":true}),
                ),
                (
                    "PUT",
                    "automation/programs/timer",
                    json!({"totalSeconds":3.,"outputOffAtEnd":true}),
                ),
                ("PUT", "trigger/config", json!(e.cfg.rules)),
            ] {
                let err = e
                    .dispatch(Call {
                        expires: Instant::now() + Duration::from_secs(18),
                        method: method.into(),
                        path: route.into(),
                        query: Default::default(),
                        body,
                        replay: None,
                    })
                    .err();
                assert_eq!(
                    err,
                    Some(if failed {
                        config::UNREADABLE
                    } else {
                        config::CHANGED
                    }),
                    "{route}"
                );
                assert_eq!(json!(e.cfg), before);
                assert_eq!(std::fs::read(&path).unwrap(), external);
                assert!(e.device.as_ref().unwrap().ready());
                assert_eq!(write_count(), 0);
            }
        }
    }
    #[test]
    fn desktop_log_tracks_rollover_and_clear_while_http_keeps_its_200_limit() {
        let mut e = connected();
        let cursor = e.log_cursor;
        for i in 0..1023 {
            e.log("INFO", &format!("事件 {i}"));
        }
        let page = |e: &Engine, cursor: u64| e.log_page(&json!({"cursor":cursor})).unwrap();
        let oldest = cursor + 23;
        let end = cursor + 1023;
        let first = page(&e, 0);
        assert_eq!(first["oldest"], oldest);
        assert_eq!(first["end"], end);
        assert_eq!(first["entries"][0]["message"], "事件 23");
        for i in 0..10 {
            let batch = page(&e, oldest + i * 100);
            assert_eq!(batch["entries"].as_array().unwrap().len(), 100);
            assert_eq!(
                batch["entries"][99]["message"],
                format!("事件 {}", 122 + i * 100)
            );
        }
        let http = |e: &mut Engine, n: &str| {
            e.dispatch(Call {
                expires: Instant::now() + Duration::from_secs(18),
                method: "GET".into(),
                path: "logs".into(),
                query: HashMap::from([("limit".into(), n.to_owned())]),
                body: Value::Null,
                replay: None,
            })
            .and_then(Reply::into_json)
        };
        assert_eq!(http(&mut e, "201"), Err(INVALID));
        let rows = http(&mut e, "200").unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 200);
        assert_eq!(rows[0]["message"], "事件 823");
        assert_eq!(rows[0].as_object().unwrap().len(), 3);
        assert_eq!(page(&e, end)["entries"], json!([]));
        e.dispatch(Call {
            expires: Instant::now() + Duration::from_secs(18),
            method: "DESKTOP".into(),
            path: "clear-host-logs".into(),
            query: Default::default(),
            body: json!({}),
            replay: None,
        })
        .unwrap();
        for _ in 0..100 {
            e.log("WARN", &"🧪\r\n".repeat(600));
        }
        let batch = page(&e, oldest);
        assert_eq!(batch["oldest"], end);
        assert_eq!(batch["entries"][0]["message"], "🧪".repeat(512));
        assert!(batch.to_string().len() < 250 * 1024);
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn cooperative_presets_recheck_the_session_and_handle_without_running_plan_steps() {
        for cause in ["complete", "rotate", "lost", "due", "meter-error"] {
            let mut e = connected();
            let sid = e.session.clone();
            let mut turns = 0;
            let call = Call {
                expires: Instant::now() + Duration::from_secs(18),
                method: "GET".into(),
                path: "dp200/presets".into(),
                query: HashMap::from([("expectedSessionId".into(), sid.clone())]),
                body: Value::Null,
                replay: None,
            };
            let response = e
                .dispatch_yielding(call, &mut |e| {
                    turns += 1;
                    if turns == 4 {
                        match cause {
                            "rotate" => e.session(),
                            "due" => e.start_program("sweep").unwrap(),
                            "lost" | "meter-error" => {
                                monitor_error(if cause == "lost" { -4 } else { -3 });
                                e.last_poll = Instant::now() - Duration::from_millis(50);
                            }
                            _ => (),
                        }
                    }
                    Ok(())
                })
                .and_then(Reply::into_json);
            match cause {
                "complete" => {
                    let data = response.unwrap();
                    assert_eq!(turns, 9);
                    assert_eq!(data["sessionId"], sid);
                    assert_eq!(data["groups"].as_array().unwrap().len(), 10);
                    assert_eq!(data["activeIndex"], 0);
                    assert_eq!(data["revision"].as_str().unwrap().len(), 32);
                }
                "rotate" => assert_eq!(response, Err(STALE_SESSION)),
                "lost" => {
                    assert!(response.is_err() && !e.live());
                    assert_eq!(
                        e.logs
                            .iter()
                            .filter(|v| v["message"] == "会话已结束")
                            .count(),
                        1
                    );
                }
                "due" => assert_eq!(response, Err(BUSY)),
                _ => assert!(response.is_err() && e.session == sid && e.live() && !e.measuring()),
            }
            assert_eq!(write_count(), 0);
        }
    }
    #[test]
    fn emergency_can_confirm_off_without_resuming_paused_measurement() {
        let mut e = connected();
        e.apply(None, None, Some(true)).unwrap();
        let old = e.session.clone();
        session_call(&mut e, "DESKTOP", "stop-measure").unwrap();
        assert_ne!(old, e.session);
        assert!(e.state()["outputOn"].is_null());
        let stop = e.interlock.reserve_test_stop(&e.session);
        let reply = session_call(&mut e, "POST", "control/emergency-stop").unwrap();
        drop(stop);
        assert_eq!(reply["state"]["outputOn"], false);
        assert_eq!(reply["state"]["offReadbackOnly"], true);
        assert_eq!(reply["state"]["monitorPaused"], true);
        assert_eq!(e.state()["controlSurface"], "none");
        assert!(!e.measuring());
        assert!(session_call(&mut e, "POST", "recording/start").is_err());
        assert!(e.apply(None, None, Some(true)).is_err());
        expire(e.device.as_mut().unwrap());
        assert!(e.state()["outputOn"].is_null());
        assert_eq!(write_count(), 2);
    }
    fn pending_sequence() -> Engine {
        let mut e = connected();
        e.cfg.programs["sequence"]["groups"][0]["steps"] = json!([
            {"name":"on", "voltage":4., "current":null, "output":true, "dwellSeconds":0.1},
            {"name":"next", "voltage":3., "current":null, "output":true, "dwellSeconds":1.}
        ]);
        e.start_program("sequence").unwrap();
        sdk::tests::fail_first_readback(-7);
        e.step();
        let v = e.state();
        assert_eq!(v["writeVerificationPending"], true);
        assert_eq!(v["writeUnconfirmed"], false);
        assert_eq!(v["controlSurface"], "none");
        assert!(v["fault"].is_null());
        assert_eq!(v["automationProgress"], 0.);
        assert_eq!(write_count(), 1);
        e
    }
    #[test]
    fn poll_does_not_confirm_or_abort_an_acknowledged_step() {
        let mut e = pending_sequence();
        queue_meter(); // The queue now matches the target, but is not confirmation.
        poll(&mut e);
        assert_eq!(e.state()["writeVerificationPending"], true);
        assert_eq!(e.state()["automationProgress"], 0.);
        assert_eq!(session_call(&mut e, "PUT", "dp200/settings"), Err(BUSY));
        let query = HashMap::from([("expectedSessionId".into(), e.session.clone())]);
        for path in ["dp200/settings", "dp200/presets"] {
            assert!(matches!(e.get(path, &query, &mut |_| Ok(())), Err(BUSY)));
        }
        sdk::tests::make_verification_due(e.device.as_mut().unwrap());
        e.step();
        let v = e.state();
        assert_eq!(v["writeUnconfirmed"], false);
        assert_eq!(v["writeVerificationPending"], false);
        // Progress counts completed dwells, not acknowledged commands.
        assert_eq!(v["automationProgress"], 0.);
        let run = e.run.as_ref().unwrap();
        assert!(
            run.current_step(Instant::now())
                .unwrap()
                .ends_with("1/2 · on")
        );
        assert!(!run.due());
        assert_eq!(v["controlSurface"], "dp200-dedicated-edit");
        assert!(
            e.events.back().unwrap()["message"]
                .as_str()
                .unwrap()
                .contains("只读复核")
        );
        e.step();
        assert_eq!(write_count(), 1);
    }
    #[test]
    fn failed_confirmation_locks_ordinary_edits_without_inventing_hardware_fault() {
        let mut e = pending_sequence();
        queue_meter();
        read_error(-7);
        sdk::tests::make_verification_due(e.device.as_mut().unwrap());
        poll(&mut e);
        read_error(0);
        queue_meter();
        poll(&mut e);
        let v = e.state();
        assert!(e.run.is_none() && v["fault"].is_null());
        assert_eq!(v["writeUnconfirmed"], true);
        assert_eq!(v["writeVerificationPending"], false);
        assert_eq!(v["controlSurface"], "none");
        assert!(e.start_program("sequence").is_err());
        assert_eq!(write_count(), 1);
    }
    #[test]
    fn stop_emergency_expiry_shutdown_and_detach_never_resume_pending_plan() {
        for reason in ["stop", "emergency", "expired", "shutdown", "disconnect"] {
            let mut e = pending_sequence();
            match reason {
                "emergency" => {
                    let stop = e.interlock.reserve_test_stop(&e.session);
                    sdk::tests::make_verification_due(e.device.as_mut().unwrap());
                    e.step();
                    assert_eq!(e.state()["writeVerificationPending"], true);
                    e.stop_output(true).unwrap();
                    drop(stop);
                }
                "stop" => e.stop_output(false).unwrap(),
                "expired" => expire(e.device.as_mut().unwrap()),
                "shutdown" => e.shutdown(),
                _ => e.close("断开"),
            }
            e.step();
            let v = e.state();
            assert!(e.run.is_none());
            assert_eq!(v["writeVerificationPending"], false, "{reason}");
            assert_eq!(v["writeUnconfirmed"], e.live());
            if matches!(reason, "stop" | "emergency") {
                assert_eq!(v["outputOn"], false);
                assert_eq!(write_count(), 2); // Explicit OFF, not a replay.
            } else {
                assert_eq!(write_count(), 1);
            }
        }
    }
    #[test]
    fn stale_automation_stop_cannot_claim_off_or_replay_a_write() {
        let mut e = connected();
        e.apply(None, None, Some(true)).unwrap();
        e.start_program("timer").unwrap();
        expire(e.device.as_mut().unwrap());
        read_error(-3);
        poll(&mut e);
        assert!(e.run.is_none());
        assert_eq!(
            session_call(&mut e, "POST", "automation/stop"),
            Err(Error(409, "operation_unconfirmed"))
        );
        read_error(0);
        queue_meter();
        poll(&mut e);
        assert_eq!(e.state()["outputOn"], true);
        assert_eq!(
            session_call(&mut e, "POST", "automation/stop"),
            Err(Error(409, "operation_unconfirmed"))
        );
        assert_eq!(write_count(), 1);
    }
    #[test]
    fn recording_survives_read_fault_and_can_be_stopped_while_waiting() {
        let mut e = connected();
        session_call(&mut e, "POST", "recording/start").unwrap();
        let sid = e.session.clone();
        let path = e
            .root
            .join("recordings")
            .join(&e.recorder.as_ref().unwrap().name);
        e.push(Sample::blank());
        monitor_error(-3);
        poll(&mut e);
        assert!(e.recorder.is_some() && !e.measuring());
        assert!(session_call(&mut e, "DESKTOP", "stop-measure").is_err());
        session_call(&mut e, "POST", "recording/stop").unwrap();
        assert!(e.recorder.is_none() && e.session == sid);
        assert_eq!(std::fs::read_to_string(path).unwrap().lines().count(), 2);
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn meter_expiry_locks_output_and_cancels_the_plan_without_destroying_the_session() {
        let mut e = connected();
        let sid = e.session.clone();
        e.start_program("sweep").unwrap();
        expire(e.device.as_mut().unwrap());
        read_error(-3);
        poll(&mut e);
        let state = e.state();
        assert_eq!(state["sessionId"], sid);
        assert_eq!(state["isConnected"], true);
        assert_eq!(state["hasTelemetry"], false);
        assert_eq!(state["controlSurface"], "none");
        assert_eq!(state["isAutomationRunning"], false);
        assert!(state["outputOn"].is_null() && state["voltageSetpoint"].is_null());
        assert!(e.latest().is_none());
        assert!(e.apply(None, None, Some(true)).is_err());
        assert!(e.start_program("sweep").is_err());
        read_error(0);
        queue_meter();
        poll(&mut e);
        assert_eq!(e.session, sid);
        assert!(e.measuring());
        assert!(e.run.is_none());
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn temporary_read_error_during_dwell_cannot_dispatch_an_unverified_step() {
        let mut e = connected();
        e.start_program("timer").unwrap();
        e.step(); // Timer entered its dwell; no device command.
        monitor_error(-7);
        poll(&mut e);
        assert!(!e.measuring() && e.run.is_some());
        monitor_error(0);
        std::thread::sleep(Duration::from_millis(170));
        queue_meter();
        poll(&mut e);
        assert!(e.measuring() && e.run.is_some());
        assert_eq!(write_count(), 0);
        let mut e = connected();
        e.start_program("sweep").unwrap();
        monitor_error(-3);
        poll(&mut e); // First step is due, so it must not be sent or retried.
        assert!(e.live() && e.run.is_none());
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn fresh_reply_after_blocked_worker_does_not_catch_up_old_automation() {
        let mut e = connected();
        e.start_program("sweep").unwrap();
        expire(e.device.as_mut().unwrap());
        queue_meter();
        poll(&mut e);
        assert!(e.measuring() && e.run.is_none());
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn lost_trigger_and_teardown_only_for_real_loss_not_a_read_timeout() {
        let mut e = connected();
        let sid = e.session.clone();
        let mut rules = json!(e.cfg.rules);
        rules["autoSave"] = json!(false);
        rules["conditions"][0]["signal"] = json!("ConnectionLoss");
        rules["conditions"][0]["threshold"] = json!(0.5);
        rules["conditions"][0]["durationMilliseconds"] = json!(0);
        e.cfg.rules = parse(&rules).unwrap();
        e.trigger.arm(&e.cfg.rules, &e.history);
        monitor_error(-3);
        poll(&mut e);
        assert_eq!(e.session, sid);
        assert_eq!(e.trigger.list(), json!([]));
        assert!(e.trigger.armed);
        monitor_error(-4);
        std::thread::sleep(Duration::from_millis(170));
        poll(&mut e);
        assert_eq!(e.session, "none");
        assert_eq!(e.trigger.list().as_array().unwrap().len(), 1);
        assert!(!e.trigger.armed);
        assert!(
            e.logs
                .iter()
                .any(|v| v["message"].as_str().unwrap().contains("SDK -4"))
        );
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn disconnected_during_resume_is_not_a_permanent_paused_session() {
        let mut e = connected();
        e.device.as_mut().unwrap().pause().unwrap();
        read_error(-4);
        let result = e.dispatch(Call {
            expires: Instant::now() + Duration::from_secs(18),
            method: "DESKTOP".into(),
            path: "resume-measure".into(),
            query: Default::default(),
            body: json!({"expectedSessionId":e.session}),
            replay: None,
        });
        assert!(result.is_err());
        assert!(!e.live());
        assert_eq!(write_count(), 0);
    }

    fn simulate_open(
        e: &mut Engine,
        res: Result<sdk::Session>,
    ) -> tokio::sync::oneshot::Receiver<Result<Value>> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        e.opening = Some(Opening {
            worker: std::thread::spawn(move || res),
            reply: Some(DiscoveryReply {
                tx,
                expires: Instant::now() + Duration::from_secs(18),
            }),
        });
        rx
    }
    fn await_install(e: &mut Engine) {
        let started = Instant::now();
        while e.opening.is_some() {
            e.discovery();
            assert!(started.elapsed() < Duration::from_secs(3));
            std::thread::yield_now();
        }
    }
    #[test]
    fn manual_open_only_confirms_an_installed_session() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        let mut rx = simulate_open(&mut e, Ok(fake()));
        assert_eq!(e.ready(), Err(BUSY));
        assert_eq!(e.state()["isBusy"], true);
        assert!(!e.live());
        assert!(matches!(
            rx.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
        await_install(&mut e);
        let result = rx.blocking_recv().unwrap().unwrap();
        assert!(e.live());
        assert_eq!(result["sessionId"], e.session);
        assert_eq!(result["outcome"], "confirmed");
        assert_eq!(result["state"]["isBusy"], false);
        assert_eq!(result["state"]["isConnected"], true);
    }
    #[test]
    fn manual_open_propagates_specific_error_without_session() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        let reason = Error(409, "stale_device");
        let rx = simulate_open(&mut e, Err(reason));
        await_install(&mut e);
        assert_eq!(rx.blocking_recv().unwrap(), Err(reason));
        assert_eq!(e.ready(), Ok(()));
        assert_eq!(e.session, "none");
    }
    #[test]
    fn abandoned_open_drops_success_without_install_or_retry() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        drop(simulate_open(&mut e, Ok(fake())));
        await_install(&mut e);
        assert!(!e.live());
        assert_eq!(e.ready(), Ok(()));
        assert_eq!(e.session, "none");
    }
    #[test]
    fn expired_manual_open_is_rejected_even_if_http_has_not_polled_again() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        let rx = simulate_open(&mut e, Ok(fake()));
        e.opening.as_mut().unwrap().reply.as_mut().unwrap().expires = Instant::now();
        await_install(&mut e);
        assert_eq!(rx.blocking_recv().unwrap(), Err(UNKNOWN));
        assert!(!e.live());
        assert_eq!(e.session, "none");
    }
    #[test]
    fn shutdown_cannot_adopt_an_opening_handle() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        let rx = simulate_open(&mut e, Ok(fake()));
        e.interlock.stop();
        e.shutdown();
        assert_eq!(rx.blocking_recv().unwrap(), Err(UNAVAILABLE));
        assert!(!e.live());
        assert!(e.opening.is_none());
    }

    #[test]
    fn shutdown_drains_startup_scan_past_stop_deadline() {
        let mut e = Engine::new(std::env::temp_dir().join(id()), true);
        let (released, done) = mpsc::channel();
        let cancel = Arc::new(AtomicBool::new(false));
        e.scanning = Some(Scan {
            startup: true,
            cancel: cancel.clone(),
            stop: None,
            worker: std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(6250));
                released.send(cancel.load(Ordering::Relaxed)).unwrap();
                Ok(vec![])
            }),
        });
        e.interlock.stop();
        e.shutdown();
        assert_eq!(done.try_recv(), Ok(true));
        assert!(e.scanning.is_none() && e.opening.is_none());
        assert!(!e.live());
    }

    #[test]
    fn scan_stop_does_not_confirm_early_or_block_state_and_never_reenables_startup() {
        for outcome in ["ok", "failed", "timeout", "abandoned"] {
            let mut e = Engine::new(std::env::temp_dir().join(id()), true);
            // Gate a fake worker instead of loading the SDK.
            let (tx, rx) = mpsc::channel();
            e.scanning = Some(Scan {
                startup: true,
                cancel: Arc::default(),
                worker: std::thread::spawn(move || rx.recv().unwrap()),
                stop: None,
            });
            e.offline = false;
            let stop = || Call {
                expires: Instant::now() + Duration::from_secs(18),
                method: "POST".into(),
                path: "ble/scan/stop".into(),
                body: json!({}),
                query: Default::default(),
                replay: None,
            };
            let Reply::Discovery(mut reply) = e.dispatch(stop()).unwrap() else {
                panic!()
            };
            assert_eq!(e.state()["isScanning"], true);
            assert!(!e.scanning.as_ref().unwrap().startup);
            assert!(e.scanning.as_ref().unwrap().cancel.load(Ordering::Relaxed));
            assert_eq!(e.dispatch(stop()).and_then(Reply::into_json), Err(BUSY));
            e.discovery();
            assert!(matches!(
                reply.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ));
            if outcome == "timeout" {
                e.scanning.as_mut().unwrap().stop.as_mut().unwrap().expires = Instant::now();
                e.discovery();
                assert_eq!(reply.try_recv(), Ok(Err(SCAN_FAILED)));
                assert!(e.scanning.is_some());
                assert_eq!(e.ready(), Err(BUSY));
            } else if outcome == "abandoned" {
                reply.close();
            }
            tx.send(if outcome == "failed" {
                Err(UNAVAILABLE)
            } else {
                Ok(vec![])
            })
            .unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            while e.scanning.is_some() {
                assert!(Instant::now() < deadline);
                e.discovery();
                std::thread::yield_now();
            }
            assert!(e.opening.is_none());
            if outcome == "ok" {
                let value = reply.blocking_recv().unwrap().unwrap();
                assert_eq!(value["state"]["isScanning"], false);
                assert_eq!(value["outcome"], "confirmed");
            } else if outcome == "failed" {
                assert_eq!(reply.blocking_recv().unwrap(), Err(SCAN_FAILED));
            }
        }
    }
}
