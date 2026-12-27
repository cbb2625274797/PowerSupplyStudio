//! Compatible with TelemetryCaptureStore: JSON is the commit marker; a CSV
//! without validated, matching metadata is never treated as a capture.
use super::*;
use chrono::DateTime;
use std::{
    cmp::Reverse,
    collections::BTreeSet,
    fs,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use trigger::Rules;

pub const MAX_SAMPLES: usize = 500_000;
pub const MAX_RECORDS: usize = 32;
const MAX_META: u64 = 65536;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Metadata {
    pub id: Uuid,
    pub session_id: String,
    pub reason: String,
    pub triggered_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
    pub trigger_index: usize,
    pub pre_trigger_complete: bool,
    pub post_trigger_complete: bool,
    pub incomplete_reason: Option<String>,
    pub csv_file_name: Option<String>,
    pub sample_count: usize,
    pub configuration: Rules,
    pub source_kind: String,
}
impl Metadata {
    pub fn view(&self) -> Value {
        let mut v = json!(self);
        v["isComplete"] = json!(
            self.pre_trigger_complete
                && self.post_trigger_complete
                && self.incomplete_reason.is_none()
        );
        v
    }
    fn stem(&self) -> String {
        format!(
            "capture_{}_{}",
            self.triggered_at.format("%Y%m%d_%H%M%S_%3f"),
            self.id.simple()
        )
    }
    fn csv_name(&self) -> Option<String> {
        (self.sample_count != 0).then(|| format!("{}.csv", self.stem()))
    }
    fn read(path: &Path, budget: usize) -> Result<Self> {
        let raw = data::read_bounded(path, MAX_META)?;
        let raw = raw.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&raw);
        let meta: Self = serde_json::from_slice(raw).map_err(|_| INVALID)?;
        meta.validate(budget)?;
        ensure(
            path.file_name().and_then(|s| s.to_str())
                == Some(format!("{}.json", meta.stem()).as_str()),
        )?;
        Ok(meta)
    }
    fn validate(&self, budget: usize) -> Result<()> {
        ensure(
            !self.id.is_nil()
                && !self.session_id.trim().is_empty()
                && self.session_id.len() <= 512
                && !self.reason.trim().is_empty()
                && self.reason.encode_utf16().count() <= 4096
                && self
                    .incomplete_reason
                    .as_ref()
                    .is_none_or(|s| s.encode_utf16().count() <= 4096)
                && self.sample_count <= budget.min(MAX_SAMPLES)
                && self.trigger_index <= self.sample_count
                && matches!(
                    self.source_kind.as_str(),
                    "hardware" | "simulation" | "replay"
                )
                && self.csv_file_name == self.csv_name()
                && self.completed_at.is_none_or(|at| at >= self.triggered_at),
        )?;
        self.configuration.validate()
    }
}
#[derive(Clone)]
pub struct Capture {
    pub meta: Metadata,
    pub rows: Arc<Vec<Sample>>,
    pub saved: bool,
}
impl Capture {
    fn load(path: &Path, meta: Metadata, cancel: &AtomicBool) -> Result<Self> {
        let rows = if let Some(name) = &meta.csv_file_name {
            data::archived_rows_until(&path.with_file_name(name), meta.sample_count, cancel)?
        } else {
            vec![]
        };
        ensure(
            !cancel.load(Ordering::Relaxed)
                && rows.len() == meta.sample_count
                && meta
                    .completed_at
                    .is_none_or(|at| rows.last().is_none_or(|s| s.timestamp <= at)),
        )?;
        Ok(Self {
            meta,
            rows: Arc::new(rows),
            saved: true,
        })
    }
    pub fn publish(&self, dir: &Path) -> Result<Option<String>> {
        let mut meta = self.meta.clone();
        meta.csv_file_name = meta.csv_name();
        meta.validate(MAX_SAMPLES)?;
        ensure(self.rows.len() == meta.sample_count)?;
        data::safe_dir(dir)?;
        fs::create_dir_all(dir)?;
        data::safe_dir(dir)?;
        let stem = meta.stem();
        let json = dir.join(format!("{stem}.json"));
        let csv = dir.join(format!("{stem}.csv"));
        if entry_exists(&json)? {
            return Err(IO);
        }
        // A previous attempt may have committed the CSV but not its JSON.
        // Keep the verified handle open through the non-overwriting commit.
        let orphan = if entry_exists(&csv)? {
            if meta.csv_file_name.is_none()
                || meta
                    .completed_at
                    .is_some_and(|end| self.rows.last().is_some_and(|s| s.timestamp > end))
            {
                return Err(IO);
            }
            Some(verify_orphan(&csv, &self.rows)?)
        } else {
            None
        };
        let bytes = serde_json::to_vec(&meta).map_err(|_| IO)?;
        ensure(bytes.len() <= MAX_META as usize)?;
        let tmp = format!(".{stem}.{}", id());
        let json_tmp = dir.join(format!("{tmp}.json.tmp"));
        let mut writer = fs::File::create_new(&json_tmp)?;
        writer.write_all(&bytes)?;
        writer.sync_all()?;
        drop(writer);
        if meta.csv_file_name.is_some() && orphan.is_none() {
            let name = format!("{tmp}.csv.tmp");
            data::save_csv(dir, &name, &self.rows)?;
            publish_new(&dir.join(name), &csv)?;
        }
        if let Some(file) = orphan.as_ref() {
            data::safe_dir(dir)?;
            check_single_file(file, &csv)?;
        }
        publish_new(&json_tmp, &json)?;
        Ok(meta.csv_file_name)
    }
}
// Unlike try_exists, count dangling symlinks as conflicts too.
fn entry_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(IO),
    }
}

