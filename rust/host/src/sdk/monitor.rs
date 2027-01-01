//! ATK-DP 1.1.0 §3.1.16–18: monitor_read drains a queue without waiting.
//! A stalled producer, an expired meter and an invalid handle are distinct.
//! Recovery stays on the same handle and never replays a device transaction.
use super::*;

pub(super) const DISCONNECTED: i32 = -4;
const PROBE_AFTER: Duration = Duration::from_millis(2300);
pub(super) const PROBE_TIMEOUT_MS: u32 = 550;
const PROBE_INTERVAL: Duration = Duration::from_secs(2);
const FRESH_FOR: Duration = Duration::from_secs(3);
const LINK_TIMEOUT: Duration = Duration::from_secs(12);
const RESTART_INTERVAL: Duration = Duration::from_secs(10);
const RETRY_DELAY: Duration = Duration::from_millis(150);
const WARN_INTERVAL: Duration = Duration::from_secs(10);

type Poll<T> = std::result::Result<T, String>;

pub(super) enum ReadIssue {
    Sdk(i32),
    Invalid(&'static str),
}

#[derive(PartialEq, Eq)]
pub(super) enum Stream {
    Running,
    RestartPending,
    AwaitingFrame,
}

pub(super) struct Monitor {
    interval: u32,
    rate: u32,
    // Monotonic local clocks only. A read of the realtime register proves
    // liveness but does NOT prove the background producer has resumed.
    last_frame: Instant,
    last_wave: Option<Instant>,
    last_probe: Option<Instant>,
    last_restart: Option<Instant>,
    retry_at: Option<Instant>,
    // The user still wants to measure, but a restart has stopped the producer.
    // Never drain its old queue after monitor_stop, even on a failed start.
    pub(super) stream: Stream,
    pub(super) invalid: bool,
    pub(super) failed_probes: u32,
    last_code: Option<i32>,
    rejected: u32,
    restarts: u32,
    probe_count: u32,
    degraded: bool,
    warnings: HashMap<&'static str, Instant>,
    last_recovery: Option<Instant>,
    notices: Vec<(&'static str, String)>,
}
impl Default for Monitor {
    fn default() -> Self {
        Self {
            interval: 200,
            rate: 50,
            last_frame: Instant::now(),
            last_wave: None,
            last_probe: None,
            last_restart: None,
            retry_at: None,
            stream: Stream::Running,
            invalid: false,
            failed_probes: 0,
            last_code: None,
            rejected: 0,
            restarts: 0,
            probe_count: 0,
            degraded: false,
            warnings: HashMap::new(),
            last_recovery: None,
            notices: Vec::new(),
        }
    }
}

impl Session {
    pub(super) fn check_device(&self, stage: &'static str, code: i32) -> Result<()> {
        if code == DISCONNECTED {
            self.disconnected.set(Some(stage));
        }
        check(code == 0)
    }
    pub fn disconnect_reason(&self) -> Option<String> {
        self.disconnected
            .get()
            .map(|stage| self.lost_message(stage))
    }
    fn lost_message(&self, stage: &str) -> String {
        format!(
            "{stage}：SDK -4，设备已断开或句柄失效（{}）",
            self.context()
        )
    }
    pub fn refresh(&mut self, hz: u32, ms: u32) -> Result<()> {
        self.interlock.writable(false)?;
        // The BLE SDK combines status and waveform queries, with a 200 ms floor.
        let interval = if self.transport == "BLE" {
            ms.max(200)
        } else {
            ms
        };
        if self.monitor {
            // Reconfiguration is not a manual pause. Keep polling even if the
            // producer stops but the requested replacement cannot be started.
            // A recovery then reuses the last *confirmed* parameters.
            if self.health.stream == Stream::RestartPending {
                return Err(BUSY);
            }
            if (interval, hz) == (self.health.interval, self.health.rate) {
                return Ok(());
            }
            self.health.stream = Stream::AwaitingFrame;
            let rc = unsafe { (self.api.monitor_stop)(self.handle) };
            if rc != 0 {
                self.health.degraded = true;
                let _ = self.sdk_error("切换采集参数：停止监控", rc);
                return self.check_device("切换采集参数：停止监控", rc);
            }
            self.health.stream = Stream::RestartPending;
            self.health.degraded = true;
            self.health.last_restart = None;
            self.interlock.writable(false)?;
        }
        let rc = unsafe { (self.api.monitor_start)(self.handle, interval, 1, hz, 4096) };
        if rc != 0 {
            if self.monitor {
                let _ = self.sdk_error("切换采集参数：启动监控", rc);
            }
            return self.check_device("启动采集", rc);
        }
        if !self.monitor {
            self.health = Monitor::default();
        }
        self.health.interval = interval;
        self.health.rate = hz;
        self.health.retry_at = None;
        self.health.degraded = false;
        self.health.stream = Stream::AwaitingFrame;
        self.last = None;
        self.verified_off = false;
        self.monitor = true;
        // Starting the queue does not produce a new measurement.
        Ok(())
    }
    fn meter_age(&self) -> Duration {
        let local = self.updated.elapsed();
        let stamp = self.meter.stamp;
        if stamp == 0 {
            return local;
        }
        let age = Utc::now().timestamp_millis().saturating_sub(stamp);
        // An SDK sample can have already spent time in the queue when drained.
        // Don't let an adjusted wall clock rejuvenate it or accept a future stamp.
        let sdk = if stamp > 0 && age >= 0 {
            Duration::from_millis(age as u64)
        } else {
            FRESH_FOR
        };
        local.max(sdk)
    }
    pub fn expired(&self) -> bool {
        // Direct reads can keep the meter current even while the producer is
        // dead. Never let them prolong an automation dwell indefinitely.
        self.meter_age() >= FRESH_FOR || self.health.last_frame.elapsed() >= FRESH_FOR
    }
    pub fn has_off_readback(&self) -> bool {
        self.verified_off
            && self.disconnected.get().is_none()
            && !self.health.invalid
            && !self.meter.on()
            && self.meter_age() < FRESH_FOR
    }
    pub fn ready(&self) -> bool {
        self.monitor
            && self.disconnected.get().is_none()
            && self.health.stream == Stream::Running
            && !self.health.invalid
            && self.meter.valid()
            && !self.expired()
    }
    pub fn status_text(&self) -> &'static str {
        if !self.monitor {
            "已暂停采集"
        } else if self.health.stream == Stream::RestartPending {
            "采集重启未完成，等待恢复"
        } else if !self.ready() {
            "仪表数据暂不可用，等待恢复"
        } else if self.health.degraded {
            "监控恢复中 · 只读回查仪表"
        } else {
            "采集中"
        }
    }
    pub fn diagnostic_stats(&self) -> Value {
        let h = &self.health;
        json!({"droppedSamples":self.dropped,"channelState":self.meter.channel,
            "protection":self.meter.fault,"sample":self.ready().then(||self.meter.sample()),
            "meterAgeMs":self.meter_age().as_millis(),
            "waveAgeMs":h.last_wave.map(|at|at.elapsed().as_millis()),
            "lastSdkCode":h.last_code,"rejectedSamples":h.rejected,
            "probeCount":h.probe_count,"monitorRestarts":h.restarts})
    }
    pub fn take_notices(&mut self) -> Vec<(&'static str, String)> {
        std::mem::take(&mut self.health.notices)
    }
    fn context(&self) -> String {
        let wave = self.health.last_wave.map_or_else(
            || "未收到".into(),
            |at| format!("{}ms", at.elapsed().as_millis()),
        );
        format!(
            "{} · 仪表 {}ms，波形 {}，丢样 {}，异常 {}",
            self.transport,
            self.meter_age().as_millis(),
            wave,
            self.dropped,
            self.health.rejected
        )
    }
    fn warn(&mut self, reason: &'static str) {
        self.warn_at(reason, reason);
    }
    fn warn_at(&mut self, stage: &'static str, reason: &str) {
        // A burst of dropped samples must not mask a probe or restart failure.
        if self
            .health
            .warnings
            .get(stage)
            .is_some_and(|t| t.elapsed() < WARN_INTERVAL)
        {
            return;
        }
        self.health.warnings.insert(stage, Instant::now());
        self.health
            .notices
            .push(("WARN", format!("{reason}（{}）", self.context())));
    }
    // SDK details are thread-local and may contain an address or a path. Only
    // translate known categories; never forward the raw SDK string to the UI.
    fn sdk_error(&mut self, stage: &'static str, code: i32) -> Poll<()> {
        self.health.last_code = Some(code);
        let kind = match code {
            DISCONNECTED => return Err(self.lost_message(stage)),
            -1 => "参数无效",
            -2 => "未找到设备",
            -3 => "超时或取消",
            -5 => "不支持",
            -6 => "缓冲区不足",
            -7 => "设备忙",
            _ => {
                let mut buf = [0u8; 1024];
                let mut need = 0;
                let rc =
                    unsafe { (self.api.last_error)(buf.as_mut_ptr(), buf.len() as u32, &mut need) };
                let detail = if rc == 0 {
                    cstr(&buf).unwrap_or("").to_ascii_lowercase()
                } else {
                    String::new()
                };
                if detail.contains("timeout")
                    || detail.contains("timed out")
                    || detail.contains("超时")
                {
                    "读取超时"
                } else if detail.contains("disconnect") || detail.contains("断开") {
                    "链路异常"
                } else {
                    "读取异常"
                }
            }
        };
        self.warn_at(stage, &format!("{stage}：SDK {code}（{kind}），保留会话"));
        Ok(())
    }
    pub(super) fn read_with_timeout(
        &self,
        timeout: u32,
        probe: bool,
    ) -> std::result::Result<Meter, ReadIssue> {
        let mut m = Meter {
            size: size_of::<Meter>() as u32,
            ..Default::default()
        };
        let rc = unsafe { (self.api.get_realtime)(self.handle, &mut m, timeout) };
        if rc != 0 {
            return Err(ReadIssue::Sdk(rc));
        }
        if let Some(reason) = m.invalid_field() {
            return Err(ReadIssue::Invalid(reason));
        }
        let now = Utc::now().timestamp_millis();
        if !m.fresh(now) {
            return Err(ReadIssue::Invalid("仪表时间戳过期或超前"));
        }
        // When Windows UTC moves backwards, the old accepted timestamp can
        // lie in the future. Only an explicit, fresh read-only probe may reset
        // that baseline; queued rows and transaction readbacks never can.
        if m.stamp > 0 && m.stamp < self.meter.stamp && !(probe && self.meter.stamp > now) {
            return Err(ReadIssue::Invalid("仪表时间戳乱序"));
        }
        Ok(m)
    }
    // Only restart an actually stalled queue after a successful fresh read on
    // the same handle. Do not call pause()/resume(): they change UI intent.
    fn restart_stream(&mut self) -> Poll<()> {
        if self
            .health
            .last_restart
            .is_some_and(|t| t.elapsed() < RESTART_INTERVAL)
            || self.interlock.writable(false).is_err()
        {
            return Ok(());
        }
        self.health.last_restart = Some(Instant::now());
        if self.health.stream != Stream::RestartPending {
            // Even a failed stop is not proof of a healthy monitor. Permit
            // draining only, never control, until the producer sends a frame.
            self.health.stream = Stream::AwaitingFrame;
            let rc = unsafe { (self.api.monitor_stop)(self.handle) };
            if rc != 0 {
                return self.sdk_error("停止异常监控", rc);
            }
            self.health.stream = Stream::RestartPending;
        }
        if self.interlock.writable(false).is_err() {
            return Ok(());
        }
        let h = &self.health;
        let rc = unsafe { (self.api.monitor_start)(self.handle, h.interval, 1, h.rate, 4096) };
        if rc != 0 {
            return self.sdk_error("恢复监控", rc);
        }
        self.health.stream = Stream::AwaitingFrame;
        self.health.retry_at = None;
        self.health.restarts = self.health.restarts.saturating_add(1);
        self.health.notices.push((
            "INFO",
            format!(
                "{} · 仪表回查正常，已在原连接重启采集，等待新数据",
                self.transport
            ),
        ));
        Ok(())
    }
    fn probe(&mut self, status: &mut Vec<Sample>) -> Poll<()> {
        if self
            .health
            .last_probe
            .is_some_and(|t| t.elapsed() < PROBE_INTERVAL)
            || self.interlock.writable(false).is_err()
        {
            return Ok(());
        }
        self.health.probe_count = self.health.probe_count.saturating_add(1);
        let result = self.read_with_timeout(PROBE_TIMEOUT_MS, true);
        self.health.last_probe = Some(Instant::now());
        match result {
            Ok(m) => {
                if m.stamp > 0 && m.stamp < self.meter.stamp {
                    self.last = None;
                    self.warn("本机时间回拨，已用只读回查重建仪表时间基准");
                }
                self.accept(m);
                self.poll_fault |= m.fault != 0;
                status.push(m.sample());
                if self.health.last_frame.elapsed() >= PROBE_AFTER {
                    self.restart_stream()?;
                }
            }
            Err(issue) => {
                self.health.failed_probes = self.health.failed_probes.saturating_add(1);
                match issue {
                    ReadIssue::Invalid(reason) => {
                        self.health.invalid = true;
                        self.warn_at("回查数据异常", &format!("只读回查：{reason}"));
                    }
                    ReadIssue::Sdk(rc) => self.sdk_error("只读回查", rc)?,
                }
            }
        }
        Ok(())
    }
    fn drain(&mut self) -> Poll<usize> {
        if self.health.stream == Stream::RestartPending
            || self.health.retry_at.is_some_and(|at| Instant::now() < at)
        {
            return Ok(0);
        }
        let (mut count, mut dropped) = (0, 0);
        let rc = unsafe {
            (self.api.monitor_read)(
                self.handle,
                self.packets.as_mut_ptr(),
                self.packets.len() as u32,
                &mut count,
                &mut dropped,
            )
        };
        if rc != 0 || count as usize > self.packets.len() {
            // SDK outputs are undefined on failure. Never inspect partial rows.
            self.health.retry_at = Some(Instant::now() + RETRY_DELAY);
            self.health.invalid = true;
            self.health.degraded = true;
            if rc != 0 {
                self.sdk_error("监控读取", rc)?;
            } else {
                self.warn("监控返回长度越界，已忽略此批数据");
            }
            return Ok(0);
        }
        self.health.retry_at = None;
        self.dropped = self.dropped.saturating_add(dropped);
        if dropped != 0 {
            self.warn("监控队列发生丢样");
        }
        Ok(count as usize)
    }
    pub fn poll(&mut self) -> Poll<(Vec<Sample>, Vec<Sample>)> {
        self.poll_fault = false;
        let mut status = Vec::new();
        if !self.monitor {
            return Ok((vec![], status));
        }
        let count = self.drain()?;
        let now_ms = Utc::now().timestamp_millis();
        let mut waves = 0;
        let mut interval = 0;
        let mut bad = None;
        for i in 0..count {
            let p = self.packets[i];
            match p.kind {
                1 if let Some(reason) = p.meter.invalid_field() => {
                    self.health.invalid = true;
                    self.health.degraded = true;
                    bad = Some(reason);
                }
                1 if !p.meter.fresh(now_ms)
                    || (p.meter.stamp > 0 && p.meter.stamp < self.meter.stamp) =>
                {
                    bad = Some("仪表时间戳过期或乱序，已跳过");
                }
                1 => {
                    self.poll_fault |= p.meter.fault != 0;
                    self.accept(p.meter);
                    status.push(p.meter.sample());
                    continue;
                }
                2 if (1..=1000).contains(&p.interval)
                    && (interval == 0 || interval == p.interval) =>
                {
                    interval = p.interval;
                    waves += 1;
                    continue;
                }
                2 if p.interval == 0 => bad = Some("波形间隔为零，已跳过"),
                2 if p.interval > 1000 => bad = Some("波形间隔越界，已跳过"),
                2 => bad = Some("同批波形间隔不一致，已跳过"),
                _ => bad = Some("未知监控样本，已跳过"),
            }
            self.health.rejected = self.health.rejected.saturating_add(1);
        }
        if let Some(reason) = bad {
            self.warn(reason);
        }
        let now = Instant::now();
        if waves > 0 {
            self.health.last_wave = Some(now);
        }
        if waves > 0 || !status.is_empty() {
            self.health.last_frame = now;
            self.health.stream = Stream::Running;
        }
        if self.health.degraded && !status.is_empty() && self.ready() {
            self.health.degraded = false;
            if self
                .health
                .last_recovery
                .is_none_or(|t| t.elapsed() >= WARN_INTERVAL)
            {
                self.health.last_recovery = Some(now);
                self.health.notices.push((
                    "INFO",
                    format!("{} · 监控数据已恢复，沿用原会话", self.transport),
                ));
            }
        }
        // Drain the queue and honor protection while confirming, but do not
        // let a recovery probe compete with the single transaction readback.
        if !self.automation_verifying()
            && (self.meter_age() >= PROBE_AFTER || self.health.last_frame.elapsed() >= PROBE_AFTER)
        {
            let first = !self.health.degraded;
            self.health.degraded = true;
            self.probe(&mut status)?;
            if first && self.health.failed_probes == 0 && self.health.stream == Stream::Running {
                self.warn("监控仪表更新延迟，已保留会话并检查链路");
            }
        }
        // Do not turn an empty queue or a wave-only stream into a disconnect.
        // Require both channels to be silent AND multiple failed direct reads.
        if self.updated.elapsed() >= LINK_TIMEOUT
            && self.health.last_frame.elapsed() >= LINK_TIMEOUT
            && self.health.failed_probes >= 3
        {
            return Err(format!(
                "连续无有效数据，只读回查失败 {} 次，链路超时（{}）",
                self.health.failed_probes,
                self.context()
            ));
        }
        if waves == 0 || !self.ready() {
            // Wave packets do not carry output, protection or temperature. In
            // particular do not write expired metadata into a recording.
            return Ok((vec![], status));
        }
        let dt = TimeDelta::milliseconds(interval.into());
        let mut at = Utc::now() - dt * (waves as i32 - 1);
        if let Some(last) = self.last {
            at = at.max(last + dt);
        }
        let mut result = Vec::with_capacity(waves);
        let base = self.meter.sample();
        for p in self.packets[..count]
            .iter()
            .filter(|p| p.kind == 2 && p.interval == interval)
        {
            let v = p.v as f64 / 1000.;
            let i = p.i as f64 / 1000.;
            result.push(Sample {
                timestamp: at,
                voltage: v,
                current: i,
                power: v * i,
                ..base
            });
            self.last = Some(at);
            at += dt;
        }
        Ok((result, status))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sdk::tests::{
        expire, fake, monitor_error, queue_meter, read_error, start_error, stop_error, write_count,
    };

    fn stalled() -> Session {
        let mut d = fake();
        d.transport = "BLE";
        expire(&mut d);
        d.health.last_frame = d.updated;
        d
    }
    #[test]
    fn restart_stop_failure_does_not_restore_control_after_a_live_probe() {
        let mut d = stalled();
        stop_error(-7);
        d.poll().unwrap();
        assert!(d.measuring() && d.health.stream == Stream::AwaitingFrame);
        assert!(!d.ready() && d.expired());
        assert!(d.startup().is_err());
        assert!(d.edit(Some(true), None).is_err());
        assert_eq!(d.health.last_code, Some(-7));
        queue_meter();
        d.poll().unwrap();
        assert!(d.ready());
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn failed_rate_switch_recovers_with_old_parameters_and_waits_for_producer() {
        let mut d = fake();
        d.transport = "BLE";
        // The fake SDK will only accept the last confirmed 50 Hz, 200 ms.
        assert!(d.refresh(100, 100).is_err());
        assert!(d.measuring() && !d.ready() && d.health.stream == Stream::RestartPending);
        assert_eq!((d.health.rate, d.health.interval), (50, 200));
        assert_eq!(d.refresh(10, 200), Err(BUSY));
        d.health.last_frame -= Duration::from_secs(4);
        d.poll().unwrap();
        assert_eq!(d.health.restarts, 1);
        assert!(d.health.stream == Stream::AwaitingFrame && !d.ready());
        queue_meter();
        d.poll().unwrap();
        assert!(d.ready());
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn equivalent_ble_refresh_does_not_stop_an_active_stream() {
        let mut d = fake();
        d.transport = "BLE";
        stop_error(-4);
        d.refresh(50, 100).unwrap();
        assert!(d.ready() && d.disconnect_reason().is_none());
        assert!(d.refresh(100, 200).is_err());
        assert!(d.disconnect_reason().unwrap().contains("SDK -4"));
    }
    #[test]
    fn sustained_silence_needs_time_and_failed_probes_not_a_single_slow_poll() {
        let mut d = stalled();
        read_error(-3);
        for n in 1..=3 {
            d.health.last_probe = None;
            let result = d.poll();
            assert_eq!(d.health.failed_probes, n);
            assert_eq!(result.is_err(), n == 3);
            assert!(!d.ready());
        }
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn a_live_probe_restarts_only_the_producer_and_never_claims_a_failed_restart_is_ready() {
        let mut d = stalled();
        start_error(-7);
        d.poll().unwrap();
        assert!(d.health.stream == Stream::RestartPending && !d.ready());
        assert!(d.edit(Some(true), None).is_err());
        assert_eq!(d.diagnostic_stats()["lastSdkCode"], -7);
        // Old queued data cannot be reused while restart is pending.
        queue_meter();
        assert!(d.poll().unwrap().1.is_empty());
        assert!(!d.ready());
        start_error(0);
        d.health.last_restart = None;
        d.health.last_probe = None;
        expire(&mut d);
        d.poll().unwrap();
        assert!(d.health.stream == Stream::AwaitingFrame && !d.ready());
        d.poll().unwrap();
        assert!(d.ready());
        assert_eq!(d.health.restarts, 1);
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn invalid_handle_from_either_channel_is_terminal_and_never_reopened() {
        for stage in ["监控读取", "只读回查", "恢复监控"] {
            let mut d = stalled();
            match stage {
                "监控读取" => monitor_error(-4),
                "只读回查" => read_error(-4),
                _ => start_error(-4),
            }
            let err = d.poll().unwrap_err();
            assert!(err.contains("SDK -4") && err.contains(stage));
            assert_eq!(write_count(), 0);
        }
    }
    #[test]
    fn delayed_queue_timestamp_triggers_probe_before_local_age_expires() {
        let mut d = fake();
        d.meter.stamp = Utc::now().timestamp_millis() - 2500;
        assert!(d.ready());
        d.poll().unwrap();
        assert_eq!(d.health.probe_count, 1);
        assert!(d.ready());
    }
    #[test]
    fn noisy_monitors_are_rate_limited_and_never_leak_sdk_details() {
        unsafe extern "C" fn detail(out: *mut u8, _: u32, _: *mut u32) -> i32 {
            let msg = b"timeout: 112233445566 C:/example/file.txt\0";
            unsafe { std::ptr::copy_nonoverlapping(msg.as_ptr(), out, msg.len()) };
            0
        }
        let mut d = fake();
        d.api.last_error = detail;
        for _ in 0..100 {
            monitor_error(-8);
            d.poll().unwrap();
            d.health.retry_at = None;
            monitor_error(0);
            queue_meter();
            d.poll().unwrap();
        }
        let logs = d.take_notices();
        assert_eq!(logs.len(), 2);
        assert!(logs[0].1.contains("SDK -8") && logs[0].1.contains("读取超时"));
        assert!(!logs[0].1.contains("112233") && !logs[0].1.contains("example"));
        assert!(d.ready());
        assert_eq!(write_count(), 0);
    }
}
