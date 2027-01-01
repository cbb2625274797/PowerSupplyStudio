//! ATK-DP SDK ABI 1. All access to a session is serialized by the host.
//! Only SDK discovery results may supply an open key. Never accept raw paths from IPC.
use super::*;
use chrono::TimeDelta;
use libloading::Library;
use std::cell::Cell;
use std::ffi::CString;
mod monitor;
use monitor::{Monitor, Stream};
const TIMEOUT: u32 = 1600;
const DEVICE: Error = Error(409, "operation_unconfirmed");
const STALE: Error = Error(409, "stale_revision");
fn check(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(DEVICE) }
}
fn masked_serial(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || raw == "--" {
        return None;
    }
    let len = raw.chars().count();
    if len <= 4 {
        return Some("****".into());
    }
    Some("*".repeat((len - 4).min(8)) + &raw.chars().skip(len - 4).collect::<String>())
}
fn cstr(data: &[u8]) -> Result<&str> {
    let end = data.iter().position(|&x| x == 0).ok_or(DEVICE)?;
    std::str::from_utf8(&data[..end]).map_err(|_| DEVICE)
}
#[repr(C)]
#[derive(Default, Clone, Copy, PartialEq, Debug)]
pub struct Meter {
    size: u32,
    max: u32,
    pub mv: u32,
    pub ma: u32,
    v: u32,
    i: u32,
    time: u32,
    mah: u32,
    mwh: u32,
    temp: i32,
    group: u32,
    mode: u32,
    fault: u32,
    channel: u32,
    stamp: i64,
}
#[repr(C)]
#[derive(Default, Clone, Copy)]
struct Packet {
    size: u32,
    kind: u32,
    meter: Meter,
    v: u32,
    i: u32,
    interval: u32,
}
#[repr(C)]
struct Info {
    size: u32,
    kind: u32,
    hw: u32,
    fw: u32,
    count: u32,
    flag: u32,
    year: u32,
    month: u32,
    day: u32,
    boot: u32,
    app: u32,
    serial: [u8; 128],
}
#[repr(C)]
struct Ble {
    size: u32,
    rssi: i32,
    key: [u8; 128],
    name: [u8; 256],
}
#[repr(C)]
#[derive(Default, Clone, Copy)]
struct Preset {
    size: u32,
    index: u32,
    v: u32,
    i: u32,
    ovp: u32,
    ocp: u32,
    enabled: u32,
}
// Kept on the device owner's stack, never in a long-lived session or a
// response. A cancelled read drops all groups without publishing a revision.
#[derive(Default)]
pub struct PresetRead {
    groups: Vec<Value>,
    active: Option<u32>,
}
#[repr(C)]
#[derive(Default, Clone, Copy)]
struct System {
    size: u32,
    power: u32,
    heat: u32,
    reverse: u32,
    light: u32,
    screen: u32,
    volume: u32,
    auto: u32,
    temperature: i32,
    lock: u32,
    signal: u32,
}
const _: () = {
    assert!(
        size_of::<Meter>() == 64
            && size_of::<Packet>() == 88
            && size_of::<Info>() == 172
            && size_of::<Ble>() == 392
            && size_of::<Preset>() == 28
            && size_of::<System>() == 44
    );
};
macro_rules! bindings {
    ($($field:ident($($ty:ty),*)),* $(,)?)=>{
        #[derive(Clone)]
        struct Api {
            _library:Option<std::sync::Arc<Library>>,
            $($field:unsafe extern "C" fn($($ty),*)->i32,)*
        }
        impl Api {
            fn load(path:&std::path::Path)->Result<Self>{
                // SAFETY: fixed absolute application-owned DLL. Signatures and sizes
                // match AtkDpNativeSdk.cs. The library outlives all function pointers.
                unsafe {
                    let lib=Library::new(path).map_err(|_|DEVICE)?;
                    let abi=lib.get::<unsafe extern "C" fn()->u32>(b"atk_dp_abi_version").map_err(|_|DEVICE)?;
                    check(abi()==1)?;
                    Ok(Self {
                        $($field:*lib.get(concat!("atk_dp_",stringify!($field)).as_bytes()).map_err(|_|DEVICE)?,)*
                        _library:Some(std::sync::Arc::new(lib)),
                    })
                }
            }
            fn new()->Result<Self> {
                // Keep the official SDK alive across repeated scan / disconnect cycles.
                static API:std::sync::OnceLock<Result<Api>>=std::sync::OnceLock::new();
                API.get_or_init(||Self::load(&std::env::current_exe()?.with_file_name("AtkDpNative.dll"))).clone()
            }
            #[cfg(test)]
            fn fake()->Self {
                Self { _library:None, $($field:{
                    unsafe extern "C" fn unsupported($(_: $ty),*)->i32 {-100}
                    unsupported
                },)* }
            }
        }
    }
}
bindings! {
 last_error(*mut u8,u32,*mut u32),
 discover(u32,*mut u8,u32,*mut u32,*mut u32,u32),open(*const i8,*mut u64,u32),close(u64),
 ble_scan(*const i8,u32,*mut u64,*mut u32),ble_scan_get(u64,u32,*mut Ble),ble_scan_close(u64),ble_open(*const i8,*mut u64,u32),
 get_info(u64,*mut Info,u32),get_realtime(u64,*mut Meter,u32),set_output(u64,u32,u32,u32,u32,u32),
 monitor_start(u64,u32,u32,u32,u32),monitor_read(u64,*mut Packet,u32,*mut u32,*mut u32),monitor_stop(u64),
 get_system(u64,*mut System,u32),set_system(u64,*mut System,u32),get_preset(u64,u32,*mut Preset,u32),set_preset(u64,*mut Preset,u32,u32,u32),select_preset(u64,u32,u32),
 get_bluetooth_name(u64,*mut u8,u32,*mut u32,u32),set_bluetooth_name(u64,*const i8,u32),sdk_version(*mut u8,u32,*mut u32),
}
#[derive(Clone)]
pub struct Device {
    pub address: String,
    key: CString,
    usb: bool,
    pub descriptor: Value,
    seen: chrono::DateTime<Utc>,
}
fn dp200_name(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    let prefix = name
        .strip_prefix("ALIENTEK")
        .or_else(|| name.strip_prefix("ATK"))
        .unwrap_or(&name);
    let Some(model) = prefix
        .trim_start_matches([' ', '-', '_'])
        .strip_prefix("DP")
    else {
        return false;
    };
    model
        .strip_prefix([' ', '-', '_'])
        .unwrap_or(model)
        .strip_prefix("200")
        .is_some_and(|s| !s.starts_with(|c: char| c.is_ascii_digit()))
}
// Startup alone may select a unique exact BLE name. Never guess from a fuzzy
// match, a display index, USB position, signal strength or a manual scan.
pub fn startup_candidate(list: &[Device]) -> Option<&Device> {
    let mut matching = list.iter().filter(|d| {
        !d.usb
            && d.descriptor["name"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("DP200"))
    });
    let first = matching.next()?;
    matching.next().is_none().then_some(first)
}
pub fn scan(cancelled: impl Fn() -> bool) -> Result<Vec<Device>> {
    if cancelled() {
        return Ok(vec![]);
    }
    scan_with(&Api::new()?, cancelled)
}
fn scan_with(api: &Api, cancelled: impl Fn() -> bool) -> Result<Vec<Device>> {
    let mut list = vec![];
    let mut n = 0;
    let mut req = 0;
    let mut path = [0u8; 8192];
    // SAFETY: the SDK receives owned, writable buffers with the supplied byte lengths.
    unsafe {
        for i in 0..64 {
            if cancelled() {
                return Ok(list);
            }
            let rc = (api.discover)(i, path.as_mut_ptr(), 8192, &mut req, &mut n, 2000);
            if rc != 0 || i >= n {
                break;
            }
            let raw = cstr(&path)?;
            if raw.trim().is_empty()
                || list
                    .iter()
                    .any(|d: &Device| d.key.as_bytes() == raw.as_bytes())
            {
                continue;
            }
            let key = CString::new(raw).map_err(|_| DEVICE)?;
            // Never reuse an enumeration index as the identity of a different HID path.
            let address = format!("0F1D{:08X}", Uuid::new_v4().as_u128() as u32);
            let seen = Utc::now();
            list.push(Device {
                descriptor: json!({"name":"DP200 · USB HID", "address":address, "rssi":0, "lastSeenUtc":seen}),
                address, key, usb:true, seen
            });
            if i + 1 == n {
                break;
            }
        }
        if cancelled() {
            return Ok(list);
        }
        let mut scan = 0;
        let rc = (api.ble_scan)(std::ptr::null(), 3000, &mut scan, &mut n);
        if rc == 0 {
            for i in 0..n.min(512) {
                // A successful scan owns a handle even when stop raced the call.
                if cancelled() {
                    break;
                }
                let mut b = Ble {
                    size: 392,
                    rssi: 0,
                    key: [0; 128],
                    name: [0; 256],
                };
                if (api.ble_scan_get)(scan, i, &mut b) != 0 {
                    continue;
                }
                let (Ok(name), Ok(id)) = (cstr(&b.name), cstr(&b.key)) else {
                    continue;
                };
                if id.is_empty() || !dp200_name(name) {
                    continue;
                }
                if list
                    .iter()
                    .any(|d| !d.usb && d.key.as_bytes() == id.as_bytes())
                {
                    continue;
                }
                let compact = id.replace([':', '-'], "").to_ascii_uppercase();
                let address =
                    if compact.len() == 12 && compact.bytes().all(|b| b.is_ascii_hexdigit()) {
                        compact
                    } else {
                        // Opaque SDK device IDs are not always MAC addresses. Assign
                        // a fresh scan-only alias instead of reusing a list index.
                        let alias = Uuid::new_v4().as_u128() as u32;
                        format!("0F1E{alias:08X}")
                    };
                if !list.iter().any(|d| d.address == address) {
                    let seen = Utc::now();
                    list.push(Device {
                        descriptor: json!({"name":name, "address":address, "rssi":b.rssi, "lastSeenUtc":seen}),
                        address, key:CString::new(id).unwrap(), usb:false, seen
                    });
                }
            }
            (api.ble_scan_close)(scan);
        } else if list.is_empty() {
            return Err(DEVICE);
        }
    }
    Ok(list)
}
impl Meter {
    fn on(self) -> bool {
        matches!(self.mode, 1 | 2)
    }
    fn valid(self) -> bool {
        self.invalid_field().is_none()
    }
    fn invalid_field(self) -> Option<&'static str> {
        if self.mode > 2 {
            Some("仪表输出模式无效")
        } else if self.mv > 30000 {
            Some("仪表设定电压超出范围")
        } else if self.mv > self.max {
            Some("仪表设定电压超过设备报告的上限")
        } else if self.ma > 10000 {
            Some("仪表设定电流超出范围")
        } else {
            None
        }
    }
    fn fresh(self, now_ms: i64) -> bool {
        // Some supported SDKs omit the timestamp. In that case only the local
        // receipt deadline applies; never reinterpret an invalid epoch as now.
        self.stamp == 0
            || (self.stamp > 0 && (0..3000).contains(&now_ms.saturating_sub(self.stamp)))
    }
    fn settings(self) -> (bool, u32, u32) {
        (self.on(), self.mv, self.ma)
    }
    fn output(self) -> automation::Output {
        automation::Output {
            voltage: self.mv as f64 / 1000.,
            current: self.ma as f64 / 1000.,
            on: self.on(),
        }
    }
    // Only the monitor's successful clock-recovery probe can accept an
    // earlier, positive meter timestamp. Zero means the SDK omitted it.
    pub(super) fn clock_rebased_since(self, previous: Self) -> bool {
        self.stamp > 0 && self.stamp < previous.stamp
    }
    pub fn sample(self) -> Sample {
        let v = self.v as f64 / 1000.;
        let i = self.i as f64 / 1000.;
        Sample {
            timestamp: chrono::DateTime::from_timestamp_millis(self.stamp)
                .filter(|_| self.stamp > 0)
                .unwrap_or_else(Utc::now),
            voltage: v,
            current: i,
            power: v * i,
            temperature: self.temp as f64 / 10.,
            energy_wh: self.mwh as f64 / 1000.,
            capacity_ah: self.mah as f64 / 1000.,
            work_seconds: self.time,
            mode: if self.fault != 0 {
                "Fault"
            } else {
                match self.mode {
                    1 => "Cv",
                    2 => "Cc",
                    _ => "Off",
                }
            },
            protection: self.fault,
            output_on: self.on(),
        }
    }
}
fn target(
    display: Meter,
    now: Meter,
    enable: Option<bool>,
    set: Option<(u32, u32)>,
) -> Result<(bool, u32, u32)> {
    check(now.valid() && display.valid())?;
    ensure(enable.is_some() != set.is_some())?;
    if enable != Some(false) {
        check(now.fault == 0 && display.fault == 0 && display.settings() == now.settings())?;
    }
    let on = enable.unwrap_or(now.on());
    let (mv, ma) = set.unwrap_or((now.mv, now.ma));
    ensure(mv <= 30000 && mv <= now.max && ma <= 10000 && (!on || mv * ma <= 200_000_000))?;
    Ok((on, mv, ma))
}
#[derive(Clone, Copy, Debug)]
enum AutomationFailure {
    WriteAck(i32),
    Read(i32),
    ReadBusy(i32),
    Deadline,
    Interrupted,
    OldValue { mv: u32, ma: u32, on: bool },
    Mismatch { mv: u32, ma: u32, on: bool },
    Protection(u32),
    Invalid(&'static str),
    MeterChanged,
}
impl AutomationFailure {
    fn message(self) -> String {
        match self {
            Self::WriteAck(code) => format!("写入 SDK {code}，结果未知；未重发"),
            Self::Read(code) => format!("SDK 写入已 ACK，但直接回读失败（SDK {code}）；未重发"),
            Self::Interrupted => "写入确认被关断接管；未重发，请核对面板".into(),
            Self::Deadline => "SDK 写入已 ACK，但确认已超时；未重发，请核对面板".into(),
            Self::ReadBusy(code) => {
                format!("SDK 写入已 ACK，但唯一一次只读复核仍忙（SDK {code}）；未重发")
            }
            Self::OldValue { mv, ma, on } => format!(
                "SDK 写入已 ACK，但只读复核仍为 {mv} mV / {ma} mA / 输出{}；未重发",
                if on { "开" } else { "关" }
            ),
            Self::Mismatch { mv, ma, on } => format!(
                "SDK 写入已 ACK，但回读为 {mv} mV / {ma} mA / 输出{}，不是目标；未重发",
                if on { "开" } else { "关" }
            ),
            Self::Protection(code) => format!("设备回读保护状态 {code}；未重发，请核对面板"),
            Self::Invalid(reason) => format!("设备回读无效（{reason}）；未重发"),
            Self::MeterChanged => "直接回读时设备量程或配置组发生变化；未重发".into(),
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AutomationOutcome {
    Confirmed { started: Instant, verified: bool },
    VerifyPending,
}
#[derive(Clone, Copy, Debug)]
struct PendingAutomation {
    before: Meter,
    wanted: (bool, u32, u32),
    started: Instant,
    verify_at: Instant,
}
pub struct Session {
    api: Api,
    interlock: http::Interlock,
    handle: u64,
    // Some SDK calls take &self. Preserve a terminal return code until the
    // single owner releases the handle, even if monitoring is currently paused.
    disconnected: Cell<Option<&'static str>>,
    pub meter: Meter,
    pub transport: &'static str,
    pub serial: Option<String>,
    // Static identity belongs to the open handle. Switching to the device page
    // must not inject another pair of BLE transactions into a running monitor.
    identity: Option<Info>,
    pub poll_fault: bool,
    monitor: bool,
    health: Monitor,
    packets: Vec<Packet>,
    last: Option<chrono::DateTime<Utc>>,
    dropped: u32,
    updated: Instant,
    baselines: HashMap<String, (String, Value)>,
    pub uncertain: bool,
    pending_automation: Option<PendingAutomation>,
    automation_failure: Option<AutomationFailure>,
    // An explicitly requested OFF can be read back while monitoring is
    // paused. It is never a reason to enable edits or restart acquisition.
    verified_off: bool,
}
impl Drop for Session {
    fn drop(&mut self) {
        unsafe {
            if self.monitor && self.health.stream != Stream::RestartPending {
                (self.api.monitor_stop)(self.handle);
            }
            (self.api.close)(self.handle);
        }
    }
}
impl Session {
    pub fn open(d: &Device, hz: u32, ms: u32, interlock: http::Interlock) -> Result<Self> {
        let age = Utc::now() - d.seen;
        if age < TimeDelta::zero() || age > TimeDelta::seconds(15) {
            return Err(Error(409, "stale_device"));
        }
        interlock.writable(false)?;
        let api = Api::new()?;
        let mut h = 0;
        let open = if d.usb { api.open } else { api.ble_open };
        check(unsafe { open(d.key.as_ptr(), &mut h, 6000) } == 0 && h != 0)?;
        let mut s = Self::from_handle(api, h, if d.usb { "USB HID" } else { "BLE" }, interlock);
        let info = s.info()?;
        s.serial = masked_serial(cstr(&info.serial)?);
        s.identity = Some(info);
        s.accept(s.read()?);
        s.refresh(hz, ms)?;
        Ok(s)
    }
    fn from_handle(api: Api, h: u64, transport: &'static str, interlock: http::Interlock) -> Self {
        Self {
            api,
            interlock,
            handle: h,
            disconnected: Cell::default(),
            meter: Meter::default(),
            transport,
            serial: None,
            identity: None,
            poll_fault: false,
            monitor: false,
            health: Monitor::default(),
            packets: vec![
                Packet {
                    size: 88,
                    ..Default::default()
                };
                512
            ],
            last: None,
            dropped: 0,
            updated: Instant::now(),
            baselines: HashMap::new(),
            uncertain: false,
            pending_automation: None,
            automation_failure: None,
            verified_off: false,
        }
    }
    pub fn diagnostic_identity(&self) -> Value {
        json!({"model":"DP200","transport":self.transport,"serial":self.serial,
            "firmware":self.identity.as_ref().map(|i|format!("0x{:X}",i.fw)),
            "hardware":self.identity.as_ref().map(|i|format!("0x{:X}",i.hw))})
    }
    pub fn measuring(&self) -> bool {
        self.monitor
    }
    pub fn pause(&mut self) -> Result<()> {
        check(self.monitor)?;
        self.interlock.writable(false)?;
        if self.health.stream != Stream::RestartPending {
            self.check_device("暂停采集", unsafe {
                (self.api.monitor_stop)(self.handle)
            })?;
        }
        self.monitor = false;
        self.verified_off = false;
        self.baselines.clear();
        self.last = None;
        Ok(())
    }
    pub fn resume(&mut self, hz: u32, ms: u32) -> Result<()> {
        check(!self.monitor)?;
        let current = self.read()?;
        self.refresh(hz, ms)?;
        self.accept(current);
        Ok(())
    }
    fn info(&self) -> Result<Info> {
        let mut i: Info = unsafe { std::mem::zeroed() };
        i.size = 172;
        check(
            unsafe { (self.api.get_info)(self.handle, &mut i, TIMEOUT) } == 0
                && i.flag & 0xf0 != 0xb0,
        )?;
        Ok(i)
    }
    fn read(&self) -> Result<Meter> {
        self.read_with_timeout(TIMEOUT, false).map_err(|issue| {
            if let monitor::ReadIssue::Sdk(monitor::DISCONNECTED) = issue {
                self.disconnected.set(Some("读取实时状态"));
            }
            DEVICE
        })
    }
    pub fn startup(&mut self) -> Result<(automation::Output, u32)> {
        check(self.ready() && !self.uncertain && self.meter.fault == 0)?;
        let now = self.read()?;
        check(now.settings() == self.meter.settings() && now.fault == 0)?;
        self.accept(now);
        Ok((now.output(), now.max))
    }
    fn accept(&mut self, meter: Meter) {
        self.verified_off = false;
        self.meter = meter;
        self.updated = Instant::now();
        self.health.invalid = false;
        self.health.failed_probes = 0;
    }
    pub fn edit(&mut self, on: Option<bool>, set: Option<(u32, u32)>) -> Result<()> {
        if on == Some(false) && set.is_none() {
            return self.off(false);
        }
        check(self.ready() && !self.uncertain)?;
        let before = self.read()?;
        let wanted = target(self.meter, before, on, set)?;
        self.commit(before, wanted, false, false).map(|_| ())
    }
    pub fn off(&mut self, urgent: bool) -> Result<()> {
        check((self.monitor || urgent) && self.disconnected.get().is_none())?;
        self.verified_off = false;
        let before = self.read()?;
        let wanted = target(self.meter, before, Some(false), None)?;
        self.commit(before, wanted, true, urgent)?;
        self.verified_off = urgent && !self.ready();
        Ok(())
    }
    // Combined targets are private to a compiled plan, never a manual edit.
    pub fn automation(
        &mut self,
        expected: automation::Output,
        next: automation::Output,
    ) -> Result<AutomationOutcome> {
        check(self.ready() && !self.uncertain && self.meter.fault == 0)?;
        let before = self.read()?;
        check(
            before.fault == 0
                && before.settings() == expected.units(before.max)?
                && self.meter.settings() == before.settings(),
        )?;
        let wanted = next.units(before.max)?;
        if before.settings() == wanted {
            self.accept(before);
            return Ok(AutomationOutcome::Confirmed {
                started: Instant::now(),
                verified: false,
            });
        }
        self.interlock.writable(false)?;
        let started = Instant::now();
        self.uncertain = true;
        self.pending_automation = None;
        self.automation_failure = None;
        // There is exactly one physical write. A failed ACK is never retried;
        // only a successful ACK can earn one bounded, read-only confirmation.
        let code = unsafe {
            (self.api.set_output)(self.handle, wanted.0 as u32, wanted.1, wanted.2, 0, TIMEOUT)
        };
        if code != 0 {
            self.automation_failure = Some(AutomationFailure::WriteAck(code));
            self.check_device("设置输出", code)?;
            return Err(DEVICE);
        }
        self.confirm_automation(
            PendingAutomation {
                before,
                wanted,
                started,
                verify_at: started,
            },
            false,
        )
    }
    pub fn automation_verifying(&self) -> bool {
        self.pending_automation.is_some()
    }
    pub fn cancel_automation_verification(&mut self) {
        self.pending_automation = None;
    }
    pub fn automation_failure(&self) -> Option<String> {
        self.automation_failure.map(AutomationFailure::message)
    }
    pub fn verify_automation(&mut self) -> Result<AutomationOutcome> {
        let pending = self.pending_automation.ok_or(DEVICE)?;
        if Instant::now() < pending.verify_at || self.interlock.writable(false).is_err() {
            return Ok(AutomationOutcome::VerifyPending);
        }
        self.pending_automation = None; // Consume before I/O, even on error.
        self.confirm_automation(pending, true)
    }
    // ACK and both direct reads share one deadline from dispatch. Queue data
    // can abort the plan but never confirm a write. No owner-thread sleeps.
    fn confirm_automation(
        &mut self,
        mut txn: PendingAutomation,
        retry_read: bool,
    ) -> Result<AutomationOutcome> {
        let deadline = txn.started + Duration::from_millis(TIMEOUT as u64);
        let budget = deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u32;
        let failure = if budget == 0 {
            AutomationFailure::Deadline
        } else if self.interlock.writable(false).is_err() {
            AutomationFailure::Interrupted
        } else {
            let result = self.read_with_timeout(budget.min(monitor::PROBE_TIMEOUT_MS), false);
            let now = Instant::now();
            txn.verify_at = now + Duration::from_millis(200);
            let can_defer = !retry_read && txn.verify_at < deadline;
            let before = txn.before;
            match result {
                Err(monitor::ReadIssue::Sdk(monitor::DISCONNECTED)) => {
                    self.disconnected.set(Some("自动化写入回读"));
                    AutomationFailure::Read(monitor::DISCONNECTED)
                }
                Err(monitor::ReadIssue::Invalid(reason)) => AutomationFailure::Invalid(reason),
                Err(monitor::ReadIssue::Sdk(code @ (-3 | -7))) => {
                    if can_defer {
                        self.pending_automation = Some(txn);
                        return Ok(AutomationOutcome::VerifyPending);
                    }
                    if retry_read {
                        AutomationFailure::ReadBusy(code)
                    } else {
                        AutomationFailure::Deadline
                    }
                }
                Err(monitor::ReadIssue::Sdk(code)) => AutomationFailure::Read(code),
                Ok(after) if after.fault != 0 => {
                    self.accept(after);
                    AutomationFailure::Protection(after.fault)
                }
                Ok(_) if now >= deadline => AutomationFailure::Deadline,
                Ok(_) if self.interlock.writable(false).is_err() => AutomationFailure::Interrupted,
                Ok(after) if after.stamp > 0 && after.stamp < before.stamp => {
                    AutomationFailure::Invalid("仪表时间戳乱序")
                }
                Ok(after) => {
                    self.accept(after);
                    let (on, mv, ma) = after.settings();
                    if after.max != before.max || after.group != before.group {
                        AutomationFailure::MeterChanged
                    } else if after.settings() == txn.wanted {
                        self.uncertain = false;
                        return Ok(AutomationOutcome::Confirmed {
                            started: txn.started,
                            verified: retry_read,
                        });
                    } else if after.settings() != before.settings() {
                        AutomationFailure::Mismatch { mv, ma, on }
                    } else if can_defer {
                        self.pending_automation = Some(txn);
                        return Ok(AutomationOutcome::VerifyPending);
                    } else if retry_read {
                        AutomationFailure::OldValue { mv, ma, on }
                    } else {
                        AutomationFailure::Deadline
                    }
                }
            }
        };
        self.automation_failure = Some(failure);
        Err(DEVICE)
    }
    fn commit(
        &mut self,
        before: Meter,
        wanted: (bool, u32, u32),
        off_only: bool,
        urgent: bool,
    ) -> Result<Instant> {
        let (enabled, mv, ma) = wanted;
        // A confirmed OFF is not a confirmation of an earlier ambiguous
        // settings, statistics or preset transaction on this same handle.
        let previously_uncertain = self.uncertain;
        // During host exit the sole allowed command is an off-only edit using
        // the device's current setpoints. Ordinary edits and restores stay blocked.
        let closing_off =
            off_only && !enabled && (mv, ma) == (before.mv, before.ma) && self.interlock.stopping();
        if !closing_off {
            self.interlock.writable(urgent)?;
        }
        let started = Instant::now();
        let after = if before.settings() != wanted {
            self.uncertain = true;
            self.check_device("设置输出", unsafe {
                (self.api.set_output)(self.handle, enabled as u32, mv, ma, 0, TIMEOUT)
            })?;
            self.read()?
        } else {
            before
        };
        self.accept(after);
        check(
            after.settings() == wanted
                && (off_only || after.fault == 0)
                && (after.stamp == 0 || after.stamp >= before.stamp),
        )?;
        self.uncertain = previously_uncertain;
        Ok(started)
    }
    fn system(&self) -> Result<System> {
        let mut s = System {
            size: 44,
            ..Default::default()
        };
        self.check_device("读取设备设置", unsafe {
            (self.api.get_system)(self.handle, &mut s, TIMEOUT)
        })?;
        check(s.valid())?;
        Ok(s)
    }
    fn preset_group(&self, read: &mut PresetRead) -> Result<Option<Value>> {
        self.interlock.writable(false)?;
        let index = read.groups.len() as u32;
        check(index < 10)?;
        let mut p = Preset {
            size: 28,
            index,
            ..Default::default()
        };
        self.check_device("读取预设组", unsafe {
            (self.api.get_preset)(self.handle, index, &mut p, 450)
        })?;
        check(
            p.index == index && p.v <= 30000 && p.ovp <= 30500 && p.i <= 10000 && p.ocp <= 10000,
        )?;
        if p.enabled != 0 {
            check(read.active.is_none())?;
            read.active = Some(index);
        }
        read.groups.push(json!({"index":index,"setMillivolts":p.v,"setMilliamps":p.i,"ovpMillivolts":p.ovp,"ocpMilliamps":p.ocp}));
        Ok((read.groups.len() == 10)
            .then(|| json!({"activeIndex":read.active,"groups":read.groups})))
    }
    // Preflight and readback of an edit remain one exclusive transaction.
    fn presets(&self) -> Result<Value> {
        let mut read = PresetRead::default();
        loop {
            if let Some(value) = self.preset_group(&mut read)? {
                return Ok(value);
            }
        }
    }
    fn name(&self) -> Result<Value> {
        if self.transport != "USB HID" {
            return Err(Error(409, "not_controllable"));
        }
        let mut buf = [0u8; 256];
        let mut req = 0;
        self.check_device("读取蓝牙名称", unsafe {
            (self.api.get_bluetooth_name)(self.handle, buf.as_mut_ptr(), 256, &mut req, TIMEOUT)
        })?;
        Ok(json!({"name":cstr(&buf)?}))
    }
    pub fn snapshot_step(
        &mut self,
        k: &str,
        sid: &str,
        read: &mut PresetRead,
    ) -> Result<Option<Value>> {
        check(self.ready())?;
        if read.groups.is_empty() {
            self.baselines.remove(k);
        }
        let mut v = match k {
            "settings" => self.system()?.value(),
            "presets" => {
                let Some(groups) = self.preset_group(read)? else {
                    return Ok(None);
                };
                self.interlock.writable(false)?;
                check(self.ready())?;
                groups
            }
            "bluetooth-name" => self.name()?,
            "details" => {
                let d = self.identity.as_ref().ok_or(DEVICE)?;
                let mut version = [0; 128];
                let mut len = 0;
                check(unsafe { (self.api.sdk_version)(version.as_mut_ptr(), 128, &mut len) } == 0)?;
                // The SDK supplies metadata and monitor statistics for both transports.
                // Retain the public client's USB-only selection and rename boundary.
                let usb = self.transport == "USB HID";
                return Ok(Some(json!({"sessionId":sid,"details":{
                    "model":"DP200", "deviceType":d.kind, "hardwareVersionRaw":d.hw,
                    "firmwareVersionRaw":d.fw, "firmwareCount":d.count, "runFlag":d.flag,
                    "year":d.year, "month":d.month, "day":d.day, "bootVersion":d.boot,
                    "appVersion":d.app, "serialNumber":self.serial, "transport":self.transport,
                    "sdkVersion":cstr(&version)?, "channelState":self.meter.channel,
                    "droppedSamples":self.dropped, "fullMetadata":true,
                    "supportsPresetSelection":usb, "supportsBluetoothName":usb,
                    "supportsStatisticsClear":true, "supportsFullDeviceDetails":true,
                    "supportsChannelState":true, "supportsDroppedSamples":true
                }})));
            }
            _ => return Err(NOT_FOUND),
        };
        let rev = id();
        self.baselines.insert(k.into(), (rev.clone(), v.clone()));
        v["revision"] = json!(rev);
        v["sessionId"] = json!(sid);
        Ok(Some(v))
    }
    #[cfg(test)]
    fn snapshot(&mut self, k: &str, sid: &str) -> Result<Value> {
        let mut read = PresetRead::default();
        loop {
            if let Some(v) = self.snapshot_step(k, sid, &mut read)? {
                return Ok(v);
            }
        }
    }
}
fn patch_system(mut s: System, patch: &Value) -> Result<System> {
    let obj = patch.as_object().filter(|p| !p.is_empty()).ok_or(INVALID)?;
    for (k, v) in obj {
        let flag = || v.as_bool().map(u32::from).ok_or(INVALID);
        match k.as_str() {
            "overpowerDeciwatts" => s.power = index(v, 2150)? as u32,
            "overheatCelsius" => s.heat = index(v, 80)? as u32,
            "reverseProtectionEnabled" => s.reverse = flag()?,
            "backlightLevel" => s.light = index(v, 20)? as u32,
            "screenOffLevel" => s.screen = index(v, 6)? as u32,
            "volumeLevel" => s.volume = index(v, 3)? as u32,
            "autoOutputEnabled" if obj.len() == 1 => s.auto = flag()?,
            "panelLocked" if obj.len() == 1 => s.lock = flag()?,
            _ => return Err(INVALID),
        }
    }
    ensure(s.valid())?;
    Ok(s)
}
fn patch_preset(snapshot: &mut Value, i: usize, patch: &Value) -> Result<Preset> {
    let fields = patch.as_object().filter(|p| !p.is_empty()).ok_or(INVALID)?;
    let active = snapshot["activeIndex"].as_u64();
    let row = &mut snapshot["groups"][i];
    for (k, v) in fields {
        if matches!(k.as_str(), "setMillivolts" | "setMilliamps") {
            if active.is_none_or(|a| a == i as u64) {
                return Err(Error(409, "preset_not_inactive"));
            }
        }
        let max = match k.as_str() {
            "setMillivolts" | "ovpMillivolts" => 30000,
            "setMilliamps" | "ocpMilliamps" => 10000,
            _ => return Err(INVALID),
        };
        index(v, max)?;
        row[k] = v.clone();
    }
    Ok(Preset {
        size: 28,
        index: i as u32,
        v: index(&row["setMillivolts"], 30000)? as u32,
        i: index(&row["setMilliamps"], 10000)? as u32,
        ovp: index(&row["ovpMillivolts"], 30500)? as u32,
        ocp: index(&row["ocpMilliamps"], 10000)? as u32,
        enabled: 0,
    })
}
impl Session {
    // Consume a matching revision before I/O. Reject no-op patches; ACK alone is never a confirmation.
    pub fn change(&mut self, path: &[&str], b: &Value) -> Result<Value> {
        check(self.ready() && !self.uncertain)?;
        let key = path[0];
        let selecting = path.len() == 3;
        let keys: &[&str] = match path {
            ["statistics", "clear"] => &["expectedSessionId"],
            ["presets", _, "select"] => &["expectedSessionId", "expectedRevision"],
            ["presets"] => &["expectedSessionId", "expectedRevision", "patch", "index"],
            ["settings"] => &["expectedSessionId", "expectedRevision", "patch"],
            ["bluetooth-name"] => &["expectedSessionId", "expectedRevision", "name"],
            _ => return Err(NOT_FOUND),
        };
        exact(b, keys)?;
        if (key == "bluetooth-name" || selecting) && self.transport != "USB HID" {
            return Err(Error(409, "not_controllable"));
        }
        let needs_off = match key {
            "settings" => b["patch"].as_object().ok_or(INVALID)?.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "backlightLevel" | "screenOffLevel" | "volumeLevel"
                )
            }),
            "bluetooth-name" => false,
            _ => true,
        };
        if self.meter.fault != 0 {
            return Err(Error(409, "fault_latched"));
        }
        if needs_off && self.meter.on() {
            return Err(Error(409, "output_active"));
        }
        let baseline = if key != "statistics" {
            let (rev, _) = self.baselines.get(key).ok_or(STALE)?;
            if b["expectedRevision"] != rev.as_str() {
                return Err(STALE);
            }
            self.baselines.remove(key).ok_or(STALE)?.1
        } else {
            Value::Null
        };
        let before = self.read()?;
        check(
            before.fault == 0
                && (!needs_off || !before.on())
                && self.meter.fault == 0
                && before.settings() == self.meter.settings(),
        )?;
        let h = self.handle;
        let out = match key {
            "statistics" => {
                self.interlock.writable(false)?;
                self.uncertain = true;
                self.check_device("清零统计", unsafe {
                    (self.api.set_output)(h, 0, before.mv, before.ma, 1, TIMEOUT)
                })?;
                json!({})
            }
            "settings" => {
                let system = self.system()?;
                if system.value() != baseline {
                    return Err(STALE);
                }
                let mut new = patch_system(system, &b["patch"])?;
                let expected = new.value();
                ensure(expected != baseline)?;
                self.interlock.writable(false)?;
                self.uncertain = true;
                self.check_device("保存设备设置", unsafe {
                    (self.api.set_system)(h, &mut new, TIMEOUT)
                })?;
                check(self.system()?.value() == expected)?;
                expected
            }
            "bluetooth-name" => {
                let name = string(b, "name")?;
                ensure(
                    name.len() <= 19
                        && name.trim() == name
                        && name.bytes().all(|c| (32..=126).contains(&c)),
                )?;
                if self.name()? != baseline {
                    return Err(STALE);
                }
                let expected = json!({"name":name});
                ensure(expected != baseline)?;
                let c = CString::new(name).map_err(|_| INVALID)?;
                self.interlock.writable(false)?;
                self.uncertain = true;
                self.check_device("设置蓝牙名称", unsafe {
                    (self.api.set_bluetooth_name)(h, c.as_ptr(), TIMEOUT)
                })?;
                check(self.name()? == expected)?;
                expected
            }
            "presets" => {
                let mut expected = self.presets()?;
                if expected != baseline {
                    return Err(STALE);
                }
                let mid = self.read()?;
                check(mid.settings() == before.settings() && mid.fault == 0)?;
                if selecting {
                    let idx = engine::group(path[1])?;
                    ensure(expected["activeIndex"] != idx)?;
                    self.interlock.writable(false)?;
                    self.uncertain = true;
                    self.check_device("选择预设组", unsafe {
                        (self.api.select_preset)(h, idx as u32, TIMEOUT)
                    })?;
                    expected["activeIndex"] = json!(idx);
                } else {
                    let mut row = patch_preset(&mut expected, index(&b["index"], 9)?, &b["patch"])?;
                    ensure(expected != baseline)?;
                    self.interlock.writable(false)?;
                    self.uncertain = true;
                    self.check_device("保存预设组", unsafe {
                        (self.api.set_preset)(h, &mut row, 0, 0, TIMEOUT)
                    })?;
                }
                check(self.presets()? == expected)?;
                expected
            }
            _ => return Err(NOT_FOUND),
        };
        let after = self.read()?;
        check(
            (!needs_off || !after.on())
                && after.fault == 0
                && (selecting || after.settings() == before.settings()),
        )?;
        if key == "statistics" {
            check(after.time <= before.time && after.mah <= before.mah && after.mwh <= before.mwh)?;
        }
        self.accept(after);
        self.uncertain = false;
        Ok(out)
    }
}
impl System {
    fn valid(self) -> bool {
        (100..=2150).contains(&self.power)
            && (50..=80).contains(&self.heat)
            && self.reverse <= 1
            && (2..=20).contains(&self.light)
            && self.screen <= 6
            && self.volume <= 3
            && self.auto <= 1
            && self.lock <= 1
    }
    fn value(self) -> Value {
        json!({"settings":{"overpowerDeciwatts":self.power,"overheatCelsius":self.heat,"reverseProtectionEnabled":self.reverse==1,"backlightLevel":self.light,"screenOffLevel":self.screen,"volumeLevel":self.volume,"autoOutputEnabled":self.auto==1,"panelLocked":self.lock==1}})
    }
}
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    // Inject only known function pointers. No real library is opened by these tests.
    use std::cell::RefCell;
    #[test]
    fn scan_cancels_between_calls_and_always_closes_successful_ble_scan() {
        thread_local! { static CALLS: RefCell<String> = RefCell::default(); }
        unsafe extern "C" fn usb(
            i: u32,
            path: *mut u8,
            _: u32,
            _: *mut u32,
            n: *mut u32,
            _: u32,
        ) -> i32 {
            CALLS.with_borrow_mut(|s| s.push('U'));
            unsafe {
                *path = b'A' + i as u8;
                *n = 2;
            }
            0
        }
        unsafe extern "C" fn ble(_: *const i8, _: u32, _: *mut u64, n: *mut u32) -> i32 {
            CALLS.with_borrow_mut(|s| s.push('B'));
            unsafe { *n = 2 };
            0
        }
        unsafe extern "C" fn get(_: u64, _: u32, _: *mut Ble) -> i32 {
            CALLS.with_borrow_mut(|s| s.push('G'));
            0
        }
        unsafe extern "C" fn close(_: u64) -> i32 {
            CALLS.with_borrow_mut(|s| s.push('C'));
            0
        }
        let mut api = Api::fake();
        api.discover = usb;
        api.ble_scan = ble;
        api.ble_scan_get = get;
        api.ble_scan_close = close;
        for (after, expected) in [
            (0, ""),
            (1, "U"),
            (2, "UU"),
            (3, "UUBC"),
            (4, "UUBGC"),
            (99, "UUBGGC"),
        ] {
            let devices = scan_with(&api, || CALLS.with_borrow(|s| s.len() >= after)).unwrap();
            assert_eq!(CALLS.take(), expected);
            assert_eq!(devices.len(), after.min(2));
        }
    }
    #[derive(Default)]
    struct DeviceState {
        meter: Meter,
        writes: Vec<(u32, u32, u32, u32)>,
        reads: u32,
        ack: i32,
        mismatch: bool,
        disconnect: bool,
        settings: System,
        system_writes: u32,
        groups: [Preset; 10],
        group_writes: u32,
        name: Vec<u8>,
        packets: Vec<Packet>,
        dropped: u32,
        read_status: i32,
        monitor_status: i32,
        stop_status: i32,
        start_status: i32,
        stale_after_write: bool,
        next_post_write_error: i32,
        last_read_budget: u32,
    }
    thread_local! {static DEVICE_STATE:RefCell<DeviceState>=RefCell::default();}
    fn state<T>(f: impl FnOnce(&mut DeviceState) -> T) -> T {
        DEVICE_STATE.with_borrow_mut(f)
    }
    unsafe extern "C" fn get_meter(_: u64, m: *mut Meter, timeout: u32) -> i32 {
        state(|s| {
            s.reads += 1;
            s.last_read_budget = timeout;
            if !s.writes.is_empty() && s.next_post_write_error != 0 {
                return std::mem::take(&mut s.next_post_write_error);
            }
            if s.disconnect {
                return -4;
            }
            if s.read_status != 0 {
                return s.read_status;
            }
            unsafe { m.write(s.meter) };
            0
        })
    }
    unsafe extern "C" fn set_output(_: u64, on: u32, mv: u32, ma: u32, clear: u32, _: u32) -> i32 {
        state(|s| {
            s.writes.push((on, mv, ma, clear));
            if s.ack == 0 && !s.mismatch {
                s.meter.mode = on;
                s.meter.mv = mv;
                s.meter.ma = ma;
                if clear == 1 {
                    s.meter.mah = 0;
                    s.meter.mwh = 0;
                    s.meter.time = 0;
                }
                if s.stale_after_write {
                    s.meter.stamp = 1;
                }
            }
            s.ack
        })
    }
    unsafe extern "C" fn get_system(_: u64, p: *mut System, _: u32) -> i32 {
        state(|s| {
            unsafe { p.write(s.settings) };
            0
        })
    }
    unsafe extern "C" fn set_system(_: u64, p: *mut System, _: u32) -> i32 {
        state(|s| {
            s.system_writes += 1;
            s.settings = unsafe { p.read() };
            0
        })
    }
    unsafe extern "C" fn get_preset(_: u64, idx: u32, out: *mut Preset, _: u32) -> i32 {
        state(|s| {
            let Some(group) = s.groups.get(idx as usize) else {
                return -1;
            };
            unsafe { out.write(*group) };
            0
        })
    }
    unsafe extern "C" fn set_preset(
        _: u64,
        p: *mut Preset,
        activate: u32,
        output: u32,
        _: u32,
    ) -> i32 {
        let row = unsafe { p.read() };
        if activate != 0 || output != 0 || row.index >= 10 {
            return -1;
        }
        state(|s| {
            s.group_writes += 1;
            let target = &mut s.groups[row.index as usize];
            *target = Preset {
                enabled: target.enabled,
                ..row
            };
        });
        0
    }
    unsafe extern "C" fn select(_: u64, idx: u32, _: u32) -> i32 {
        if idx >= 10 {
            return -1;
        }
        state(|s| {
            s.group_writes += 1;
            for row in &mut s.groups {
                row.enabled = u32::from(row.index == idx);
            }
            s.meter.mv = s.groups[idx as usize].v;
            s.meter.ma = s.groups[idx as usize].i;
        });
        0
    }
    unsafe extern "C" fn get_name(
        _: u64,
        buf: *mut u8,
        len: u32,
        required: *mut u32,
        _: u32,
    ) -> i32 {
        state(|s| {
            if s.name.len() >= len as usize {
                return -1;
            }
            unsafe {
                required.write(s.name.len() as u32 + 1);
                std::ptr::copy_nonoverlapping(s.name.as_ptr(), buf, s.name.len());
                buf.add(s.name.len()).write(0);
            }
            0
        })
    }
    unsafe extern "C" fn set_name(_: u64, ptr: *const i8, _: u32) -> i32 {
        let name = unsafe { std::ffi::CStr::from_ptr(ptr) };
        state(|s| s.name = name.to_bytes().to_vec());
        0
    }
    unsafe extern "C" fn monitor_read(
        _: u64,
        out: *mut Packet,
        capacity: u32,
        len: *mut u32,
        dropped: *mut u32,
    ) -> i32 {
        state(|s| {
            if s.disconnect || s.packets.len() > capacity as usize {
                return -4;
            }
            if s.monitor_status != 0 {
                unsafe {
                    len.write(u32::MAX);
                    dropped.write(u32::MAX);
                }
                return s.monitor_status;
            }
            unsafe {
                std::ptr::copy_nonoverlapping(s.packets.as_ptr(), out, s.packets.len());
                len.write(s.packets.len() as u32);
                dropped.write(std::mem::take(&mut s.dropped));
            }
            s.packets.clear();
            0
        })
    }
    unsafe extern "C" fn monitor_stop(_: u64) -> i32 {
        state(|s| s.stop_status)
    }
    unsafe extern "C" fn monitor_start(_: u64, ms: u32, wave: u32, hz: u32, capacity: u32) -> i32 {
        if ms == 200 && wave == 1 && hz == 50 && capacity == 4096 {
            state(|s| s.start_status)
        } else {
            -1
        }
    }
    pub(crate) fn fake() -> Session {
        let mut api = Api::fake();
        api.get_preset = get_preset;
        api.set_preset = set_preset;
        api.select_preset = select;
        api.get_bluetooth_name = get_name;
        api.set_bluetooth_name = set_name;
        api.monitor_read = monitor_read;
        api.monitor_stop = monitor_stop;
        api.monitor_start = monitor_start;
        api.get_realtime = get_meter;
        api.set_output = set_output;
        api.get_system = get_system;
        api.set_system = set_system;
        let mut d = Session::from_handle(api, 1, "USB HID", Default::default());
        d.monitor = true;
        d.meter = Meter {
            size: 64,
            max: 30000,
            mv: 5000,
            ma: 1000,
            ..Default::default()
        };
        state(|s| {
            *s = DeviceState {
                meter: d.meter,
                groups: std::array::from_fn(|i| Preset {
                    size: 28,
                    index: i as u32,
                    v: 5000,
                    i: 1000,
                    ovp: 12000,
                    ocp: 2000,
                    enabled: u32::from(i == 0),
                }),
                name: b"DP200".to_vec(),
                settings: System {
                    size: 44,
                    power: 2000,
                    heat: 70,
                    light: 8,
                    ..Default::default()
                },
                ..Default::default()
            }
        });
        d
    }
    pub(crate) fn monitor_error(rc: i32) {
        state(|s| s.monitor_status = rc);
    }
    pub(crate) fn start_error(rc: i32) {
        state(|s| s.start_status = rc);
    }
    pub(crate) fn stop_error(rc: i32) {
        state(|s| s.stop_status = rc);
    }
    pub(crate) fn use_gate(d: &mut Session, gate: http::Interlock) {
        d.interlock = gate;
    }
    pub(crate) fn read_error(rc: i32) {
        state(|s| s.read_status = rc);
    }
    pub(crate) fn queue_meter() {
        state(|s| {
            s.packets.push(Packet {
                size: 88,
                kind: 1,
                meter: s.meter,
                ..Default::default()
            })
        });
    }
    pub(crate) fn write_count() -> usize {
        state(|s| s.writes.len())
    }
    pub(crate) fn expire(d: &mut Session) {
        d.updated -= Duration::from_secs(13);
    }
    #[test]
    fn pause_allows_only_explicit_emergency_at_current_setpoints_with_verified_readback() {
        let mut d = fake();
        d.interlock.session(Some("current"));
        d.pause().unwrap();
        state(|s| {
            s.meter.mode = 1;
            s.meter.mv = 7200;
        });
        assert!(d.edit(Some(false), None).is_err());
        assert!(d.edit(Some(true), None).is_err());
        assert!(d.edit(None, Some((3000, 500))).is_err());
        assert!(d.off(true).is_err()); // Not admitted by the priority gate.
        assert!(!d.has_off_readback());
        let _stop = d.interlock.reserve_test_stop("current");
        d.off(true).unwrap();
        assert!(!d.measuring() && !d.ready() && d.has_off_readback());
        assert_eq!(state(|s| s.writes.clone()), vec![(0, 7200, 1000, 0)]);
        expire(&mut d);
        assert!(!d.has_off_readback());
        read_error(-3);
        assert!(d.off(true).is_err());
        assert!(!d.has_off_readback());
        assert_eq!(write_count(), 1);
    }
    #[test]
    fn a_failed_queue_read_never_uses_partial_data_or_unblocks_output() {
        for rc in [-1, -2, -3, -5, -6, -7, -8] {
            let mut d = fake();
            d.transport = "BLE";
            monitor_error(rc);
            queue_meter();
            let (rows, status) = d.poll().unwrap();
            assert!(rows.is_empty() && status.is_empty() && !d.ready());
            assert_eq!(d.dropped, 0);
            assert_eq!(d.diagnostic_stats()["lastSdkCode"], rc);
            assert_eq!(d.edit(Some(true), None), Err(DEVICE));
            assert_eq!(d.edit(None, Some((1000, 500))), Err(DEVICE));
            assert!(d.startup().is_err());
            assert!(d.snapshot("settings", "example").is_err());
            assert!(
                d.change(
                    &["statistics", "clear"],
                    &json!({"expectedSessionId":"example"})
                )
                .is_err()
            );
            assert_eq!(write_count(), 0);
            assert_eq!(d.take_notices().len(), 1);
        }
    }
    #[test]
    fn stale_telemetry_never_retries_uncertain_write_even_after_probe_recovers() {
        let mut d = fake();
        state(|s| s.ack = -3);
        assert!(d.edit(Some(true), None).is_err());
        expire(&mut d);
        queue_meter();
        d.poll().unwrap();
        assert!(d.ready() && d.uncertain);
        d.off(false).unwrap(); // No-op OFF cannot acknowledge an unrelated command.
        assert!(d.uncertain);
        assert!(d.edit(Some(true), None).is_err());
        assert!(d.startup().is_err());
        assert_eq!(write_count(), 1);
    }
    #[test]
    fn confirmed_off_does_not_unlock_an_unconfirmed_configuration_write() {
        unsafe extern "C" fn lost_ack(_: u64, _: *mut System, _: u32) -> i32 {
            -3
        }
        let mut d = fake();
        let revision = d.snapshot("settings", "s").unwrap()["revision"].clone();
        d.api.set_system = lost_ack;
        assert!(d.change(&["settings"],&json!({"expectedSessionId":"s","expectedRevision":revision,"patch":{"volumeLevel":2}})).is_err());
        assert!(d.uncertain);
        d.off(false).unwrap();
        assert!(d.uncertain);
        assert!(d.edit(Some(true), None).is_err());
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn waveform_alone_never_confirms_output_or_populates_stale_recordings() {
        let mut d = fake();
        expire(&mut d);
        read_error(-3);
        state(|s| {
            s.packets.push(Packet {
                size: 88,
                kind: 2,
                interval: 10,
                v: 5000,
                i: 500,
                ..Default::default()
            })
        });
        let (rows, status) = d.poll().unwrap();
        assert!(rows.is_empty() && status.is_empty());
        assert!(!d.ready());
        assert!(d.diagnostic_stats()["sample"].is_null());
        assert!(d.edit(Some(true), None).is_err());
        assert_eq!(write_count(), 0);
        assert!(d.poll().is_ok());
        assert_eq!(state(|s| s.reads), 1, "read probes must back off");
        queue_meter();
        d.poll().unwrap();
        assert!(d.ready());
        assert_eq!(d.health.failed_probes, 0);
    }
    #[test]
    fn reconfigure_does_not_rejuvenate_expired_data_or_poll_while_paused() {
        let mut d = fake();
        d.transport = "BLE";
        expire(&mut d);
        d.refresh(50, 100).unwrap(); // BLE clamps 100ms to 200ms; the fake only accepts 200.
        assert!(!d.ready());
        d.pause().unwrap();
        assert!(d.poll().unwrap().1.is_empty());
        assert_eq!(state(|s| s.reads), 0);
        d.resume(50, 100).unwrap();
        assert!(!d.ready());
        queue_meter();
        d.poll().unwrap();
        assert!(d.ready());
        assert_eq!(state(|s| s.reads), 1);
    }
    #[test]
    fn only_a_fresh_direct_probe_can_rebase_after_utc_moves_backwards() {
        let mut d = fake();
        let now = Utc::now().timestamp_millis();
        d.meter.stamp = now + 60_000;
        state(|s| s.meter.stamp = now);
        assert!(!d.ready());
        assert!(d.read().is_err());
        queue_meter();
        let (_, status) = d.poll().unwrap();
        assert_eq!(status.len(), 1); // old queued timestamp was rejected
        assert_eq!(d.meter.stamp, now);
        assert_eq!(d.diagnostic_stats()["probeCount"], 1);
        assert_eq!(d.diagnostic_stats()["rejectedSamples"], 1);
        assert!(d.take_notices().iter().any(|(_, v)| v.contains("时间回拨")));
        state(|s| s.meter.stamp = now - 1000);
        assert!(d.read_with_timeout(550, true).is_err());
        assert!(d.read().is_err());
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn missing_device_limit_cannot_enable_output_or_hide_the_rejection_reason() {
        let mut d = fake();
        state(|s| s.meter.max = 0);
        queue_meter();
        d.poll().unwrap();
        assert!(!d.ready() && d.edit(Some(true), None).is_err());
        assert!(
            d.take_notices()
                .iter()
                .any(|(_, v)| v.contains("设备报告的上限"))
        );
        assert_eq!(write_count(), 0);
    }
    #[test]
    fn stale_or_future_meter_cannot_confirm_an_edit_or_refresh_the_monitor() {
        for stamp in [
            1,
            -1,
            i64::MIN,
            i64::MAX,
            Utc::now().timestamp_millis() + 60_000,
        ] {
            let mut d = fake();
            state(|s| {
                s.meter.stamp = stamp;
                s.packets.push(Packet {
                    kind: 1,
                    meter: s.meter,
                    ..Default::default()
                });
            });
            assert!(d.edit(Some(true), None).is_err());
            assert!(state(|s| s.writes.is_empty()));
            let previous = d.updated;
            assert!(d.poll().unwrap().1.is_empty());
            assert_eq!(d.updated, previous);
        }
        let mut d = fake();
        state(|s| s.stale_after_write = true);
        assert!(d.edit(Some(true), None).is_err());
        assert!(d.uncertain);
        assert!(d.edit(Some(true), None).is_err());
        assert_eq!(state(|s| s.writes.len()), 1);
    }
    #[test]
    fn batched_waveform_fault_drop_pause_and_disconnect() {
        let mut d = fake();
        state(|s| {
            s.packets.push(Packet {
                kind: 1,
                meter: Meter {
                    fault: 4,
                    ..s.meter
                },
                ..Default::default()
            });
            s.packets.push(Packet {
                kind: 1,
                meter: s.meter,
                ..Default::default()
            });
            s.dropped = 7;
            s.packets.extend((0..20).map(|i| Packet {
                kind: 2,
                interval: 20,
                v: 5000,
                i: 200 + i,
                ..Default::default()
            }));
        });
        let (points, status) = d.poll().unwrap();
        assert_eq!((points.len(), status.len(), d.poll_fault), (20, 2, true));
        assert_eq!(points[0].power, 1.);
        assert_eq!(
            (points[19].timestamp - points[0].timestamp).num_milliseconds(),
            380
        );
        assert_eq!(d.diagnostic_stats()["droppedSamples"], 7);
        assert!(d.poll().unwrap().0.is_empty());
        assert!(!d.poll_fault);
        d.snapshot("settings", "test").unwrap();
        d.pause().unwrap();
        assert!(d.baselines.is_empty() && !d.ready());
        assert!(d.edit(Some(true), None).is_err());
        d.resume(50, 200).unwrap();
        assert!(!d.ready());
        queue_meter();
        d.poll().unwrap();
        assert!(d.ready());
        state(|s| s.disconnect = true);
        assert!(d.poll().is_err());
        assert!(state(|s| s.writes.is_empty()));
    }
    #[test]
    fn preset_snapshot_never_publishes_partial_groups_or_reuses_an_old_revision() {
        for stop_at in [0, 4, 9] {
            let mut d = fake();
            d.interlock.session(Some("s"));
            let old = d.snapshot("presets", "s").unwrap();
            let mut partial = PresetRead::default();
            for _ in 0..stop_at {
                assert_eq!(d.snapshot_step("presets", "s", &mut partial), Ok(None));
                assert!(!d.baselines.contains_key("presets"));
            }
            let stop = d.interlock.reserve_test_stop("s");
            assert_eq!(d.snapshot_step("presets", "s", &mut partial), Err(BUSY));
            drop(stop);
            assert_eq!(partial.groups.len(), stop_at);
            assert!(!d.baselines.contains_key("presets"));
            let patch = json!({"expectedSessionId":"s","expectedRevision":old["revision"],"index":1,"patch":{"setMillivolts":7200}});
            assert_eq!(d.change(&["presets"], &patch), Err(STALE));
            let current = d.snapshot("presets", "s").unwrap();
            assert_ne!(current["revision"], old["revision"]);
            assert_eq!(current["groups"], old["groups"]);
            assert_eq!(state(|s| (s.group_writes, s.writes.len())), (0, 0));
        }
    }
    #[test]
    fn preset_failure_midway_discards_the_snapshot_and_only_minus_four_loses_the_handle() {
        unsafe extern "C" fn timeout(_: u64, _: u32, _: *mut Preset, _: u32) -> i32 {
            -3
        }
        unsafe extern "C" fn lost(_: u64, _: u32, _: *mut Preset, _: u32) -> i32 {
            -4
        }
        for failure in [0, -3, -4] {
            let mut d = fake();
            let mut read = PresetRead::default();
            for _ in 0..5 {
                assert_eq!(d.snapshot_step("presets", "s", &mut read), Ok(None));
            }
            match failure {
                -3 => d.api.get_preset = timeout,
                -4 => d.api.get_preset = lost,
                _ => state(|s| s.groups[5].enabled = 1), // second active group
            }
            assert_eq!(d.snapshot_step("presets", "s", &mut read), Err(DEVICE));
            assert_eq!(d.disconnect_reason().is_some(), failure == -4);
            assert!(!d.baselines.contains_key("presets"));
            assert_eq!(state(|s| (s.group_writes, s.writes.len())), (0, 0));
        }
    }
    #[test]
    fn preset_updates_read_back_all_groups_and_selection_never_enables_output() {
        let mut d = fake();
        let before = d.snapshot("presets", "s").unwrap();
        let mut patch = json!({"expectedSessionId":"s","expectedRevision":before["revision"],"index":0,"patch":{"setMillivolts":8000}});
        assert_eq!(
            d.change(&["presets"], &patch),
            Err(Error(409, "preset_not_inactive"))
        );
        assert_eq!(state(|s| s.group_writes), 0);
        patch["index"] = json!(1);
        patch["expectedRevision"] = d.snapshot("presets", "s").unwrap()["revision"].clone();
        let edited = d.change(&["presets"], &patch).unwrap();
        assert_eq!(edited["groups"][1]["setMillivolts"], 8000);
        assert_eq!(edited["activeIndex"], 0);
        assert_eq!(d.change(&["presets"], &patch), Err(STALE));
        let rev = d.snapshot("presets", "s").unwrap();
        let selected = d
            .change(
                &["presets", "1", "select"],
                &json!({"expectedSessionId":"s","expectedRevision":rev["revision"]}),
            )
            .unwrap();
        assert_eq!(selected["activeIndex"], 1);
        assert_eq!(d.meter.settings(), (false, 8000, 1000));
        assert_eq!(state(|s| (s.group_writes, s.writes.len())), (2, 0));
    }
    #[test]
    fn ble_rejects_usb_only_edits_before_any_device_write() {
        let mut d = fake();
        d.transport = "BLE";
        let refused = Err(Error(409, "not_controllable"));
        assert_eq!(d.snapshot("bluetooth-name", "s"), refused);
        assert_eq!(
            d.change(
                &["bluetooth-name"],
                &json!({"expectedSessionId":"s","expectedRevision":id(),"name":"new"})
            ),
            refused
        );
        let rev = d.snapshot("presets", "s").unwrap();
        assert_eq!(
            d.change(
                &["presets", "1", "select"],
                &json!({"expectedSessionId":"s","expectedRevision":rev["revision"]})
            ),
            refused
        );
        assert_eq!(
            state(|s| (s.group_writes, s.name.clone())),
            (0, b"DP200".to_vec())
        );
    }
    #[test]
    fn name_and_statistics_require_matching_readback_and_safe_state() {
        let mut d = fake();
        let before = d.snapshot("bluetooth-name", "s").unwrap();
        assert_eq!(before["name"], "DP200");
        let rename = json!({"expectedSessionId":"s","expectedRevision":before["revision"],"name":"DP200 Lab"});
        assert_eq!(
            d.change(&["bluetooth-name"], &rename).unwrap()["name"],
            "DP200 Lab"
        );
        assert_eq!(d.change(&["bluetooth-name"], &rename), Err(STALE));
        state(|s| {
            s.meter.mah = 10;
            s.meter.mwh = 20;
            s.meter.time = 30;
        });
        let clear = json!({"expectedSessionId":"s"});
        d.change(&["statistics", "clear"], &clear).unwrap();
        assert_eq!((d.meter.time, d.meter.mwh, d.meter.mah), (0, 0, 0));
        assert_eq!(state(|s| s.writes.clone()), vec![(0, 5000, 1000, 1)]);
        d.edit(Some(true), None).unwrap();
        assert_eq!(
            d.change(&["statistics", "clear"], &clear),
            Err(Error(409, "output_active"))
        );
        assert_eq!(state(|s| s.writes.len()), 2);
    }
    #[test]
    fn shutdown_gate_permits_only_off_at_current_panel_setpoints() {
        let mut d = fake();
        d.edit(Some(true), None).unwrap();
        d.interlock.stop();
        assert_eq!(d.edit(None, Some((6000, 1000))), Err(BUSY));
        state(|s| s.meter.mv = 7500);
        d.off(false).unwrap();
        assert_eq!(
            state(|s| s.writes.clone()),
            vec![(1, 5000, 1000, 0), (0, 7500, 1000, 0)]
        );
        assert!(d.edit(Some(true), None).is_err());
        assert_eq!(state(|s| s.writes.len()), 2);
    }
    #[test]
    fn sdk_atomic_edits_and_natural_restore() {
        let mut d = fake();
        let (before, _) = d.startup().unwrap();
        let after = automation::Output {
            voltage: 3.3,
            current: 0.2,
            on: true,
        };
        d.automation(before, after).unwrap();
        d.automation(after, after).unwrap();
        d.automation(after, before).unwrap();
        assert_eq!(
            state(|s| s.writes.clone()),
            vec![(1, 3300, 200, 0), (0, 5000, 1000, 0)]
        );
        assert_eq!(d.meter.output(), before);
        assert_eq!(state(|s| s.reads), 6);
    }
    pub(crate) fn fail_first_readback(code: i32) {
        state(|s| s.next_post_write_error = code);
    }
    pub(crate) fn make_verification_due(d: &mut Session) {
        d.pending_automation.as_mut().unwrap().verify_at = Instant::now();
    }
    fn write_once(d: &mut Session) -> Result<AutomationOutcome> {
        let initial = d.meter.output();
        d.automation(
            initial,
            automation::Output {
                on: true,
                ..initial
            },
        )
    }
    #[test]
    fn acknowledged_write_allows_one_bounded_read_after_busy_timeout_or_old_value() {
        for first in [0, -3, -7] {
            let mut d = fake();
            state(|s| s.mismatch = first == 0);
            fail_first_readback(first);
            assert_eq!(write_once(&mut d), Ok(AutomationOutcome::VerifyPending));
            let started = d.pending_automation.unwrap().started;
            assert!(
                d.pending_automation.unwrap().verify_at >= started + Duration::from_millis(200)
            );
            assert!(d.uncertain && d.automation_verifying());
            assert_eq!(d.verify_automation(), Ok(AutomationOutcome::VerifyPending));
            assert!(d.edit(Some(true), None).is_err());
            assert_eq!(state(|s| (s.reads, s.last_read_budget)), (2, 550));
            state(|s| s.meter.mode = 1);
            make_verification_due(&mut d);
            assert_eq!(
                d.verify_automation(),
                Ok(AutomationOutcome::Confirmed {
                    started,
                    verified: true
                })
            );
            assert!(d.meter.on() && !d.uncertain && !d.automation_verifying());
            assert!(d.verify_automation().is_err());
            assert_eq!(
                state(|s| (s.reads, s.writes.len(), s.last_read_budget)),
                (3, 1, 550)
            );
        }
    }
    #[test]
    fn verification_rejects_conflict_protection_configuration_invalid_clocks_and_read_errors() {
        for case in [
            "conflict",
            "protection",
            "group",
            "range",
            "invalid",
            "stale",
            "future",
            "regressed",
            "busy",
            "disconnected",
            "other",
        ] {
            let mut d = fake();
            let now = Utc::now().timestamp_millis();
            state(|s| s.meter.stamp = now - 100);
            fail_first_readback(-7);
            assert_eq!(write_once(&mut d), Ok(AutomationOutcome::VerifyPending));
            state(|s| match case {
                "conflict" => s.meter.mv = 4000,
                "protection" => s.meter.fault = 3,
                "group" => s.meter.group = 2,
                "range" => s.meter.max = 24000,
                "invalid" => s.meter.mode = 99,
                "stale" => s.meter.stamp = 1,
                "future" => s.meter.stamp = now + 60000,
                "regressed" => s.meter.stamp = now - 300,
                "busy" => s.read_status = -7,
                "disconnected" => s.read_status = -4,
                _ => s.read_status = -8,
            });
            make_verification_due(&mut d);
            assert_eq!(d.verify_automation(), Err(DEVICE), "{case}");
            assert!(d.automation_failure().unwrap().contains("未重发"));
            assert!(d.uncertain && !d.automation_verifying());
            assert_eq!(d.meter.fault != 0, case == "protection");
            assert_eq!(d.disconnected.get().is_some(), case == "disconnected");
            assert!(d.verify_automation().is_err() && d.startup().is_err());
            assert_eq!(state(|s| (s.reads, s.writes.len())), (3, 1));
        }
    }
    #[test]
    fn confirmation_uses_remaining_budget_and_never_reads_after_deadline() {
        for elapsed in [1200, 1700] {
            let mut d = fake();
            fail_first_readback(-3);
            assert_eq!(write_once(&mut d), Ok(AutomationOutcome::VerifyPending));
            make_verification_due(&mut d);
            d.pending_automation.as_mut().unwrap().started -= Duration::from_millis(elapsed);
            let result = d.verify_automation();
            if elapsed > 1600 {
                assert!(result.is_err() && d.uncertain);
                assert!(d.automation_failure().unwrap().contains("超时"));
                assert_eq!(state(|s| s.reads), 2);
            } else {
                assert!(matches!(
                    result,
                    Ok(AutomationOutcome::Confirmed { verified: true, .. })
                ));
                assert!((1..=400).contains(&state(|s| s.last_read_budget)));
            }
            assert_eq!(write_count(), 1);
        }
    }
    #[test]
    fn no_second_write_on_unknown_outcome() {
        for (ack, mismatch) in [(-4, false), (-3, false), (-1, false), (0, true)] {
            let mut d = fake();
            state(|s| {
                s.ack = ack;
                s.mismatch = mismatch;
            });
            let initial = d.meter.output();
            let result = d.automation(
                initial,
                automation::Output {
                    on: true,
                    ..initial
                },
            );
            if ack != 0 {
                assert_eq!(state(|s| s.reads), 1, "failed ACK: preflight only");
            }
            if ack == 0 && mismatch {
                // A successful ACK with an old readback gets exactly one
                // bounded read-only check. It must still fail if the old value
                // persists, and must never cause a second write.
                assert_eq!(result, Ok(AutomationOutcome::VerifyPending));
                make_verification_due(&mut d);
                assert_eq!(d.verify_automation(), Err(DEVICE));
            } else {
                assert_eq!(result, Err(DEVICE));
            }
            assert!(d.uncertain);
            assert!(d.startup().is_err());
            assert!(d.edit(Some(true), None).is_err());
            assert_eq!(state(|s| s.writes.len()), 1);
        }
    }
    #[test]
    fn panel_change_and_fault_only_allow_explicit_off() {
        let mut d = fake();
        state(|s| s.meter.mv = 9000);
        assert!(d.edit(Some(true), None).is_err());
        state(|s| {
            s.meter.mode = 1;
            s.meter.fault = 3;
        });
        assert!(d.edit(None, Some((8000, 500))).is_err());
        assert!(d.startup().is_err());
        d.off(false).unwrap();
        assert_eq!(state(|s| s.writes.clone()), vec![(0, 9000, 1000, 0)]);
        state(|s| s.disconnect = true);
        assert!(d.off(false).is_err());
        assert_eq!(state(|s| s.writes.len()), 1);
    }
    #[test]
    fn patches_use_fresh_one_time_revision_and_preserve_output() {
        let mut d = fake();
        d.edit(Some(true), None).unwrap();
        let first = d.snapshot("settings", "one").unwrap();
        let mut patch = json!({"expectedSessionId":"one","expectedRevision":first["revision"],"patch":{"volumeLevel":2}});
        let second = d.snapshot("settings", "one").unwrap();
        assert_eq!(d.change(&["settings"], &patch), Err(STALE));
        patch["expectedRevision"] = second["revision"].clone();
        assert_eq!(
            d.change(&["settings"], &patch).unwrap()["settings"]["volumeLevel"],
            2
        );
        assert_eq!(d.change(&["settings"], &patch), Err(STALE));
        assert!(d.meter.on());
        patch["expectedRevision"] = d.snapshot("settings", "one").unwrap()["revision"].clone();
        patch["patch"] = json!({"overheatCelsius":60});
        assert_eq!(
            d.change(&["settings"], &patch),
            Err(Error(409, "output_active"))
        );
        assert_eq!(state(|s| s.system_writes), 1);
    }
    #[test]
    fn auto_connect_only_unique_exact_ble_name() {
        for s in ["DP200", "Atk_DP-200", "ALIENTEK DP200-LAB"] {
            assert!(dp200_name(s));
        }
        for s in ["DP2000", "XDP200", "OTHER", "DP-201"] {
            assert!(!dp200_name(s));
        }
        let device = |name: &str, usb| Device {
            address: id(),
            key: CString::new("fake").unwrap(),
            usb,
            descriptor: json!({"name":name}),
            seen: Utc::now(),
        };
        let mut candidates = vec![device("DP200", true), device("DP200 LAB", false)];
        assert!(startup_candidate(&candidates).is_none());
        candidates.push(device("dp200", false));
        assert_eq!(
            startup_candidate(&candidates).unwrap().address,
            candidates[2].address
        );
        candidates.push(device("DP200", false));
        assert!(startup_candidate(&candidates).is_none());
    }
    #[test]
    fn serial_never_leaks_full_identity() {
        assert_eq!(masked_serial("--"), None);
        assert_eq!(masked_serial("abc").unwrap(), "****");
        assert_eq!(masked_serial("ABCDEFG12345678").unwrap(), "********5678");
    }
    #[test]
    fn sdk_exports_without_io() {
        Api::load(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../native/AtkDpNative.dll")
                .canonicalize()
                .unwrap(),
        )
        .unwrap();
    }
    #[test]
    fn output_guard() {
        let m = Meter {
            mv: 5000,
            ma: 1000,
            max: 30000,
            mode: 1,
            ..Default::default()
        };
        assert!(target(m, m, None, Some((30000, 10000))).is_err());
        let fault = Meter { fault: 1, ..m };
        assert!(target(m, fault, Some(true), None).is_err());
        assert!(target(m, fault, Some(false), None).is_ok());
        assert!(target(m, Meter { mv: 1, ..m }, Some(true), None).is_err());
        assert!(target(m, m, Some(true), Some((5, 1))).is_err());
    }
}