#[cfg(windows)]
fn check_single_file(file: &fs::File, _: &Path) -> Result<()> {
    use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
    // MetadataExt::number_of_links is not stable. Query the open handle.
    #[repr(C)]
    #[derive(Default)]
    struct StandardInfo {
        allocation_size: i64,
        end_of_file: i64,
        links: u32,
        delete_pending: u8,
        directory: u8,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandleEx(
            handle: std::os::windows::io::RawHandle,
            class: i32,
            info: *mut StandardInfo,
            size: u32,
        ) -> i32;
    }
    let m = file.metadata()?;
    if !m.is_file() || m.file_attributes() & 0x400 != 0 {
        return Err(IO);
    }
    let mut info = StandardInfo::default();
    // SAFETY: class 1 (FileStandardInfo) receives a writable FILE_STANDARD_INFO
    // of the correct size, and the borrowed handle remains live during the call.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            1,
            &mut info,
            size_of::<StandardInfo>() as u32,
        )
    };
    if ok == 0 || info.links != 1 || info.delete_pending != 0 {
        return Err(IO);
    }
    Ok(())
}

#[cfg(unix)]
fn check_single_file(file: &fs::File, path: &Path) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata()?;
    let entry = fs::symlink_metadata(path)?;
    if !entry.is_file() || m.nlink() != 1 || (entry.dev(), entry.ino()) != (m.dev(), m.ino()) {
        return Err(IO);
    }
    Ok(())
}

#[cfg(not(any(windows, unix)))]
fn check_single_file(_: &fs::File, _: &Path) -> Result<()> {
    Err(IO)
}

