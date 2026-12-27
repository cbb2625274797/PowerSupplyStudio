use super::*;
use chrono::DateTime;
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, BufWriter, Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
};

const CAPACITY: usize = 400_000;
const MAX_BYTES: u64 = 256 * 1024 * 1024;
// Even the longest canonical sample is under 1 KiB. Leave ample room for
// extra import columns, but never buffer an entire corrupt file as one row.
const MAX_REPLAY_LINE: usize = 64 * 1024;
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
pub(super) fn ordinary(path: &Path, max: u64) -> Result<File> {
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
// Keep the previous Rust spelling readable, but write the same shortest
// ties-to-even digits as Double.ToString("R") (Rust Display rounds ties up).
fn roundtrip(n: f64) -> String {
    if !n.is_finite() || n.fract() == 0. && n.abs() < 1e17 {
        return n.to_string();
    }
    let raw = serde_json::to_string(&n).unwrap();
    if let Some((digits, exp)) = raw.split_once('e') {
        return format!("{digits}E{:+03}", exp.parse::<i32>().unwrap());
    }
    // serde_json also uses fixed notation for exponent -5.
    if n.abs() < 1e-4 {
        let digits = raw.trim_start_matches('-').strip_prefix("0.").unwrap();
        let sig = digits.trim_start_matches('0');
        let exp = sig.len() as i32 - digits.len() as i32 - 1;
        let sign = if n < 0. { "-" } else { "" };
        let dot = if sig.len() > 1 { "." } else { "" };
        return format!("{sign}{}{dot}{}E{exp:+03}", &sig[..1], &sig[1..]);
    }
    raw
}
fn legacy_roundtrip(n: f64) -> String {
    if n != 0. && !(1e-4..1e17).contains(&n.abs()) {
        let raw = format!("{n:E}");
        let (v, e) = raw.split_once('E').unwrap();
        format!("{v}E{:+03}", e.parse::<i32>().unwrap())
    } else {
        n.to_string()
    }
}
pub(super) const HEADER: &str =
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
    s.serialize_u8(mode_code(mode))
}
pub fn mode_code(mode: &str) -> u8 {
    match mode {
        "Cv" => 1,
        "Cc" => 2,
        "Fault" => 3,
        _ => 0,
    }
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
    pub(super) fn row(&self, w: &mut impl Write) -> std::io::Result<()> {
        self.write_row(w, roundtrip)
    }
    fn write_row(&self, w: &mut impl Write, number: fn(f64) -> String) -> std::io::Result<()> {
        writeln!(
            w,
            "{},{},{},{},{},{},{},{},{}",
            timestamp(self.timestamp),
            number(self.voltage),
            number(self.current),
            number(self.power),
            number(self.temperature),
            number(self.energy_wh),
            number(self.capacity_ah),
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
    last_reversal: u64,
    arrivals: VecDeque<DateTime<Utc>>,
}
impl Default for History {
    fn default() -> Self {
        Self {
            samples: VecDeque::new(),
            epoch: Uuid::new_v4(),
            next: 0,
            last_reversal: 0,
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
        if self
            .samples
            .back()
            .is_some_and(|last| last.timestamp > s.timestamp)
        {
            self.last_reversal = self.next;
        }
        self.samples.push_back(s);
        self.next += 1;
    }
    pub fn has_reversed_time(&self) -> bool {
        self.last_reversal > self.next - self.samples.len() as u64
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
    fn window(&self, cursor: u64, epoch: Option<Uuid>) -> (u64, u64) {
        let oldest = self.next - self.samples.len() as u64;
        let requested = if epoch == Some(self.epoch) {
            cursor.min(self.next)
        } else {
            oldest
        };
        (oldest, requested)
    }
    // The device owner only copies the requested ring slice. If the page
    // closes a 128-point statistic block, also take its retained prefix;
    // the pipe writer, not the device owner, computes all six summaries.
    pub fn wave_block(&self, cursor: u64, limit: usize, epoch: Option<Uuid>) -> wave::Block {
        let (oldest, requested) = self.window(cursor, epoch);
        let start = requested.max(oldest);
        let end = self.next.min(start + limit as u64);
        let first = if end / wave::GROUP > start / wave::GROUP {
            (start - start % wave::GROUP).max(oldest)
        } else {
            start
        };
        let rows = self
            .samples
            .range((first - oldest) as usize..(end - oldest) as usize)
            .copied()
            .collect();
        wave::Block::Live {
            epoch: self.epoch,
            oldest,
            requested,
            prefix: (start - first) as usize,
            rows,
        }
    }
    pub fn page(
        &self,
        source: &'static str,
        cursor: u64,
        limit: usize,
        epoch: Option<Uuid>,
    ) -> Page {
        let (oldest, requested) = self.window(cursor, epoch);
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
fn fields<'a>(cell: impl Fn(usize) -> Option<&'a str>) -> Option<Sample> {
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
        timestamp: parse_time(cell(0)?)?,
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
// Studio's fixed UTC format can be decoded without a general RFC3339 scan.
// Keep the same parser for nonstandard formats, including offset timestamps.
fn fixed_utc(b: &[u8]) -> bool {
    b.len() == 33
        && b.ends_with(b"+00:00")
        && [b[4], b[7], b[10], b[13], b[16], b[19]] == *b"--T::."
        && &b[17..19] != b"60"
}
fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    let b = text.as_bytes();
    if !fixed_utc(b) {
        return text.parse().ok();
    }
    let digits = |part: &[u8]| {
        let mut n = 0u32;
        for byte in part {
            if !byte.is_ascii_digit() {
                return None;
            }
            n = 10 * n + u32::from(byte - b'0');
        }
        Some(n)
    };
    let date = chrono::NaiveDate::from_ymd_opt(
        digits(&b[..4])? as i32,
        digits(&b[5..7])?,
        digits(&b[8..10])?,
    )?;
    Some(
        date.and_hms_nano_opt(
            digits(&b[11..13])?,
            digits(&b[14..16])?,
            digits(&b[17..19])?,
            digits(&b[20..27])? * 100,
        )?
        .and_utc(),
    )
}
fn parse_row(row: &csv::StringRecord, index: &[usize]) -> Option<Sample> {
    fields(|i| row.get(index[i]).map(str::trim))
}
fn standard_row(line: &str) -> Option<Sample> {
    let mut parts = line.split(',');
    let cells: [&str; 9] = std::array::from_fn(|_| parts.next().unwrap_or_default());
    fields(|i| Some(cells[i]))
}
// The common case has a fixed-width UTC stamp and six short numeric cells.
// Check the spelling instead of rebuilding the whole CSV row (especially the
// date). Non-integers still require a shortest roundtrip, including exact ties.
fn archive_row(content: &str, legacy: &mut Vec<u8>) -> Result<Sample> {
    let mut parts = content.split(',');
    let cells: [&str; 9] = std::array::from_fn(|_| parts.next().unwrap_or_default());
    ensure(parts.next().is_none())?;
    let s = fields(|i| Some(cells[i])).ok_or(INVALID)?;
    ensure(fixed_utc(cells[0].as_bytes()) || cells[0] == timestamp(s.timestamp))?;
    ensure(cells[7] == if s.output_on { "true" } else { "false" } && cells[8] == s.mode)?;
    let numbers = [
        s.voltage,
        s.current,
        s.power,
        s.temperature,
        s.energy_wh,
        s.capacity_ah,
    ];
    for (text, number) in cells[1..7].iter().zip(numbers) {
        // Every integer up to 15 decimal digits is exactly representable.
        let digits = text.strip_prefix('-').unwrap_or(text);
        if digits.len() <= 15
            && (digits == "0" || !digits.starts_with('0'))
            && digits.bytes().all(|b| b.is_ascii_digit())
        {
            continue;
        }
        if *text != roundtrip(number) {
            // An older Rust row must use its old spelling for the *entire*
            // line. Never accept a mixture of independently rounded cells.
            legacy.clear();
            s.write_row(legacy, legacy_roundtrip)?;
            ensure(legacy.strip_suffix(b"\n") == Some(content.as_bytes()))?;
            break;
        }
    }
    Ok(s)
}
#[cfg(test)]
pub fn archived_rows(path: &Path, count: usize) -> Result<Vec<Sample>> {
    archived_rows_until(path, count, &AtomicBool::new(false))
}
// Unlike ordinary replay, archives must match their metadata exactly. Never skip a
// malformed row, silently change indices, or load an unbounded line from a corrupt file.
pub fn archived_rows_until(path: &Path, count: usize, cancel: &AtomicBool) -> Result<Vec<Sample>> {
    ensure(count > 0 && count <= 500000)?;
    if cancel.load(Ordering::Relaxed) {
        return Err(UNAVAILABLE);
    }
    let mut r = BufReader::with_capacity(64 * 1024, ordinary(path, MAX_BYTES)?);
    let mut line = String::new();
    let mut rows: Vec<Sample> = Vec::with_capacity(count);
    let mut legacy = Vec::new();
    for i in 0..=count {
        if i % 512 == 0 && cancel.load(Ordering::Relaxed) {
            return Err(UNAVAILABLE);
        }
        line.clear();
        let n = (&mut r).take(1026).read_line(&mut line)?;
        ensure((1..=1025).contains(&n))?;
        let content = line.strip_suffix('\n').unwrap_or(&line);
        let content = content.strip_suffix('\r').unwrap_or(content);
        if i == 0 {
            ensure(content == HEADER)?;
            continue;
        }
        let row = archive_row(content, &mut legacy)?;
        ensure(
            rows.last()
                .is_none_or(|last| last.timestamp <= row.timestamp),
        )?;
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
// CsvTelemetryPlayer reads one physical line at a time. In particular, an
// unmatched quote in a damaged row must not consume later valid samples.
fn replay_cells(line: &str, row: &mut csv::StringRecord) {
    row.clear();
    if !line.contains('"') {
        row.extend(line.split(','));
        return;
    }
    let mut quoted = false;
    let mut field = String::new();
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' if quoted && chars.next_if_eq(&'"').is_some() => field.push('"'),
            '"' => quoted = !quoted,
            ',' if !quoted => {
                row.push_field(&field);
                field.clear();
            }
            _ => field.push(ch),
        }
    }
    row.push_field(&field);
}

impl Replay {
    fn load(file: File, name: &str) -> Result<Self> {
        // Limit bytes before decoding, not the expanded UTF-8 text. Only replay
        // detects BOMs; archived_rows deliberately requires canonical UTF-8.
        let mut reader = BufReader::with_capacity(64 * 1024, file.take(MAX_BYTES + 1));
        let (bom, utf16) = match reader.fill_buf()? {
            [0xff, 0xfe, ..] => (2, Some(u16::from_le_bytes as fn([u8; 2]) -> u16)),
            [0xfe, 0xff, ..] => (2, Some(u16::from_be_bytes as fn([u8; 2]) -> u16)),
            [0xef, 0xbb, 0xbf, ..] => (3, None),
            _ => (0, None),
        };
        reader.consume(bom);
        let mut bytes = Vec::new();
        let mut units = Vec::new();
        enum Line {
            End,
            Text,
            Invalid,
        }
        let mut read_line = |line: &mut String| -> Result<Line> {
            line.clear();
            let mut seen = false;
            let mut invalid = false;
            if let Some(decode) = utf16 {
                units.clear();
                while !reader.fill_buf()?.is_empty() {
                    seen = true;
                    let mut pair = [0; 2];
                    if let Err(e) = reader.read_exact(&mut pair) {
                        if e.kind() != std::io::ErrorKind::UnexpectedEof {
                            return Err(e.into());
                        }
                        invalid = true;
                        break;
                    }
                    let unit = decode(pair);
                    if matches!(unit, 10 | 13) {
                        break;
                    }
                    if units.len() < MAX_REPLAY_LINE / 2 {
                        units.push(unit);
                    } else {
                        invalid = true;
                    }
                }
                if !invalid {
                    line.extend(
                        char::decode_utf16(units.iter().copied())
                            .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)),
                    );
                }
            } else {
                bytes.clear();
                // CR, LF and CRLF are all accepted. A leftover LF simply
                // yields an empty data line, ignored below.
                loop {
                    let buf = reader.fill_buf()?;
                    if buf.is_empty() {
                        break;
                    }
                    seen = true;
                    let end = memchr::memchr2(b'\r', b'\n', buf);
                    let content = end.unwrap_or(buf.len());
                    let n = end.map_or(buf.len(), |i| {
                        i + 1 + usize::from(buf[i] == b'\r' && buf.get(i + 1) == Some(&b'\n'))
                    });
                    invalid |= bytes.len() + content > MAX_REPLAY_LINE;
                    if !invalid {
                        bytes.extend_from_slice(&buf[..content]);
                    }
                    reader.consume(n);
                    if end.is_some() {
                        break;
                    }
                }
                if !invalid {
                    line.push_str(&String::from_utf8_lossy(&bytes));
                }
            }
            ensure(reader.get_ref().limit() > 0)?;
            Ok(if invalid {
                Line::Invalid
            } else if seen {
                Line::Text
            } else {
                Line::End
            })
        };
        let mut line = String::new();
        ensure(matches!(read_line(&mut line)?, Line::Text))?;
        let standard = line.trim_end() == HEADER;
        let mut headers = csv::StringRecord::new();
        replay_cells(line.trim_end(), &mut headers);
        headers.trim();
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
        let mut row = csv::StringRecord::with_capacity(256, 9);
        let mut queue = VecDeque::new();
        let mut skipped = 0;
        loop {
            match read_line(&mut line)? {
                Line::End => break,
                Line::Invalid => {
                    ensure(queue.len() + skipped < 1_000_000)?;
                    skipped += 1;
                    continue;
                }
                Line::Text => (),
            }
            let text = line.trim_end();
            if text.is_empty() {
                continue;
            }
            let parsed = if standard && !text.contains('"') {
                standard_row(text)
            } else {
                None
            }
            .or_else(|| {
                replay_cells(text, &mut row);
                parse_row(&row, &index)
            });
            ensure(queue.len() + skipped < 1_000_000)?;
            if let Some(s) = parsed {
                queue.push_back(s);
            } else {
                skipped += 1;
            }
        }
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
    fn recording_fast_path_matches_general_parser_at_tick_and_calendar_boundaries() {
        for time in [
            "0001-01-01T00:00:00.0000000+00:00",
            "9999-12-31T23:59:59.9999999+00:00",
            "2024-02-29T23:59:59.9999999+00:00",
            "2016-12-31T23:59:60.0000000+00:00",
            "2025-02-29T23:59:59.9999999+00:00",
            "2026-00-01T00:00:00.0000000+00:00",
            "2026-01-01T24:00:00.0000000+00:00",
            "2026-01-01T00:60:00.0000000+00:00",
            "2026-12-26T23:59:58.1234567+08:00",
            "2026-12-26T23:59:58.1234567Z",
            "2026-12-26T23:59:58.1234x67+00:00",
        ] {
            assert_eq!(parse_time(time), time.parse().ok(), "{time}");
            let line = format!("{time},12.345,0.45,4.321,26.5,1.23456E-06,7.89E-08,true,Cv");
            let mut row = csv::StringRecord::new();
            replay_cells(&line, &mut row);
            assert_eq!(
                standard_row(&line),
                parse_row(&row, &[0, 1, 2, 3, 4, 5, 6, 7, 8])
            );
        }
    }
    #[test]
    fn managed_utf16_reordered_replay() {
        let file = std::env::temp_dir().join(format!("pss-{}.csv", id()));
        let header = HEADER.replace("voltage_V,current_A", "current_A,voltage_V");
        let text = format!(
            "\u{feff}{header}\r\n1970-01-01T00:00:00.0000001+00:00,10.001,0,0,-3.4,0,0,true,Cv\r\n"
        );
        for encode in [u16::to_le_bytes, u16::to_be_bytes] {
            fs::write(
                &file,
                text.encode_utf16().flat_map(encode).collect::<Vec<_>>(),
            )
            .unwrap();
            let replay = Replay::load(File::open(&file).unwrap(), "test.csv").unwrap();
            assert_eq!(
                (replay.queue[0].voltage, replay.queue[0].current),
                (0., 10.001)
            );
            assert_eq!(replay.queue[0].timestamp.timestamp_subsec_nanos(), 100);
            assert!(archived_rows(&file, 1).is_err());
        }
    }
    #[test]
    fn oversized_lines_are_isolated_and_header_is_required() {
        let file = std::env::temp_dir().join(format!("pss-{}.csv", id()));
        let row = "1970-01-01T00:00:00.0000001+00:00,1,2,3,4,5,6,true,Cv";
        for utf16 in [false, true] {
            let limit = MAX_REPLAY_LINE / if utf16 { 2 } else { 1 };
            let full = format!("{row},{}", "x".repeat(limit - row.len() - 1));
            let write = |s: String| {
                let bytes = if utf16 {
                    s.encode_utf16()
                        .flat_map(u16::to_le_bytes)
                        .collect::<Vec<_>>()
                } else {
                    s.into_bytes()
                };
                fs::write(&file, bytes).unwrap();
                Replay::load(File::open(&file).unwrap(), "test.csv")
            };
            // An overlong row may begin with a perfectly valid sample. Don't
            // accept the prefix and don't consume the next physical row.
            let text = format!(
                "\u{feff}{HEADER}\r\n{full}\r\n{full}x\n{}\r{row}",
                ",".repeat(3 * limit)
            );
            let replay = write(text).unwrap();
            assert_eq!((replay.queue.len(), replay.skipped), (2, 2));
            assert!(write(format!("\u{feff}{HEADER},{}\n{row}", "x".repeat(limit))).is_err());
        }
    }
    #[test]
    fn truncated_utf16_tail_keeps_complete_samples() {
        let file = std::env::temp_dir().join(format!("pss-{}.csv", id()));
        let text =
            format!("\u{feff}{HEADER}\n1970-01-01T00:00:00.0000001+00:00,1,2,3,4,5,6,true,Cv\n");
        let mut bytes = text
            .encode_utf16()
            .flat_map(u16::to_be_bytes)
            .collect::<Vec<_>>();
        bytes.push(0);
        fs::write(&file, bytes).unwrap();
        let replay = Replay::load(File::open(&file).unwrap(), "test.csv").unwrap();
        assert_eq!((replay.queue.len(), replay.skipped), (1, 1));
    }
    #[test]
    fn managed_bad_quote_does_not_swallow_later_samples() {
        let file = std::env::temp_dir().join(format!("pss-{}.csv", id()));
        let row = "1970-01-01T00:00:00.0000001+00:00,1,2,3,4,5,6,true,Cv";
        fs::write(&file, format!("{HEADER}\n{row}\n\"bad,row\n  \n{row}\n")).unwrap();
        let replay = Replay::load(File::open(&file).unwrap(), "test.csv").unwrap();
        assert_eq!((replay.queue.len(), replay.skipped), (2, 1));
    }
    #[test]
    fn replay_cadence_uses_positive_tick_deltas_in_file_order() {
        let file = std::env::temp_dir().join(format!("pss-{}.csv", id()));
        let mut text = format!("{HEADER}\r");
        for ticks in [1, 100002, 100002, 1, 2] {
            text.push_str(&format!(
                "1970-01-01T00:00:00.{ticks:07}+00:00,1,2,3,4,5,6,\"true\",\"Cv\"\r"
            ));
        }
        fs::write(&file, text).unwrap();
        let mut replay = Replay::load(File::open(&file).unwrap(), "test.csv").unwrap();
        replay.start -= Duration::from_secs(1);
        for due in [10000100, 10000100, 10000100, 10000200, 10000200] {
            assert!(replay.due().is_some());
            assert_eq!(replay.due_at, Duration::from_nanos(due));
        }
    }
    #[test]
    fn managed_roundtrip_midpoint() {
        let file = std::env::temp_dir().join(format!("pss-{}.csv", id()));
        let row = "1970-01-01T00:00:00.0000001+00:00,1.0000076293945312,-0,5E-324,1E-05,10000000000000000,1E+17,true,Cv";
        fs::write(&file, format!("{HEADER}\r\n{row}\r\n")).unwrap();
        assert_eq!(roundtrip(1. + 1. / 131072.), "1.0000076293945312");
        let s = archived_rows(&file, 1).unwrap()[0];
        assert_eq!(s.voltage, 1. + 1. / 131072.);
        assert!(s.current.is_sign_negative());
        assert_eq!(s.power.to_bits(), 1);
        let old = row.replace("5312,", "5313,");
        fs::write(&file, format!("{HEADER}\n{old}\n")).unwrap();
        assert_eq!(archived_rows(&file, 1).unwrap()[0], s);
        let noncanonical = row.replace("5312,", "53120,");
        fs::write(&file, format!("{HEADER}\n{noncanonical}\n")).unwrap();
        assert!(archived_rows(&file, 1).is_err());
    }
    #[test]
    fn archive_fast_check_matches_canonical_output_and_rejects_mixed_formats() {
        let mut buf = vec![];
        let mut legacy = vec![];
        let mut seed = 2718281828459045u64;
        for i in 0..5000 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let n = f64::from_bits(seed);
            if !n.is_finite() {
                continue;
            }
            let s = Sample {
                timestamp: DateTime::from_timestamp_nanos(100 * i),
                current: n,
                output_on: i % 2 == 0,
                mode: "Cv",
                voltage: -0.,
                energy_wh: 1. + 1. / 131072.,
                ..Sample::blank()
            };
            for write in [roundtrip, legacy_roundtrip] {
                buf.clear();
                s.write_row(&mut buf, write).unwrap();
                let line = std::str::from_utf8(&buf).unwrap().trim_end();
                let row = archive_row(line, &mut legacy).unwrap();
                assert_eq!(row.current.to_bits(), n.to_bits());
                assert_eq!(row.timestamp, s.timestamp);
                assert!(row.voltage.is_sign_negative());
            }
        }
        let good = "1970-01-01T00:00:00.0000001+00:00,-0,1,2,3,4,5,true,Cv";
        for (old, bad) in [
            ("true", "True"),
            ("Cv", "1"),
            ("Cv", "cv"),
            ("Cv", "Cv,"),
            ("-0,", "-00,"),
            ("-0,", " 0,"),
            ("-0,", "+0,"),
            ("-0,", "0.0,"),
            ("-0,", "9007199254740993,"),
            (".0000001+00:00", ".0000001Z"),
            ("1,2,", "1.0000076293945312,1.0000076293945313,"),
        ] {
            assert!(
                archive_row(&good.replace(old, bad), &mut legacy).is_err(),
                "{bad}"
            );
        }
    }
    #[test]
    fn invalid_paths() {
        for n in ["../x.csv", "C:x.csv", "x.CSV.exe", ".csv", "..\\a.csv"] {
            assert!(!safe(n))
        }
    }
}
