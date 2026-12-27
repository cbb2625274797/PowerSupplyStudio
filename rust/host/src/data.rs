use super::*;
use chrono::DateTime;
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, BufWriter, Read, Write},
    path::Path,
    sync::mpsc,
    thread,
};

const CAPACITY: usize = 400_000;
const MAX_BYTES: u64 = 256 * 1024 * 1024;
const NO_REPLAY: Error = Error(409, "replay_not_found");

// The only file roots are owned by the host. Don't follow Windows junctions or
// symbolic links when importing data from the previous installation.
pub fn safe_dir(dir: &Path) -> Result<()> {
    for p in dir.ancestors() {
        match fs::symlink_metadata(p) {
            Ok(m) => ensure(m.is_dir() && !redirected(&m))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err(IO),
        }
    }
    Ok(())
}
fn redirected(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        m.is_symlink()
    }
}
fn ordinary(path: &Path, max: u64) -> Result<File> {
    safe_dir(path.parent().ok_or(IO)?)?;
    let metadata = fs::symlink_metadata(path)?;
    ensure(metadata.is_file() && !redirected(&metadata) && metadata.len() <= max)?;
    let file = File::open(path)?;
    ensure(file.metadata()?.len() <= max)?;
    Ok(file)
}
pub fn read_bounded(path: &Path, max: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    ordinary(path, max)?.take(max + 1).read_to_end(&mut bytes)?;
    ensure(bytes.len() as u64 <= max)?;
    Ok(bytes)
}
// .NET's round-trip timestamp has seven fractional digits (100 ns ticks).
fn timestamp(t: DateTime<Utc>) -> String {
    format!(
        "{}.{:07}+00:00",
        t.format("%Y-%m-%dT%H:%M:%S"),
        t.timestamp_subsec_nanos() / 100
    )
}
fn roundtrip(n: f64) -> String {
    if n != 0. && !(1e-4..1e17).contains(&n.abs()) {
        let raw = format!("{n:E}");
        let (v, e) = raw.split_once('E').unwrap();
        format!("{v}E{:+03}", e.parse::<i32>().unwrap())
    } else {
        n.to_string()
    }
}
const HEADER: &str =
    "timestamp_utc,voltage_V,current_A,power_W,temperature_C,energy_Wh,capacity_Ah,output_on,mode";