fn verify_orphan(path: &Path, rows: &[Sample]) -> Result<fs::File> {
    use std::io::{BufReader, Read};
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        let m = fs::symlink_metadata(path)?;
        if !m.is_file() || m.file_attributes() & 0x400 != 0 {
            return Err(IO);
        }
        fs::File::options()
            .read(true)
            .share_mode(1) // FILE_SHARE_READ: deny writes and replacement until commit.
            .custom_flags(0x0020_0000) // FILE_FLAG_OPEN_REPARSE_POINT
            .open(path)?
    };
    #[cfg(not(windows))]
    let file = data::ordinary(path, 256 * 1024 * 1024)?;
    check_single_file(&file, path)?;
    let mut reader = BufReader::new(file);
    let mut actual = [0u8; 1024];
    let mut compare = |expected: &[u8]| -> Result<()> {
        let buf = actual.get_mut(..expected.len()).ok_or(IO)?;
        reader.read_exact(buf)?;
        if buf != expected {
            return Err(IO);
        }
        Ok(())
    };
    compare(data::HEADER.as_bytes())?;
    compare(b"\n")?;
    let mut line = Vec::with_capacity(256);
    let mut previous = None;
    for s in rows {
        if previous.is_some_and(|t| s.timestamp < t) {
            return Err(IO);
        }
        previous = Some(s.timestamp);
        let numbers = [
            s.voltage,
            s.current,
            s.power,
            s.temperature,
            s.energy_wh,
            s.capacity_ah,
        ];
        if !matches!(s.mode, "Cv" | "Cc" | "Off" | "Fault")
            || !numbers.iter().all(|n| n.is_finite())
        {
            return Err(IO);
        }
        line.clear();
        s.row(&mut line)?;
        compare(&line)?;
    }
    if reader.read(&mut [0])? != 0 {
        return Err(IO);
    }
    Ok(reader.into_inner())
}

fn publish_new(src: &Path, dst: &Path) -> Result<()> {
    // Non-overwriting, same-directory publication. Leave failed artifacts intact.
    fs::hard_link(src, dst)?;
    let _ = fs::remove_file(src);
    Ok(())
}
#[cfg(test)]
pub fn recent(dir: &Path, legacy: Option<PathBuf>) -> VecDeque<Capture> {
    recent_until(dir, legacy, &AtomicBool::new(false)).captures
}

