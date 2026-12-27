//! Compatible with TelemetryCaptureStore: JSON is the commit marker; a CSV
//! without validated, matching metadata is never treated as a capture.
use super::*;
use chrono::DateTime;
use std::{fs, path::Path, sync::Arc};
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
    fn load(path: &Path, budget: usize) -> Result<Self> {
        let raw = data::read_bounded(path, MAX_META)?;
        let raw = raw.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&raw);
        let meta: Metadata = serde_json::from_slice(raw).map_err(|_| INVALID)?;
        meta.validate(budget)?;
        ensure(path.file_stem().and_then(|s| s.to_str()) == Some(meta.stem().as_str()))?;
        let rows = if let Some(name) = &meta.csv_file_name {
            data::archived_rows(&path.with_file_name(name), meta.sample_count)?
        } else {
            vec![]
        };
        ensure(
            rows.windows(2).all(|w| w[0].timestamp <= w[1].timestamp)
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
        if json.try_exists()? || csv.try_exists()? {
            return Err(IO);
        }
        let bytes = serde_json::to_vec(&meta).map_err(|_| IO)?;
        ensure(bytes.len() <= MAX_META as usize)?;
        let tmp = format!(".{stem}.{}", id());
        let json_tmp = dir.join(format!("{tmp}.json.tmp"));
        let mut writer = fs::File::create_new(&json_tmp)?;
        writer.write_all(&bytes)?;
        writer.sync_all()?;
        drop(writer);
        if meta.csv_file_name.is_some() {
            let name = format!("{tmp}.csv.tmp");
            data::save_csv(dir, &name, &self.rows)?;
            publish_new(&dir.join(name), &csv)?;
        }
        publish_new(&json_tmp, &json)?;
        Ok(meta.csv_file_name)
    }
}
fn publish_new(src: &Path, dst: &Path) -> Result<()> {
    // Non-overwriting, same-directory publication. Leave failed artifacts intact.
    fs::hard_link(src, dst)?;
    let _ = fs::remove_file(src);
    Ok(())
}
pub fn recent(dir: &Path, legacy: Option<PathBuf>) -> VecDeque<Capture> {
    let mut paths = Vec::new();
    for base in std::iter::once(dir).chain(legacy.as_deref()) {
        if data::safe_dir(base).is_err() {
            continue;
        }
        let Ok(entries) = fs::read_dir(base) else {
            continue;
        };
        for e in entries.flatten() {
            let name = e.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("capture_")
                && name.ends_with(".json")
                && let Ok(at) = e.metadata().and_then(|m| m.modified())
            {
                paths.push((at, e.path()));
            }
        }
    }
    paths.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    let mut retained = Vec::new();
    let mut budget = MAX_SAMPLES;
    for (_, path) in paths.into_iter().take(MAX_RECORDS * 2) {
        if let Ok(c) = Capture::load(&path, budget)
            && !retained.iter().any(|r: &Capture| r.meta.id == c.meta.id)
        {
            budget -= c.rows.len();
            retained.push(c);
            if retained.len() == MAX_RECORDS {
                break;
            }
        }
    }
    retained.sort_by_key(|c| std::cmp::Reverse(c.meta.triggered_at));
    retained.into()
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(Capture::load(&path, 1).is_err());
        let restored = recent(&root.join("local"), Some(dir));
        assert_eq!(restored.len(), 1);
        let c = &restored[0];
        assert_eq!(c.rows[0].timestamp, c.meta.triggered_at);
        assert_eq!(Some(c.rows[1].timestamp), c.meta.completed_at);
        assert_eq!(c.rows[0].voltage, 1. + 1. / 131072.);
        assert_eq!(
            c.meta.view()["configuration"]["conditions"][0]["threshold"],
            c.rows[0].voltage
        );
    }
}
