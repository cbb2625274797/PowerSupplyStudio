use super::*;
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use http_body_util::{BodyExt, Limited};
use std::sync::{Arc, Mutex};
use subtle::ConstantTimeEq;
use tokio::sync::{Semaphore, oneshot};
const CONTRACT: &str = include_str!("../../../Api/openapi.json");
const MAX_BODY: usize = 65536;
const TOO_BIG: Error = Error(413, "body_too_large");
pub struct Call {
    pub method: String,
    pub path: String,
    pub query: HashMap<String, String>,
    pub body: Value,
    pub replay: Option<data::Replay>,
}
// One device owner. A priority stop invalidates unsent work, including requests
// whose bodies are still arriving. Already dispatched SDK calls keep the owner
// until their ACK and readback have finished. Never replay an ambiguous edit.
#[derive(Default)]
struct Gate {
    session: Option<String>,
    generation: u64,
    emergency: bool,
    stopping: bool,
}
#[derive(Clone, Default)]
pub struct Interlock(Arc<Mutex<Gate>>);
impl Interlock {
    pub fn session(&self, id: Option<&str>) {
        self.0.lock().unwrap().session = id.map(str::to_owned);
    }
    // A voluntary acquisition change must not invalidate an emergency that
    // was admitted while the owner's blocking SDK operation was in flight.
    pub fn try_session(&self, id: Option<&str>) -> Result<()> {
        let mut gate = self.0.lock().unwrap();
        if gate.emergency || gate.stopping {
            return Err(BUSY);
        }
        gate.session = id.map(str::to_owned);
        Ok(())
    }
    fn generation(&self) -> u64 {
        self.0.lock().unwrap().generation
    }
    fn reserve(&self, id: &str, generation: u64) -> Result<Emergency> {
        let mut gate = self.0.lock().unwrap();
        if gate.session.as_deref() != Some(id) {
            return Err(STALE_SESSION);
        }
        if gate.emergency || gate.stopping || gate.generation != generation {
            return Err(BUSY);
        }
        gate.emergency = true;
        Ok(Emergency(self.clone()))
    }
    #[cfg(test)]
    pub fn reserve_test_stop(&self, id: &str) -> impl Drop + use<> {
        self.reserve(id, self.generation()).unwrap()
    }
    pub fn writable(&self, urgent: bool) -> Result<()> {
        let gate = self.0.lock().unwrap();
        if gate.stopping || gate.emergency != urgent {
            Err(BUSY)
        } else {
            Ok(())
        }
    }
    fn admitted(&self, generation: u64, urgent: bool, write: bool) -> bool {
        let gate = self.0.lock().unwrap();
        (!gate.stopping || urgent)
            && (!write || (gate.generation == generation && gate.emergency == urgent))
    }
    pub fn stop(&self) {
        self.0.lock().unwrap().stopping = true;
    }
    pub fn stopping(&self) -> bool {
        self.0.lock().unwrap().stopping
    }
}
struct Emergency(Interlock);
impl Drop for Emergency {
    fn drop(&mut self) {
        let mut gate = self.0.0.lock().unwrap();
        gate.generation = gate.generation.wrapping_add(1);
        gate.emergency = false;
    }
}
struct Job {
    generation: u64,
    urgent: Option<Emergency>,
    call: Call,
    deadline: Instant,
    reply: oneshot::Sender<Result<engine::Reply>>,
}
struct Server {
    interlock: Interlock,
    emergency_slot: Semaphore,
    recordings: data::Recordings,
    decoder: Arc<Semaphore>,
    authority: String,
    bearer: String,
    keys: Mutex<HashMap<String, u64>>,
    hasher: std::hash::RandomState,
    slots: Semaphore,
    tx: mpsc::SyncSender<Job>,
    urgent: mpsc::SyncSender<Job>,
}
impl Error {
    fn response(self, rid: &str) -> Response {
        let msg = match self.1 {
            "operation_unknown" | "operation_unconfirmed" => {
                "操作未确认，请核对设备读数，不要自动重试。"
            }
            "stale_session" | "stale_revision" => "会话或设备数据已变化，请刷新后再操作。",
            "hardware_disabled" => "当前为无硬件模式，已禁用设备操作。",
            "unavailable" => "设备不可用。",
            "busy" => "操作进行中，请稍后检查状态。",
            "invalid_request" => "参数或范围无效。",
            "not_controllable" => "当前会话不可控制。",
            "storage_failed" => "本地文件读写失败。",
            _ => self.1,
        };
        (
            StatusCode::from_u16(self.0).unwrap(),
            Json(json!({"code":self.1,"message":msg,"requestId":rid})),
        )
            .into_response()
    }
}
// Preserve duplicate-key rejection at every depth, not just the top level of a command.
struct Unique(Value);
impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        use serde::de::*;
        struct Strict;
        impl<'de> Visitor<'de> for Strict {
            type Value = Unique;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("unambiguous JSON")
            }
            fn visit_map<A: MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<Unique, A::Error> {
                let mut obj = serde_json::Map::new();
                while let Some((key, v)) = map.next_entry::<String, Unique>()? {
                    if obj.insert(key, v.0).is_some() {
                        return Err(serde::de::Error::custom("duplicate key"));
                    }
                }
                Ok(Unique(Value::Object(obj)))
            }
            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut a: A,
            ) -> std::result::Result<Unique, A::Error> {
                let mut items = vec![];
                while let Some(item) = a.next_element::<Unique>()? {
                    items.push(item.0)
                }
                Ok(Unique(Value::Array(items)))
            }
            fn visit_bool<E>(self, v: bool) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_str<E>(self, v: &str) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_u64<E>(self, v: u64) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_i64<E>(self, v: i64) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_f64<E>(self, v: f64) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_unit<E>(self) -> std::result::Result<Unique, E> {
                Ok(Unique(Value::Null))
            }
        }
        d.deserialize_any(Strict)
    }
}
pub(super) fn unique_json(bytes: &[u8]) -> Result<Value> {
    serde_json::from_slice::<Unique>(bytes)
        .map(|v| v.0)
        .map_err(|_| INVALID)
}
fn header<'a>(h: &'a HeaderMap, k: &str) -> Result<&'a str> {
    let mut vs = h.get_all(k).iter();
    let value = vs
        .next()
        .map(|x| x.to_str())
        .transpose()
        .map_err(|_| INVALID)?;
    ensure(vs.next().is_none())?;
    Ok(value.unwrap_or(""))
}
async fn route(State(s): State<Arc<Server>>, r: Request) -> Response {
    let rid = id();
    let mut response = match tokio::time::timeout(Duration::from_secs(18), handle(s, r))
        .await
        .unwrap_or(Err(UNKNOWN))
    {
        Ok(r) => r,
        Err(e) => e.response(&rid),
    };
    let headers = response.headers_mut();
    headers.insert("x-request-id", HeaderValue::from_str(&rid).unwrap());
    headers.insert("cache-control", HeaderValue::from_static("no-store"));
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
}
// Returning 413 with unread bytes can reset a Windows loopback socket while
// the client is still sending. Discard a bounded tail without buffering it,
// accepting the request, or waiting on the device worker.
async fn reject_body(body: &mut Body) -> Error {
    let discard = async {
        let mut remaining = 2 * MAX_BODY;
        while let Some(Ok(frame)) = body.frame().await {
            remaining = remaining.saturating_sub(frame.data_ref().map_or(0, Bytes::len));
            if remaining == 0 {
                break;
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_millis(150), discard).await;
    TOO_BIG
}
async fn read_body(mut body: Body) -> Result<Bytes> {
    let read = Limited::new(&mut body, MAX_BODY).collect();
    match tokio::time::timeout(Duration::from_secs(4), read).await {
        Ok(Ok(bytes)) => Ok(bytes.to_bytes()),
        Ok(Err(_)) => Err(reject_body(&mut body).await),
        Err(_) => Err(INVALID),
    }
}
async fn handle(s: Arc<Server>, r: Request) -> Result<Response> {
    use std::hash::BuildHasher;
    let (p, mut body) = r.into_parts();
    let h = &p.headers;
    let method = p.method.to_string();
    let path = p.uri.path().to_owned();
    let write = method != "GET";
    if header(h, "host")? != s.authority || p.uri.authority().is_some() {
        return Err(Error(403, "invalid_host"));
    }
    if !matches!(method.as_str(), "GET" | "POST" | "PUT") {
        return Err(Error(405, "method_not_allowed"));
    }
    if !bool::from(
        header(h, "authorization")?
            .as_bytes()
            .ct_eq(s.bearer.as_bytes()),
    ) {
        return Err(Error(401, "unauthorized"));
    }
    if h.contains_key("cookie") {
        return Err(Error(403, "cookie_auth_forbidden"));
    }
    let emergency = method == "POST" && path == "/api/v1/control/emergency-stop";
    let generation = s.interlock.generation();
    let slots = if emergency {
        &s.emergency_slot
    } else {
        &s.slots
    };
    let _slot = slots
        .try_acquire()
        .map_err(|_| Error(429, "too_many_requests"))?;
    let mut query = HashMap::new();
    if let Some(q) = p.uri.query() {
        ensure(!write)?;
        for (k, v) in serde_urlencoded::from_str::<Vec<(String, String)>>(q).map_err(|_| INVALID)? {
            ensure(!v.is_empty() && query.insert(k, v).is_none())?;
        }
    }
    if header(h, "content-length")?
        .parse::<usize>()
        .is_ok_and(|n| n > MAX_BODY)
    {
        return Err(reject_body(&mut body).await);
    }
    let body = if write {
        let origin = header(h, "origin")?;
        if !origin.is_empty() && origin != format!("http://{}", s.authority)
            || matches!(
                header(h, "sec-fetch-site")?.to_ascii_lowercase().as_str(),
                "cross-site" | "same-site"
            )
        {
            return Err(Error(403, "cross_site_forbidden"));
        }
        if !header(h, "content-type")?
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("application/json")
        {
            return Err(Error(415, "json_required"));
        }
        let key = header(h, "idempotency-key")?;
        if !(16..=128).contains(&key.len())
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
        {
            return Err(Error(400, "idempotency_key_required"));
        }
        let bytes = read_body(body).await?;
        let fingerprint = s.hasher.hash_one((&method, &path, &bytes));
        let mut keys = s.keys.lock().map_err(|_| UNAVAILABLE)?;
        if let Some(old) = keys.get(key) {
            return Err(Error(
                409,
                if *old == fingerprint {
                    "duplicate_operation"
                } else {
                    "idempotency_conflict"
                },
            ));
        }
        if keys.len() >= 4096 {
            return Err(Error(429, "idempotency_capacity"));
        }
        keys.insert(key.into(), fingerprint);
        drop(keys);
        let v = unique_json(&bytes)?;
        ensure(v.is_object())?;
        v
    } else {
        ensure(read_body(body).await?.is_empty())?;
        if path == "/openapi.json" {
            ensure(query.is_empty())?;
            return Ok((
                [("content-type", "application/json")],
                CONTRACT.trim_start_matches('\u{feff}'),
            )
                .into_response());
        }
        Value::Null
    };
    let path = path.strip_prefix("/api/v1/").ok_or(NOT_FOUND)?.to_string();
    if method == "GET" && path == "replay/files" {
        ensure(query.is_empty())?;
        let recordings = s.recordings.clone();
        let files = tokio::task::spawn_blocking(move || recordings.files())
            .await
            .map_err(|_| IO)??;
        return Ok(Json(files).into_response());
    }
    // Parse up to a million rows off the device owner. Reserve only one decoder
    // and revalidate the active source/session when the result is installed.
    let replay = if method == "POST" && path == "replay/start" {
        exact(&body, &["fileName"])?;
        let name = string(&body, "fileName")?.to_owned();
        let permit = s.decoder.clone().try_acquire_owned().map_err(|_| BUSY)?;
        let recordings = s.recordings.clone();
        Some(
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                recordings.load(&name)
            })
            .await
            .map_err(|_| IO)??,
        )
    } else {
        None
    };
    let (reply, rx) = oneshot::channel();
    let urgent = if emergency {
        exact(&body, &["expectedSessionId"])?;
        let sid = string(&body, "expectedSessionId")?;
        ensure(sid.len() == 32 && sid.bytes().all(|x| x.is_ascii_hexdigit()))?;
        Some(s.interlock.reserve(sid, generation)?)
    } else {
        None
    };
    let tx = if emergency { &s.urgent } else { &s.tx };
    tx.try_send(Job {
        generation,
        urgent,
        call: Call {
            method,
            path,
            query,
            body,
            replay,
        },
        reply,
        deadline: Instant::now() + Duration::from_secs(if emergency { 12 } else { 2 }),
    })
    .map_err(|_| BUSY)?;
    Ok(match rx.await.map_err(|_| UNKNOWN)?? {
        engine::Reply::Json(v) => Json(v).into_response(),
        engine::Reply::Page(page) => Json(page).into_response(),
        engine::Reply::Block(_) => return Err(INVALID), // child-only transport
        engine::Reply::Pending(v, completion) => {
            completion.await.map_err(|_| UNKNOWN)??;
            Json(v).into_response()
        }
    })
}
fn execute(job: Job, engine: &mut engine::Engine) {
    let _ = execute_queued(job, engine, None);
}
// Only cache reads can run between groups. In particular, GET dp200/* may
// access the device or replace a revision, and must not be nested here.
fn cached_read(call: &Call) -> bool {
    match call.method.as_str() {
        "GET" => matches!(
            call.path.as_str(),
            "state"
                | "telemetry/latest"
                | "telemetry/samples"
                | "settings"
                | "automation/programs"
                | "automation"
                | "ble/devices"
                | "logs"
                | "trigger/config"
                | "trigger/status"
                | "trigger/captures"
                | "trigger/samples"
        ),
        "DESKTOP" => matches!(
            call.path.as_str(),
            "snapshot" | "log-page" | "wave-block" | "capture-block"
        ),
        _ => false,
    }
}
fn execute_queued(
    job: Job,
    engine: &mut engine::Engine,
    queue: Option<&mpsc::Receiver<Job>>,
) -> Option<Job> {
    let mut next = None;
    let urgent = job.urgent.is_some();
    // A validated, admitted emergency belongs to the device owner even when
    // the caller goes away. The session is checked again before touching it.
    let result = if (!urgent && (job.reply.is_closed() || Instant::now() > job.deadline))
        || !engine.interlock.admitted(
            job.generation,
            urgent,
            job.call.method != "GET" || job.call.path == "dp200/presets",
        ) {
        Err(BUSY)
    } else if let Some(queue) = queue {
        engine.dispatch_yielding(job.call, &mut |engine| {
            // An admitted stop invalidates the entire pending read. The outer
            // loop handles it before any further job, including a deferred one.
            if job.reply.is_closed() || !engine.interlock.admitted(job.generation, false, true) {
                return Err(BUSY);
            }
            // Bound each turn even if new cached requests arrive continuously.
            for _ in 0..32 {
                engine.interlock.writable(false)?;
                let Ok(waiting) = queue.try_recv() else { break };
                if !cached_read(&waiting.call) {
                    // Interrupt the partial read, never reorder a user action
                    // or reset its original session/generation/deadline.
                    next = Some(waiting);
                    return Err(BUSY);
                }
                execute(waiting, engine);
            }
            Ok(())
        })
    } else {
        engine.dispatch(job.call)
    };
    drop(job.urgent);
    let _ = job.reply.send(result);
    next
}
// Desktop-only actions use the inherited child pipes, not additional HTTP
// operations or a second hardware handle. Commands share the same serial queue.
pub struct Desktop {
    tx: mpsc::SyncSender<Job>,
    gate: Interlock,
    managed_sequence: Option<PathBuf>,
}
impl Desktop {
    pub fn handle(&self, line: &str, out: &mut impl Write) -> io::Result<()> {
        let Some(raw) = line.strip_prefix("PSS_ELECTRON_TOOL ") else {
            return Ok(());
        };
        let Ok(Unique(request)) = serde_json::from_str(raw) else {
            return Ok(());
        };
        let Ok(id) = string(&request, "id") else {
            return Ok(());
        };
        if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Ok(());
        }
        let id = id.to_owned();
        let result = match self.submit(request) {
            Ok(engine::Reply::Block(block)) => return block.write(&id, out),
            other => other.and_then(engine::Reply::into_json),
        };
        let reply = match result {
            Ok(value) => json!({"id":id,"ok":true,"result":value}),
            Err(e) => json!({"id":id,"ok":false,"code":e.1}),
        };
        writeln!(out, "PSS_ELECTRON_TOOL_REPLY {reply}")?;
        out.flush()
    }
    fn submit(&self, mut request: Value) -> Result<engine::Reply> {
        exact(&request, &["id", "command", "body"])?;
        let command = string(&request, "command")?;
        // Read the one managed default file only on explicit import. Keep
        // disk/JSON work off the device worker and never install or run it.
        if command == "managed-sequence" {
            exact(&request["body"], &[])?;
            let path = self.managed_sequence.as_deref().ok_or(UNAVAILABLE)?;
            let bytes = data::read_bounded(path, 1024 * 1024)?;
            let draft = automation::import_sequence(&bytes)?;
            if serde_json::to_vec(&draft).map_err(|_| INVALID)?.len() > MAX_BODY {
                return Err(TOO_BIG);
            }
            return Ok(engine::Reply::Json(draft));
        }
        ensure(matches!(
            command,
            "snapshot"
                | "stop-measure"
                | "resume-measure"
                | "simulation-stop"
                | "simulation-load"
                | "wave-block"
                | "capture-block"
                | "log-page"
                | "clear-host-logs"
        ))?;
        let path = command.to_owned();
        let (reply, rx) = oneshot::channel();
        self.tx
            .try_send(Job {
                generation: self.gate.generation(),
                urgent: None,
                call: Call {
                    method: "DESKTOP".into(),
                    path,
                    body: request["body"].take(),
                    query: HashMap::new(),
                    replay: None,
                },
                deadline: Instant::now() + Duration::from_secs(2),
                reply,
            })
            .map_err(|_| BUSY)?;
        rx.blocking_recv().map_err(|_| UNKNOWN)?
    }
}
pub fn router(
    host: &str,
    secret: &str,
    mut engine: engine::Engine,
) -> (Router, std::thread::JoinHandle<()>, impl FnOnce(), Desktop) {
    let recordings = engine.recordings.clone();
    let managed_sequence = engine.managed_sequence();
    let interlock = engine.interlock.clone();
    let stop_signal = interlock.clone();
    let stop = move || stop_signal.stop();
    let (tx, rx) = mpsc::sync_channel(32);
    let (urgent, priority) = mpsc::sync_channel(2);
    let worker = std::thread::spawn(move || {
        let mut next = None;
        while !engine.interlock.stopping() {
            if let Ok(job) = priority.try_recv() {
                execute(job, &mut engine);
                continue;
            }
            engine.tick();
            let delay = if engine.active() { 2 } else { 20 };
            if let Some(job) = next
                .take()
                .or_else(|| rx.recv_timeout(Duration::from_millis(delay)).ok())
            {
                if let Ok(urgent) = priority.try_recv() {
                    execute(urgent, &mut engine);
                }
                next = execute_queued(job, &mut engine, Some(&rx));
            }
        }
        // Drain an already-admitted stop before cancelling the running plan.
        // No ordinary commands or follow-up automation steps may start here.
        if let Ok(job) = priority.try_recv() {
            execute(job, &mut engine);
        }
        engine.shutdown();
    });
    let desktop = Desktop {
        tx: tx.clone(),
        gate: interlock.clone(),
        managed_sequence,
    };
    let state = Server {
        interlock,
        emergency_slot: Semaphore::new(1),
        decoder: Arc::new(Semaphore::new(1)),
        recordings,
        authority: host.to_owned(),
        bearer: format!("Bearer {secret}"),
        keys: Mutex::default(),
        hasher: std::hash::RandomState::new(),
        slots: Semaphore::new(32),
        tx,
        urgent,
    };
    (
        Router::new().fallback(route).with_state(Arc::new(state)),
        worker,
        stop,
        desktop,
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    fn queued(
        method: &str,
        path: &str,
        sid: &str,
    ) -> (Job, oneshot::Receiver<Result<engine::Reply>>) {
        let (reply, rx) = oneshot::channel();
        let mut query = HashMap::new();
        if path.starts_with("dp200/") {
            query.insert("expectedSessionId".to_owned(), sid.to_owned());
        }
        let call = Call {
            method: method.into(),
            path: path.into(),
            query,
            replay: None,
            body: if method == "PUT" {
                json!({"expectedSessionId":sid,"enabled":true})
            } else {
                json!({})
            },
        };
        (
            Job {
                generation: 0,
                urgent: None,
                call,
                deadline: Instant::now() + Duration::from_secs(2),
                reply,
            },
            rx,
        )
    }
    #[test]
    fn slow_presets_can_only_yield_to_cached_reads_and_do_not_dispatch_a_waiting_write() {
        let mut e = engine::tests::connected();
        let sid = e
            .dispatch(queued("GET", "state", "").0.call)
            .unwrap()
            .into_json()
            .unwrap()["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let (tx, rx) = mpsc::sync_channel(32);
        let (presets, preset_reply) = queued("GET", "dp200/presets", &sid);
        let (state, state_reply) = queued("GET", "state", &sid);
        let (diagnostics, diag_reply) = queued("DESKTOP", "snapshot", &sid);
        let (mut logs, logs_reply) = queued("DESKTOP", "log-page", &sid);
        logs.call.body = json!({"cursor":0});
        let (mut wave, wave_reply) = queued("DESKTOP", "wave-block", &sid);
        wave.call.body = json!({"cursor":0,"limit":8192});
        let (mut preview, preview_reply) = queued("DESKTOP", "capture-block", &sid);
        preview.call.body = json!({"captureId":Uuid::new_v4(),"cursor":0,"limit":16384});
        let (edit, edit_reply) = queued("PUT", "control/output", &sid);
        let deadline = edit.deadline;
        for job in [state, diagnostics, logs, wave, preview, edit] {
            tx.send(job).unwrap();
        }
        let next = execute_queued(presets, &mut e, Some(&rx)).unwrap();
        assert!(matches!(
            wave_reply.blocking_recv().unwrap(),
            Ok(engine::Reply::Block(_))
        ));
        assert!(matches!(
            preview_reply.blocking_recv().unwrap(),
            Err(Error(409, "capture_not_found"))
        ));
        assert_eq!(next.deadline, deadline);
        assert_eq!(next.call.path, "control/output");
        let history = logs_reply
            .blocking_recv()
            .unwrap()
            .unwrap()
            .into_json()
            .unwrap();
        assert_eq!(history["entries"].as_array().unwrap().len(), 2);
        assert_eq!(
            preset_reply
                .blocking_recv()
                .unwrap()
                .and_then(engine::Reply::into_json),
            Err(BUSY)
        );
        for r in [state_reply, diag_reply] {
            let cached = r.blocking_recv().unwrap().unwrap().into_json().unwrap();
            assert_eq!(cached["sessionId"], sid);
            assert_eq!(cached["hasTelemetry"], true);
        }
        assert_eq!(sdk::tests::write_count(), 0);
        // Even when emergency admission and completion happen before the
        // deferred job returns to the worker, its generation remains stale.
        drop(e.interlock.reserve_test_stop(&sid));
        execute(next, &mut e);
        assert_eq!(
            edit_reply
                .blocking_recv()
                .unwrap()
                .and_then(engine::Reply::into_json),
            Err(BUSY)
        );
        assert_eq!(sdk::tests::write_count(), 0);
        for (method, path) in [
            ("GET", "dp200/settings"),
            ("GET", "dp200/presets"),
            ("GET", "dp200/details"),
            ("DESKTOP", "stop-measure"),
            ("DESKTOP", "clear-host-logs"),
            ("POST", "automation/run"),
        ] {
            assert!(!cached_read(&queued(method, path, &sid).0.call));
        }
    }
    #[test]
    fn emergency_invalidates_queued_enables_and_rejects_stale_or_duplicate_stop() {
        let gate = Interlock::default();
        gate.session(Some("current"));
        let queued = gate.generation();
        assert!(gate.reserve("old", queued).is_err());
        assert!(gate.admitted(queued, false, true));
        let stop = gate.reserve("current", queued).unwrap();
        assert_eq!(gate.try_session(Some("next")), Err(BUSY));
        assert_eq!(gate.try_session(None), Err(BUSY));
        assert_eq!(gate.0.lock().unwrap().session.as_deref(), Some("current"));
        assert!(gate.reserve("current", queued).is_err());
        assert!(!gate.admitted(queued, false, true));
        assert!(gate.writable(false).is_err());
        assert!(gate.writable(true).is_ok());
        drop(stop);
        gate.try_session(Some("next")).unwrap();
        assert!(gate.reserve("current", gate.generation()).is_err());
        assert!(!gate.admitted(queued, false, true));
        assert!(gate.admitted(gate.generation(), false, true));
        gate.stop();
        assert!(!gate.admitted(gate.generation(), false, true));
        assert!(gate.writable(false).is_err());
    }
    #[test]
    fn admitted_emergency_survives_lost_reply_and_host_exit_but_stale_session_never_stops_another()
    {
        let root = std::env::temp_dir().join(id());
        let mut e = engine::Engine::new(root, true);
        let call = |method: &str, path: &str, body: Value| Call {
            method: method.into(),
            path: path.into(),
            body,
            query: Default::default(),
            replay: None,
        };
        let start = e
            .dispatch(call("POST", "simulation/start", json!({})))
            .unwrap();
        let start = start.into_json().unwrap();
        let sid = start["sessionId"].as_str().unwrap();
        let generation = e.interlock.generation();
        assert!(e.interlock.reserve("wrong", generation).is_err());
        e.dispatch(call(
            "PUT",
            "control/output",
            json!({"expectedSessionId":sid,"enabled":true}),
        ))
        .unwrap();
        let urgent = e.interlock.reserve(sid, generation).unwrap();
        let (reply, reader) = oneshot::channel();
        drop(reader);
        e.interlock.stop();
        execute(
            Job {
                generation,
                urgent: Some(urgent),
                call: call(
                    "POST",
                    "control/emergency-stop",
                    json!({"expectedSessionId":sid}),
                ),
                reply,
                deadline: Instant::now() - Duration::from_secs(1),
            },
            &mut e,
        );
        let state = e
            .dispatch(call("GET", "state", Value::Null))
            .unwrap()
            .into_json()
            .unwrap();
        assert_eq!(state["outputOn"], false);
        assert_eq!(state["isAutomationRunning"], false);
        assert!(!e.interlock.admitted(generation, false, true));
    }
    #[test]
    fn import_default_sequence_is_read_only_and_never_queues_a_device_job() {
        let root = std::env::temp_dir().join(id());
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("sequence.json");
        let (tx, rx) = mpsc::sync_channel(0);
        let desktop = Desktop {
            tx,
            gate: Interlock::default(),
            managed_sequence: Some(path.clone()),
        };
        let request = || json!({"id":id(),"command":"managed-sequence","body":{}});
        let submit = |request| desktop.submit(request).and_then(engine::Reply::into_json);
        assert!(submit(request()).is_err());
        let mut file = json!({"Loop":false,"LoopCount":1,"OutputOffAtEnd":true,
            "Steps":[{"Output":true,"Voltage":3.3,"Name":"导入测试","DwellSeconds":1}]});
        let raw = serde_json::to_vec(&file).unwrap();
        std::fs::write(&path, &raw).unwrap();
        let result = submit(request()).unwrap();
        assert_eq!(result["groups"][0]["steps"][0]["name"], "导入测试");
        assert_eq!(std::fs::read(&path).unwrap(), raw);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        let mut invalid = request();
        invalid["body"]["fileName"] = json!("other.json");
        assert_eq!(submit(invalid), Err(INVALID));
        file["Steps"] = json!(vec![file["Steps"][0].clone(); 900]);
        std::fs::write(&path, file.to_string()).unwrap();
        assert_eq!(submit(request()), Err(Error(413, "body_too_large")));
        assert!(rx.try_recv().is_err());
    }
    #[test]
    fn reject_duplicates() {
        assert!(
            serde_json::from_str::<Unique>(r#"{"patch":{"enabled":true,"enabled":false}}"#)
                .is_err()
        );
    }
}