#[derive(Default)]
pub struct Recovery {
    pub captures: VecDeque<Capture>,
    pub stats: RecoveryStats,
}
#[derive(Default)]
pub struct RecoveryStats {
    pub loaded: usize,
    pub unreadable: usize,
    pub invalid_metadata: usize,
    pub invalid_rows: usize,
}
impl RecoveryStats {
    pub fn incomplete(&self) -> bool {
        self.unreadable != 0 || self.invalid_metadata != 0 || self.invalid_rows != 0
    }
}
pub fn recent_until(dir: &Path, legacy: Option<PathBuf>, cancel: &AtomicBool) -> Recovery {
    let mut stats = RecoveryStats::default();
    const MAX_CANDIDATES: usize = MAX_RECORDS * 2;
    // Newest first on reverse iteration. Prefer local on ties, then larger paths.
    let mut paths = BTreeSet::new();
    for (priority, base) in std::iter::once(dir).chain(legacy.as_deref()).enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Recovery::default();
        }
        if data::safe_dir(base).is_err() {
            stats.unreadable += 1;
            continue;
        }
        let entries = match fs::read_dir(base) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => {
                stats.unreadable += 1;
                continue;
            }
        };
        for entry in entries {
            if cancel.load(Ordering::Relaxed) {
                return Recovery::default();
            }
            let Ok(e) = entry else {
                stats.unreadable += 1;
                continue;
            };
            let name = e.file_name();
            if let Some(name) = name.to_str()
                && name.starts_with("capture_")
                && name.ends_with(".json")
            {
                let Ok(at) = e.metadata().and_then(|m| m.modified()) else {
                    stats.unreadable += 1;
                    continue;
                };
                let key = (at, Reverse(priority), e.path());
                if paths.len() == MAX_CANDIDATES {
                    if paths.first().is_some_and(|oldest| oldest >= &key) {
                        continue;
                    }
                    paths.pop_first();
                }
                paths.insert(key);
            }
        }
    }
    let mut retained = Vec::new();
    let mut budget = MAX_SAMPLES;
    for (_, _, path) in paths.into_iter().rev() {
        if cancel.load(Ordering::Relaxed) {
            return Recovery::default();
        }
        let meta = match Metadata::read(&path, MAX_SAMPLES) {
            Ok(meta) => meta,
            Err(IO) => {
                stats.unreadable += 1;
                continue;
            }
            Err(_) => {
                stats.invalid_metadata += 1;
                continue;
            }
        };
        if meta.sample_count > budget {
            continue;
        }
        // Only a fully restored capture claims its ID. A bad CSV permits fallback.
        if retained.iter().any(|r: &Capture| r.meta.id == meta.id) {
            continue;
        }
        if cancel.load(Ordering::Relaxed) {
            return Recovery::default();
        }
        match Capture::load(&path, meta, cancel) {
            Err(IO) => stats.unreadable += 1,
            Err(_) => stats.invalid_rows += 1,
            Ok(c) => {
                budget -= c.rows.len();
                retained.push(c);
                // Even with no sample budget, metadata-only records still fit.
                if retained.len() == MAX_RECORDS {
                    break;
                }
            }
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Recovery::default();
    }
    retained.sort_by_key(|c| Reverse(c.meta.triggered_at));
    stats.loaded = retained.len();
    Recovery {
        captures: retained.into(),
        stats,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn retry_fixture() -> (Capture, PathBuf, PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("pss-retry-{}", id()));
        fs::create_dir(&dir).unwrap();
        let at = "2026-01-02T03:04:05.1334567Z".parse().unwrap();
        let sample = Sample {
            timestamp: at,
            voltage: 1.0000076293945312,
            current: -0.0,
            power: -0.000012345,
            energy_wh: 1e17,
            capacity_ah: 1e-7,
            output_on: true,
            mode: "Cv",
            ..Sample::blank()
        };
        let last = Sample {
            timestamp: at + chrono::Duration::nanoseconds(100),
            mode: "Cc",
            ..sample
        };
        let meta = Metadata {
            id: Uuid::from_u128(1),
            session_id: "test".into(),
            reason: "Current".into(),
            triggered_at: at,
            completed_at: Some(last.timestamp),
            trigger_index: 1,
            pre_trigger_complete: true,
            post_trigger_complete: true,
            incomplete_reason: None,
            csv_file_name: None,
            sample_count: 2,
            configuration: Rules::default(),
            source_kind: "simulation".into(),
        };
        let csv = dir.join(meta.csv_name().unwrap());
        let json = csv.with_extension("json");
        let c = Capture {
            meta,
            rows: Arc::new(vec![sample, last]),
            saved: false,
        };
        (c, dir, csv, json)
    }

    #[test]
    fn orphan_retry_commits_only_missing_json_and_preserves_failed_artifacts() {
        let (c, dir, csv, json) = retry_fixture();
        let name = c.meta.csv_name().unwrap();
        data::save_csv(&dir, &name, &c.rows).unwrap();
        let failed = dir.join(format!(".{}.failed.json.tmp", c.meta.stem()));
        fs::write(&failed, b"partial").unwrap();
        set_time(&csv, 1);
        let before = fs::metadata(&csv).unwrap().modified().unwrap();
        assert_eq!(c.publish(&dir), Ok(Some(name)));
        assert_eq!(fs::metadata(&csv).unwrap().modified().unwrap(), before);
        assert_eq!(fs::read(failed).unwrap(), b"partial");
        let meta = Metadata::read(&json, 2).unwrap();
        assert_eq!(meta.trigger_index, 1);
        let restored = Capture::load(&json, meta, &AtomicBool::new(false)).unwrap();
        assert_eq!(restored.rows, c.rows);
        let bytes = fs::read(&json).unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert_eq!(fs::read(&json).unwrap(), bytes);
        assert_eq!(fs::read_dir(dir).unwrap().count(), 3);
    }

    #[test]
    fn orphan_retry_rejects_even_equivalent_noncanonical_bytes() {
        let (c, dir, _, _) = retry_fixture();
        data::save_csv(&dir, "ref.csv", &c.rows).unwrap();
        let raw = fs::read_to_string(dir.join("ref.csv")).unwrap();
        for (i, changed) in [
            raw.replace("timestamp_utc", "Timestamp_utc"),
            raw.replace(".1334568", ".1334569"),
            raw.replace("1.0000076293945312", "1.0000076293945313"),
            raw.replace(",-0,", ",0,"),
            raw.replace(",26,", ",27,"),
            raw.replace("true", "True"),
            raw.replace("Cc", "Cv"),
            raw.replace('\n', "\r\n"),
            raw.trim_end().to_owned(),
            format!("{raw}\0"),
            format!("{raw}\n"),
            String::new(),
        ]
        .into_iter()
        .enumerate()
        {
            assert_ne!(changed, raw);
            let case = dir.join(i.to_string());
            fs::create_dir(&case).unwrap();
            let csv = case.join(c.meta.csv_name().unwrap());
            fs::write(&csv, &changed).unwrap();
            assert_eq!(c.publish(&case), Err(IO), "case {i}");
            assert_eq!(fs::read_to_string(&csv).unwrap(), changed);
            assert_eq!(fs::read_dir(case).unwrap().count(), 1);
        }
    }

    #[test]
    fn orphan_retry_refuses_links_directories_and_json_conflicts() {
        let (c, dir, csv, json) = retry_fixture();
        data::save_csv(&dir, "ref.csv", &c.rows).unwrap();
        fs::hard_link(dir.join("ref.csv"), &csv).unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert!(!json.exists());
        assert_eq!(
            fs::read(csv).unwrap(),
            fs::read(dir.join("ref.csv")).unwrap()
        );
        let (c, dir, csv, json) = retry_fixture();
        fs::create_dir(&csv).unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert!(!json.exists());
        assert!(csv.is_dir());
        let (c, dir, csv, json) = retry_fixture();
        fs::write(&json, b"broken").unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert_eq!(fs::read(&json).unwrap(), b"broken");
        assert!(!csv.exists());
        let (mut c, dir, csv, json) = retry_fixture();
        c.meta.sample_count = 0;
        c.meta.trigger_index = 0;
        c.rows = Arc::new(vec![]);
        fs::write(csv, b"").unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert!(!json.exists());
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn orphan_retry_rejects_symbolic_links() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_file as symlink;
        let (c, dir, csv, json) = retry_fixture();
        data::save_csv(&dir, "ref.csv", &c.rows).unwrap();
        let result = symlink(dir.join("ref.csv"), &csv);
        #[cfg(windows)]
        if matches!(&result, Err(e) if e.raw_os_error() == Some(1314)) {
            eprintln!("skipping symlink fixture: Windows privilege unavailable");
            return;
        }
        result.unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert!(!json.exists());
        assert!(csv.is_symlink());
        let (c, dir, csv, json) = retry_fixture();
        symlink(dir.join("missing"), &json).unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert!(json.is_symlink());
        assert!(!csv.exists());
    }

    #[cfg(windows)]
    #[test]
    fn orphan_verification_excludes_writers_through_commit() {
        let (c, dir, csv, json) = retry_fixture();
        data::save_csv(&dir, &c.meta.csv_name().unwrap(), &c.rows).unwrap();
        let writer = fs::File::options().write(true).open(&csv).unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert!(!json.exists());
        drop(writer);
        let guard = verify_orphan(&csv, &c.rows).unwrap();
        assert!(fs::File::options().write(true).open(&csv).is_err());
        drop(guard);
        assert!(c.publish(&dir).is_ok());
    }

    #[test]
    fn orphan_formatter_matches_writer_across_buffers() {
        let (c, dir, csv, _) = retry_fixture();
        let mut seed = 42u64;
        let rows: Vec<_> = (0..2048)
            .map(|_| {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let n = f64::from_bits(seed);
                Sample {
                    voltage: if n.is_finite() { n } else { 0. },
                    ..c.rows[0]
                }
            })
            .collect();
        data::save_csv(&dir, &c.meta.csv_name().unwrap(), &rows).unwrap();
        assert!(verify_orphan(&csv, &rows).is_ok());
        assert!(verify_orphan(&csv, &rows[..2047]).is_err());
    }

    #[test]
    fn orphan_retry_requires_restorable_time_order_and_completion() {
        let (mut c, dir, csv, json) = retry_fixture();
        data::save_csv(&dir, &c.meta.csv_name().unwrap(), &c.rows).unwrap();
        c.meta.completed_at = Some(c.meta.triggered_at);
        assert_eq!(c.publish(&dir), Err(IO));
        assert!(csv.exists());
        assert!(!json.exists());
        let (mut c, dir, csv, json) = retry_fixture();
        Arc::make_mut(&mut c.rows).reverse();
        data::save_csv(&dir, &c.meta.csv_name().unwrap(), &c.rows).unwrap();
        assert_eq!(c.publish(&dir), Err(IO));
        assert!(csv.exists());
        assert!(!json.exists());
    }

    #[test]
    fn concurrent_orphan_retries_commit_exactly_one_marker() {
        let (c, dir, csv, json) = retry_fixture();
        data::save_csv(&dir, &c.meta.csv_name().unwrap(), &c.rows).unwrap();
        let before = fs::read(&csv).unwrap();
        let start = std::sync::Barrier::new(2);
        let retry = || {
            start.wait();
            c.publish(&dir)
        };
        std::thread::scope(|scope| {
            let other = scope.spawn(retry);
            let first = retry();
            let second = other.join().unwrap();
            assert_ne!(first.is_ok(), second.is_ok());
        });
        assert_eq!(Metadata::read(&json, 2).unwrap().id, c.meta.id);
        assert_eq!(fs::read(csv).unwrap(), before);
    }

    fn set_time(path: &Path, seconds: u64) {
        use std::time::{Duration, UNIX_EPOCH};
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000 + seconds))
            .unwrap();
    }

    fn empty_record(dir: &Path, n: u128) -> PathBuf {
        let meta = Metadata {
            id: Uuid::from_u128(n),
            session_id: "test".into(),
            reason: "Current".into(),
            triggered_at: "2026-01-02T03:04:05Z".parse().unwrap(),
            completed_at: None,
            trigger_index: 0,
            pre_trigger_complete: false,
            post_trigger_complete: false,
            incomplete_reason: None,
            csv_file_name: None,
            sample_count: 0,
            configuration: Rules::default(),
            source_kind: "simulation".into(),
        };
        let path = dir.join(format!("{}.json", meta.stem()));
        fs::write(&path, serde_json::to_vec(&meta).unwrap()).unwrap();
        path
    }

    #[test]
    fn empty_records_need_no_csv_but_require_exact_name_and_respect_cancel() {
        let dir = std::env::temp_dir().join(format!("pss-archive-{}", id()));
        fs::create_dir_all(&dir).unwrap();
        let path = empty_record(&dir, 1);
        assert!(Metadata::read(&path, 0).is_ok());
        let alias = dir.join("capture_wrong.json");
        fs::copy(&path, &alias).unwrap();
        assert!(Metadata::read(&alias, 0).is_err());
        assert!(
            recent_until(&dir, None, &AtomicBool::new(true))
                .captures
                .is_empty()
        );
        let restored = recent(&dir, None);
        assert_eq!(restored.len(), 1);
        assert!(restored[0].rows.is_empty());
    }

    #[test]
    fn recovery_reports_corruption_but_not_a_missing_directory_or_normal_duplicates() {
        let dir = std::env::temp_dir().join(format!("pss-restore-{}", id()));
        let cancel = AtomicBool::new(false);
        assert!(!recent_until(&dir, None, &cancel).stats.incomplete());
        fs::create_dir(&dir).unwrap();
        empty_record(&dir, 1);
        let ok = recent_until(&dir, Some(dir.clone()), &cancel);
        assert_eq!(ok.stats.loaded, 1);
        assert!(!ok.stats.incomplete());
        let bad = dir.join("capture_invalid.json");
        fs::write(&bad, "{").unwrap();
        let result = recent_until(&dir, Some(bad), &cancel);
        assert_eq!(result.stats.loaded, 1);
        assert_eq!(result.stats.invalid_metadata, 1);
        assert_eq!(result.stats.unreadable, 1);
        assert!(result.stats.incomplete());
    }

    #[test]
    fn candidate_window_is_shared_and_ties_are_deterministic() {
        let dir = std::env::temp_dir().join(format!("pss-archive-{}", id()));
        let legacy = dir.join("legacy");
        fs::create_dir_all(&legacy).unwrap();
        set_time(&empty_record(&dir, 1), 1);
        set_time(&empty_record(&legacy, 2), 2);
        for n in 3..=65 {
            let base = if n % 2 == 0 { &dir } else { &legacy };
            let path = base.join(format!("capture_{n}.json"));
            fs::write(&path, "broken").unwrap();
            set_time(&path, 3);
        }
        let restored = recent(&dir, Some(legacy));
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].meta.id, Uuid::from_u128(2));
        for n in 3..=35 {
            set_time(&empty_record(&dir, n), 4);
        }
        let restored = recent(&dir, None);
        assert_eq!(restored.len(), MAX_RECORDS);
        assert!(
            restored
                .iter()
                .map(|c| c.meta.id.as_u128())
                .eq((4u128..=35).rev())
        );
    }

    #[test]
    fn managed_capture_pair_restores_with_utc_stem_and_tick_precision() {
        let root = std::env::temp_dir().join(format!("pss-archive-{}", id()));
        let dir = root.join("legacy");
        fs::create_dir_all(&dir).unwrap();
        let stem = "capture_20260102_030405_133_00112233445566778899aabbccddeeff";
        let metadata = r#"{
            "id":"00112233-4455-6677-8899-aabbccddeeff",
            "sessionId":"test","reason":"Current",
            "triggeredAt":"2026-01-02T11:04:05.1334567+08:00",
            "completedAt":"2026-01-02T11:04:05.1334568+08:00",
            "triggerIndex":0,"preTriggerComplete":true,"postTriggerComplete":true,
            "incompleteReason":null,
            "csvFileName":"capture_20260102_030405_133_00112233445566778899aabbccddeeff.csv",
            "sampleCount":2,"sourceKind":"replay",
            "configuration":{"matchMode":"Any","conditions":[{"signal":"Current",
                "comparison":"GreaterThan","threshold":1.0000076293945312,
                "upperThreshold":0,"durationMilliseconds":0,"enabled":true}],
                "preTriggerSeconds":0,"postTriggerSeconds":1E-07,"singleShot":true,"autoSave":true}
        }"#;
        let csv = concat!(
            "timestamp_utc,voltage_V,current_A,power_W,temperature_C,energy_Wh,capacity_Ah,output_on,mode\r\n",
            "2026-01-02T03:04:05.1334567+00:00,1.0000076293945312,2,2,26,0,0,true,Cv\r\n",
            "2026-01-02T03:04:05.1334568+00:00,1,2,2,26,0,0,true,Cc\r\n"
        );
        let path = dir.join(format!("{stem}.json"));
        fs::write(&path, metadata).unwrap();
        fs::write(dir.join(format!("{stem}.csv")), csv).unwrap();
        assert!(Metadata::read(&path, 1).is_err());
        let local = root.join("local");
        fs::create_dir_all(&local).unwrap();
        let local_path = local.join(format!("{stem}.json"));
        fs::write(&local_path, metadata.replace("replay", "hardware")).unwrap();
        set_time(&path, 1);
        set_time(&local_path, 2);
        let local_csv = local.join(format!("{stem}.csv"));
        fs::write(&local_csv, "broken").unwrap();
        let report = recent_until(&local, Some(dir.clone()), &AtomicBool::new(false));
        assert_eq!(report.stats.invalid_rows, 1);
        let restored = report.captures;
        assert_eq!(restored.len(), 1);
        let c = &restored[0];
        assert_eq!(c.meta.source_kind, "replay");
        fs::write(local_csv, csv).unwrap();
        set_time(&local_path, 1);
        let deduped = recent(&local, Some(dir));
        assert_eq!(deduped.len(), 1);
        assert_eq!(deduped[0].meta.source_kind, "hardware");
        assert_eq!(c.rows[0].timestamp, c.meta.triggered_at);
        assert_eq!(Some(c.rows[1].timestamp), c.meta.completed_at);
        assert_eq!(c.rows[0].voltage, 1. + 1. / 131072.);
        assert_eq!(
            c.meta.view()["configuration"]["conditions"][0]["threshold"],
            c.rows[0].voltage
        );
    }
}