#[derive(Clone, Copy, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub timestamp: DateTime<Utc>,
    pub voltage: f64,
    pub current: f64,
    pub power: f64,
    pub temperature: f64,
    pub energy_wh: f64,
    pub capacity_ah: f64,
    pub output_on: bool,
    #[serde(serialize_with = "mode_id")]
    pub mode: &'static str,
    pub work_seconds: u32,
    #[serde(skip)]
    pub protection: u32,
}
fn mode_id<S: serde::Serializer>(mode: &&str, s: S) -> std::result::Result<S::Ok, S::Error> {
    s.serialize_u8(match *mode {
        "Cv" => 1,
        "Cc" => 2,
        "Fault" => 3,
        _ => 0,
    })
}
impl Sample {
    pub fn blank() -> Self {
        Self {
            timestamp: Utc::now(),
            voltage: 0.,
            current: 0.,
            power: 0.,
            temperature: 26.,
            energy_wh: 0.,
            capacity_ah: 0.,
            output_on: false,
            mode: "Off",
            work_seconds: 0,
            protection: 0,
        }
    }
    fn row(&self, w: &mut impl Write) -> std::io::Result<()> {
        writeln!(
            w,
            "{},{},{},{},{},{},{},{},{}",
            timestamp(self.timestamp),
            roundtrip(self.voltage),
            roundtrip(self.current),
            roundtrip(self.power),
            roundtrip(self.temperature),
            roundtrip(self.energy_wh),
            roundtrip(self.capacity_ah),
            self.output_on,
            self.mode
        )
    }
}
// Own only the requested slice. Formatting a 2,000-point page must not block
// the device owner or build a serde_json::Value tree for each sample.
#[derive(Debug, Serialize, PartialEq)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum Page {
    Telemetry {
        source_kind: &'static str,
        epoch: Uuid,
        requested_cursor: u64,
        oldest_cursor: u64,
        next_cursor: u64,
        lost_samples: u64,
        samples: Vec<Sample>,
    },
    Capture {
        capture_id: Uuid,
        next_cursor: usize,
        total: usize,
        samples: Vec<Sample>,
    },
}
pub struct History {
    pub samples: VecDeque<Sample>,
    epoch: Uuid,
    next: u64,
    arrivals: VecDeque<DateTime<Utc>>,
}
impl Default for History {
    fn default() -> Self {
        Self {
            samples: VecDeque::new(),
            epoch: Uuid::new_v4(),
            next: 0,
            arrivals: VecDeque::new(),
        }
    }
}
impl History {
    pub fn push(&mut self, s: Sample) {
        // A single hardware notification may contain 20 time-spaced points.
        self.push_at(s, s.timestamp);
    }
    pub fn push_at(&mut self, s: Sample, arrival: DateTime<Utc>) {
        if self.arrivals.back().is_some_and(|t| *t > arrival) {
            self.arrivals.clear();
        }
        while self.arrivals.len() >= 8192
            || self
                .arrivals
                .front()
                .is_some_and(|t| arrival - *t > chrono::TimeDelta::seconds(5))
        {
            self.arrivals.pop_front();
        }
        self.arrivals.push_back(arrival);
        if self.samples.len() == CAPACITY {
            self.samples.pop_front();
        }
        self.samples.push_back(s);
        self.next += 1;
    }
    pub fn rate(&self, now: DateTime<Utc>) -> f64 {
        // Match the managed five-second window, including when samples stop arriving.
        let first = self
            .arrivals
            .partition_point(|t| now - *t > chrono::TimeDelta::seconds(5));
        let count = self.arrivals.len() - first;
        if count < 2 {
            return 0.;
        }
        let dt = (*self.arrivals.back().unwrap() - self.arrivals[first])
            .num_microseconds()
            .unwrap_or(0);
        if dt > 0 {
            (count - 1) as f64 * 1e6 / dt as f64
        } else {
            0.
        }
    }
    pub fn page(
        &self,
        source: &'static str,
        cursor: u64,
        limit: usize,
        epoch: Option<Uuid>,
    ) -> Page {
        let oldest = self.next - self.samples.len() as u64;
        let requested = if epoch == Some(self.epoch) {
            cursor.min(self.next)
        } else {
            oldest
        };
        let start = requested.max(oldest);
        let items: Vec<_> = self
            .samples
            .range((start - oldest) as usize..)
            .take(limit)
            .copied()
            .collect();
        Page::Telemetry {
            source_kind: source,
            epoch: self.epoch,
            requested_cursor: requested,
            oldest_cursor: oldest,
            next_cursor: start + items.len() as u64,
            lost_samples: start - requested,
            samples: items,
        }
    }
}
fn create(dir: &Path, name: &str) -> Result<BufWriter<File>> {
    safe_dir(dir)?;
    fs::create_dir_all(dir)?;
    let mut w = BufWriter::new(File::create_new(dir.join(name))?);
    writeln!(w, "{HEADER}")?;
    w.flush()?;
    Ok(w)
}
pub struct Recorder {
    pub name: String,
    send: mpsc::SyncSender<Sample>,
    worker: thread::JoinHandle<std::io::Result<()>>,
}
impl Recorder {
    pub fn start(dir: &Path) -> Result<Self> {
        let name = format!(
            "telemetry_{}_{}.csv",
            Utc::now().format("%Y%m%d_%H%M%S"),
            Uuid::new_v4().simple()
        );
        let mut out = create(dir, &name)?;
        let (send, queue) = mpsc::sync_channel::<Sample>(8192);
        let worker = thread::Builder::new().name("csv".into()).spawn(move || {
            let mut count = 0;
            let mut last = Instant::now();
            loop {
                match queue.recv_timeout(Duration::from_secs(1)) {
                    Ok(s) => {
                        s.row(&mut out)?;
                        count += 1;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => (),
                    Err(_) => break,
                }
                if count > 0 && (count >= 64 || last.elapsed() >= Duration::from_secs(1)) {
                    out.flush()?;
                    count = 0;
                    last = Instant::now();
                }
            }
            out.flush()
        })?;
        Ok(Self { name, send, worker })
    }
    pub fn push(&self, s: Sample) -> bool {
        self.send.try_send(s).is_ok()
    }
    pub fn stop(self) -> Result<()> {
        drop(self.send);
        self.worker.join().map_err(|_| IO)??;
        Ok(())
    }
}
pub fn save_csv(dir: &Path, name: &str, rows: &[Sample]) -> Result<()> {
    let mut w = create(dir, name)?;
    for r in rows {
        r.row(&mut w)?;
    }
    w.flush()?;
    w.get_ref().sync_all()?;
    Ok(())
}
fn safe(name: &str) -> bool {
    name.len() > 4
        && name.len() <= 128
        && !name.eq_ignore_ascii_case("..csv")
        && name.to_ascii_lowercase().ends_with(".csv")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
}
#[derive(Clone)]
pub struct Recordings {
    pub local: PathBuf,
    pub legacy: Option<PathBuf>,
}
impl Recordings {
    fn list(&self) -> Result<Vec<(DateTime<Utc>, String, u64, PathBuf)>> {
        let mut files = Vec::new();
        let mut known = std::collections::HashSet::new();
        for dir in std::iter::once(&self.local).chain(self.legacy.iter()) {
            if !dir.try_exists()? || safe_dir(dir).is_err() {
                continue;
            }
            for e in fs::read_dir(dir)?.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                if !safe(&n) {
                    continue;
                }
                let Ok(m) = e.metadata() else {
                    continue;
                };
                if !m.is_file() || redirected(&m) || !known.insert(n.to_ascii_lowercase()) {
                    continue;
                }
                files.push((DateTime::<Utc>::from(m.modified()?), n, m.len(), e.path()));
            }
        }
        files.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        files.truncate(200);
        Ok(files)
    }
    pub fn files(&self) -> Result<Value> {
        Ok(Value::Array(
            self.list()?
                .into_iter()
                .map(|(t, n, l, _)| json!({"fileName":n,"sizeBytes":l,"lastWriteUtc":t}))
                .collect(),
        ))
    }
    pub fn load(&self, name: &str) -> Result<Replay> {
        ensure(safe(name))?;
        let (_, _, _, path) = self
            .list()?
            .into_iter()
            .find(|(_, n, _, _)| n.eq_ignore_ascii_case(name))
            .ok_or(NO_REPLAY)?;
        Replay::load(ordinary(&path, MAX_BYTES).map_err(|_| NO_REPLAY)?, name)
            .map_err(|_| Error(409, "replay_load_failed"))
    }
}
fn parse_row(row: &csv::StringRecord, index: &[usize]) -> Option<Sample> {
    let cell = |i: usize| row.get(index[i]).map(str::trim);
    let n = |i| cell(i)?.parse::<f64>().ok().filter(|v| v.is_finite());
    let mode = match cell(8)? {
        v if v == "0" || v.eq_ignore_ascii_case("off") => "Off",
        v if v == "1" || v.eq_ignore_ascii_case("cv") => "Cv",
        v if v == "2" || v.eq_ignore_ascii_case("cc") => "Cc",
        v if v == "3" || v.eq_ignore_ascii_case("fault") => "Fault",
        _ => return None,
    };
    let output_on = match cell(7)? {
        v if v.eq_ignore_ascii_case("true") => true,
        v if v.eq_ignore_ascii_case("false") => false,
        _ => return None,
    };
    Some(Sample {
        timestamp: cell(0)?.parse().ok()?,
        voltage: n(1)?,
        current: n(2)?,
        power: n(3)?,
        temperature: n(4)?,
        energy_wh: n(5)?,
        capacity_ah: n(6)?,
        output_on,
        mode,
        work_seconds: 0,
        protection: 0,
    })
}
// Unlike ordinary replay, archives must match their metadata exactly. Never skip a
// malformed row, silently change indices, or load an unbounded line from a corrupt file.
pub fn archived_rows(path: &Path, count: usize) -> Result<Vec<Sample>> {
    ensure(count > 0 && count <= 500000)?;
    let mut r = BufReader::new(ordinary(path, MAX_BYTES)?);
    let mut line = String::new();
    let mut rows = Vec::with_capacity(count);
    let mut canonical = Vec::with_capacity(256);
    let mut cells = csv::StringRecord::with_capacity(256, 9);
    for i in 0..=count {
        line.clear();
        let n = (&mut r).take(1026).read_line(&mut line)?;
        ensure((1..=1025).contains(&n))?;
        let content = line.strip_suffix('\n').unwrap_or(&line);
        let content = content.strip_suffix('\r').unwrap_or(content);
        if i == 0 {
            ensure(content == HEADER)?;
            continue;
        }
        cells.clear();
        cells.extend(content.split(','));
        ensure(cells.len() == 9)?;
        let row = parse_row(&cells, &[0, 1, 2, 3, 4, 5, 6, 7, 8]).ok_or(INVALID)?;
        canonical.clear();
        row.row(&mut canonical)?;
        ensure(canonical.strip_suffix(b"\n") == Some(content.as_bytes()))?;
        rows.push(row);
    }
    ensure(r.fill_buf()?.is_empty())?;
    Ok(rows)
}
pub struct Replay {
    pub name: String,
    pub queue: VecDeque<Sample>,
    pub start: Instant,
    due_at: Duration,
    pub skipped: usize,
}
impl Replay {
    fn load(file: File, name: &str) -> Result<Self> {
        let mut reader = csv::ReaderBuilder::new()
            .flexible(true)
            .trim(csv::Trim::Headers)
            .buffer_capacity(64 * 1024)
            .from_reader(file.take(MAX_BYTES + 1));
        let headers = reader.headers().map_err(|_| INVALID)?;
        let mut names = std::collections::HashSet::new();
        ensure(headers.iter().all(|k| names.insert(k.to_ascii_lowercase())))?;
        let mut index = Vec::new();
        for key in HEADER.split(',') {
            index.push(
                headers
                    .iter()
                    .position(|x| x.eq_ignore_ascii_case(key))
                    .ok_or(INVALID)?,
            );
        }
        // Reuse a single row even for nonstandard column order or quoted CSV.
        // The high-level records() iterator clones a record for each input row.
        let mut row = csv::StringRecord::with_capacity(256, 9);
        let mut queue = VecDeque::new();
        let mut skipped = 0;
        loop {
            let parsed = match reader.read_record(&mut row) {
                Ok(false) => break,
                Ok(true) => parse_row(&row, &index),
                Err(e) if e.is_io_error() => return Err(IO),
                Err(_) => None,
            };
            ensure(queue.len() + skipped < 1_000_000)?;
            if let Some(s) = parsed {
                queue.push_back(s);
            } else {
                skipped += 1;
            }
        }
        ensure(reader.position().byte() <= MAX_BYTES)?;
        ensure(!queue.is_empty())?;
        Ok(Self {
            name: name.into(),
            queue,
            start: Instant::now(),
            due_at: Duration::ZERO,
            skipped,
        })
    }
    pub fn due(&mut self) -> Option<Sample> {
        if self.start.elapsed() < self.due_at {
            return None;
        }
        let row = self.queue.pop_front()?;
        if let Some(next) = self.queue.front() {
            self.due_at = self.due_at.saturating_add(
                (next.timestamp - row.timestamp)
                    .to_std()
                    .unwrap_or_default(),
            );
        }
        Some(row)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wrap_and_reset() {
        let mut h = History::default();
        let s = Sample::blank();
        for _ in 0..CAPACITY + 2 {
            h.push(s)
        }
        let a = json!(h.page("simulation", 0, 3, Some(h.epoch)));
        assert_eq!(a["lostSamples"], 2);
        assert_eq!(a["nextCursor"], 5);
        assert_eq!(json!(h.page("simulation", 300, 1, None))["nextCursor"], 3);
    }
    #[test]
    fn actual_rate_expires_and_replay_uses_arrival_time() {
        let mut h = History::default();
        let s = Sample::blank();
        let t = s.timestamp;
        for i in 0..=250 {
            h.push_at(s, t + chrono::TimeDelta::milliseconds(i * 20));
        }
        assert_eq!(h.rate(t + chrono::TimeDelta::seconds(5)), 50.);
        assert_eq!(h.rate(t + chrono::TimeDelta::seconds(11)), 0.);
        h.push_at(s, t);
        assert_eq!(h.rate(t), 0.);
        assert_eq!(h.samples.len(), 252);
    }
    #[test]
    fn managed_recorder_round_trip_and_case_insensitive_local_priority() {
        let base = std::env::temp_dir().join(format!("pss-replay-{}", id()));
        let legacy = base.join("legacy");
        let local = base.join("local");
        fs::create_dir_all(&legacy).unwrap();
        fs::create_dir_all(&local).unwrap();
        let row = "2026-01-02T03:04:05.1334567+00:00,13.044520450311023,7.60995194204615,99.26817373390509,25.14948498790594,1E-08,1E-09,true,Cv";
        let file = legacy.join("Old.CSV");
        fs::write(&file, format!("{HEADER}\r\n{row}\r\n")).unwrap();
        let rows = archived_rows(&file, 1).unwrap();
        assert_eq!(rows[0].energy_wh, 1e-8);
        assert!(archived_rows(&file, 2).is_err());
        let files = Recordings {
            local: local.clone(),
            legacy: Some(legacy),
        };
        assert_eq!(files.load("old.csv").unwrap().queue[0], rows[0]);
        let csv = "\u{feff}mode,timestamp_utc,current_A,voltage_V,power_W,temperature_C,energy_Wh,capacity_Ah,output_on\r\nCc,2026-01-02T03:04:05.1334567+00:00,1.5,2,3,26,0,0,True\r\ninvalid,row\r\n";
        fs::write(local.join("old.csv"), csv).unwrap();
        assert_eq!(files.list().unwrap().len(), 1);
        let mut player = files.load("OLD.CSV").unwrap();
        assert_eq!(player.skipped, 1);
        let sample = player.due().unwrap();
        assert_eq!(
            (sample.mode, sample.voltage, sample.current),
            ("Cc", 2., 1.5)
        );
        assert!(player.due().is_none());
        fs::write(
            local.join("invalid.csv"),
            format!("{HEADER},MODE\n{row},Off\n"),
        )
        .unwrap();
        assert!(files.load("invalid.csv").is_err());
    }
    #[test]
    fn invalid_paths() {
        for n in ["../x.csv", "C:x.csv", "x.CSV.exe", ".csv", "..\\a.csv"] {
            assert!(!safe(n))
        }
    }
}
