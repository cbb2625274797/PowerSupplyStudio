//! Version 1 of the private Electron wave stream (Windows x64, little endian).
//! A bounded UTF-8 control line precedes exactly 'bytes' binary bytes. Only
//! an explicit child request can produce a frame; public HTTP remains JSON.
use super::*;
use std::{ops::Range, sync::Arc};

pub const GROUP: u64 = 128;
const LIVE_LIMIT: u64 = 8192;
const CAPTURE_LIMIT: u64 = 16384;
const ROW: usize = 8;
const STATS: usize = 6 * 10;

pub enum Block {
    Live {
        epoch: Uuid,
        oldest: u64,
        requested: u64,
        prefix: usize,
        rows: Vec<Sample>,
    },
    Capture {
        id: Uuid,
        rows: Arc<Vec<Sample>>,
        range: Range<usize>,
        plot: bool,
    },
}

impl Block {
    pub fn live(history: &History, query: &Value) -> Result<Self> {
        let epoch = if query.get("epoch").is_some() {
            exact(query, &["epoch", "cursor", "limit"])?;
            Some(guid(string(query, "epoch")?)?)
        } else {
            exact(query, &["cursor", "limit"])?;
            None
        };
        let cursor = index(&query["cursor"], (1 << 53) - 1)?;
        let limit = index(&query["limit"], LIVE_LIMIT)?;
        ensure(limit != 0 && (epoch.is_some() || cursor == 0))?;
        Ok(history.wave_block(cursor as u64, limit, epoch))
    }
    // The plot projection is a separate negotiated child command, never
    // inferred from a short payload. Full capture pages remain available.
    pub fn capture(trigger: &trigger::Trigger, query: &Value, plot: bool) -> Result<Self> {
        exact(query, &["captureId", "cursor", "limit"])?;
        let id = guid(string(query, "captureId")?)?;
        let cursor = index(&query["cursor"], archive::MAX_SAMPLES as u64)?;
        let limit = index(&query["limit"], CAPTURE_LIMIT)?;
        ensure(limit != 0)?;
        let rows = trigger.rows(id)?;
        ensure(cursor <= rows.len())?;
        Ok(Self::Capture {
            id,
            plot,
            range: cursor..(cursor + limit).min(rows.len()),
            rows: Arc::clone(rows),
        })
    }
    // The device owner has already released its borrow. Serialize only on
    // the dedicated pipe thread, including when a slow preset read yields.
    pub fn write(self, request: &str, output: &mut impl Write) -> io::Result<()> {
        let plot = matches!(&self, Self::Capture { plot: true, .. });
        let (meta, rows, start, prefix, groups) = match &self {
            Self::Live {
                epoch,
                oldest,
                requested,
                prefix,
                rows,
            } => {
                let start = *requested.max(oldest);
                let end = start + (rows.len() - prefix) as u64;
                let groups = (end / GROUP - start / GROUP) as usize;
                (
                    json!({"epoch":epoch, "requestedCursor":requested, "oldestCursor":oldest,
                        "nextCursor":end, "lostSamples":start - requested}),
                    rows.as_slice(),
                    start,
                    *prefix,
                    groups,
                )
            }
            Self::Capture {
                id, range, rows, ..
            } => (
                json!({"captureId":id, "nextCursor":range.end, "total":rows.len()}),
                &rows[range.clone()],
                0,
                0,
                0,
            ),
        };
        let visible = &rows[prefix..];
        let bytes = (visible.len() * if plot { 4 } else { ROW } + groups * STATS) * 8;
        let mut buf = Vec::with_capacity(320 + bytes);
        writeln!(
            buf,
            "PSS_ELECTRON_BLOCK {}",
            json!({"id":request, "bytes":bytes, "result":meta})
        )?;
        for s in visible {
            append(&mut buf, s.timestamp.timestamp_millis() as f64);
            if plot {
                for value in [s.voltage, s.current, s.power] {
                    append(&mut buf, value);
                }
                continue;
            }
            for value in channels(s) {
                append(&mut buf, value);
            }
            // An exact 35-bit integer even at u32::MAX. Never narrow the six
            // floating-point channels or route timestamps through Date.parse.
            let status = (u64::from(s.work_seconds) << 3)
                | (u64::from(data::mode_code(s.mode)) << 1)
                | u64::from(s.output_on);
            append(&mut buf, status as f64);
        }
        for index in 0..groups {
            let end = prefix + GROUP as usize * (index + 1) - (start % GROUP) as usize;
            if end < GROUP as usize {
                // The ring evicted the beginning of the very first block.
                // Mark it unavailable; never summarize a partial block as full.
                for _ in 0..STATS {
                    append(&mut buf, f64::NAN);
                }
            } else {
                summarize(&rows[end - GROUP as usize..end], &mut buf);
            }
        }
        output.write_all(&buf)?;
        output.flush()
    }
}

fn append(out: &mut Vec<u8>, n: f64) {
    out.extend_from_slice(&n.to_le_bytes());
}
fn channels(s: &Sample) -> [f64; 6] {
    [
        s.voltage,
        s.current,
        s.power,
        s.temperature,
        s.energy_wh,
        s.capacity_ah,
    ]
}

// Same absolute 128-sample groups and Welford update order as scopeTrace.
// No pixel resampling, viewport dependence or subtraction of expired sums.
fn summarize(group: &[Sample], out: &mut Vec<u8>) {
    let first = channels(&group[0]);
    let last = channels(group.last().unwrap());
    let mut all = [[0.; 10]; 6];
    for (i, a) in all.iter_mut().enumerate() {
        a[0] = first[i];
        a[1] = last[i];
        a[2] = f64::INFINITY;
        a[3] = f64::NEG_INFINITY;
    }
    for (index, sample) in group.iter().enumerate() {
        let time = sample.timestamp.timestamp_millis() as f64;
        for (a, value) in all.iter_mut().zip(channels(sample)) {
            if value < a[2]
                || (value == 0.
                    && a[2] == 0.
                    && value.is_sign_negative()
                    && !a[2].is_sign_negative())
            {
                a[2] = value;
                a[8] = time;
            }
            if value > a[3]
                || (value == 0.
                    && a[3] == 0.
                    && !value.is_sign_negative()
                    && a[3].is_sign_negative())
            {
                a[3] = value;
                a[9] = time;
            }
            a[4] += value;
            a[5] += value * value;
            let delta = value - a[6];
            a[6] += delta / (index + 1) as f64;
            a[7] += delta * (value - a[6]);
        }
    }
    for item in all.into_iter().flatten() {
        append(out, item);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(n: u32) -> Sample {
        Sample {
            timestamp: chrono::DateTime::from_timestamp_millis(1767225600000 + n as i64).unwrap()
                + chrono::TimeDelta::nanoseconds(765_400),
            voltage: f64::from(n),
            current: -1e-35,
            power: -0.,
            temperature: 26.005,
            energy_wh: 1. / 131072.,
            capacity_ah: f64::from_bits(1),
            mode: ["Off", "Cv", "Cc", "Fault"][(n % 4) as usize],
            output_on: n % 2 == 0,
            work_seconds: u32::MAX - n,
            protection: 0,
        }
    }
    fn unpack(block: Block) -> (Value, Vec<f64>) {
        let mut bytes = Vec::new();
        let key = id();
        block.write(&key, &mut bytes).unwrap();
        let end = bytes.iter().position(|b| *b == b'\n').unwrap();
        let header: Value =
            serde_json::from_slice(bytes[..end].strip_prefix(b"PSS_ELECTRON_BLOCK ").unwrap())
                .unwrap();
        assert_eq!(header["id"], key);
        assert_eq!(header["bytes"], bytes.len() - end - 1);
        let body = bytes[end + 1..]
            .chunks_exact(8)
            .map(|b| f64::from_le_bytes(b.try_into().unwrap()))
            .collect();
        (header["result"].clone(), body)
    }
    #[test]
    fn empty_and_invalid_queries_never_invent_samples() {
        let h = History::default();
        for bad in [
            json!({"limit":1}),
            json!({"cursor":0,"limit":8193}),
            json!({"cursor":0,"limit":0}),
            json!({"cursor":1,"limit":1}),
            json!({"cursor":0,"limit":1,"epoch":"bad"}),
            json!({"cursor":0,"limit":1,"other":null}),
            json!({"cursor":0,"limit":1,"epoch":null}),
            json!({"cursor":9007199254740992_u64,"limit":1,"epoch":Uuid::new_v4()}),
        ] {
            assert!(matches!(Block::live(&h, &bad), Err(INVALID)));
        }
        let (meta, rows) = unpack(Block::live(&h, &json!({"cursor":0,"limit":8192})).unwrap());
        assert!(rows.is_empty());
        assert_eq!(meta["nextCursor"], 0);
        let t = trigger::Trigger::default();
        for bad in [
            json!({"captureId":Uuid::new_v4(),"cursor":0,"limit":16385}),
            json!({"captureId":Uuid::new_v4(),"cursor":500001,"limit":12}),
            json!({"captureId":Uuid::new_v4(),"cursor":0,"limit":0}),
        ] {
            for plot in [false, true] {
                assert!(matches!(Block::capture(&t, &bad, plot), Err(INVALID)));
            }
        }
    }
    #[test]
    fn exact_doubles_time_mode_and_counter_across_uneven_pages() {
        let mut h = History::default();
        for i in 0..268 {
            h.push(row(i));
        }
        let (first, values) = unpack(h.wave_block(0, 125, None));
        let epoch = guid(first["epoch"].as_str().unwrap()).unwrap();
        assert_eq!(values.len(), 125 * 8);
        for (i, r) in values.chunks_exact(8).enumerate() {
            let s = row(i as u32);
            assert_eq!(r[0], s.timestamp.timestamp_millis() as f64);
            for (value, expected) in r[1..7].iter().zip(channels(&s)) {
                assert_eq!(value.to_bits(), expected.to_bits());
            }
            let tail = r[7] as u64;
            assert_eq!(tail >> 3, s.work_seconds as u64);
            assert_eq!(tail & 1, s.output_on as u64);
            assert_eq!((tail >> 1) & 3, i as u64 % 4);
        }
        let (meta, v) = unpack(h.wave_block(125, 140, Some(epoch)));
        assert_eq!(meta["nextCursor"], 265);
        assert_eq!(meta["requestedCursor"], 125);
        assert_eq!(v.len(), 140 * 8 + 120);
        let stat = &v[140 * 8..];
        assert_eq!(
            &stat[..8],
            &[0., 127., 0., 127., 8128., 690880., 63.5, 174752.]
        );
        assert_eq!(&stat[8..10], &[1767225600000., 1767225600127.]);
        assert_eq!(&stat[60..64], &[128., 255., 128., 255.]);
        let (_, last) = unpack(h.wave_block(255, 1, Some(epoch)));
        assert_eq!(&last[8..], &stat[60..]);
        let (tail, empty) = unpack(h.wave_block(u32::MAX.into(), 8192, Some(epoch)));
        assert!(empty.is_empty());
        assert_eq!(tail["nextCursor"], 268);
        let (reset, reset_values) = unpack(h.wave_block(200, 8192, Some(Uuid::new_v4())));
        assert_eq!(reset["requestedCursor"], 0);
        assert_eq!(reset_values.len(), 268 * 8 + 120);
    }
    #[test]
    fn lost_ring_prefix_is_not_counted_as_a_full_scope_group() {
        let mut h = History::default();
        h.push(row(2));
        h.push(row(1));
        assert!(h.has_reversed_time());
        for i in 2..400003 {
            h.push(row(i));
        }
        assert!(!h.has_reversed_time());
        let (first, _) = unpack(h.wave_block(0, 1, None));
        let epoch = guid(first["epoch"].as_str().unwrap()).unwrap();
        let (meta, rows) = unpack(h.wave_block(1, 253, Some(epoch)));
        assert_eq!(meta["oldestCursor"], 3);
        assert_eq!(meta["lostSamples"], 2);
        assert_eq!(meta["nextCursor"], 256);
        assert_eq!(rows[1], 3.);
        assert!(rows[253 * 8..253 * 8 + 60].iter().all(|x| x.is_nan()));
        assert_eq!(rows[253 * 8 + 60], 128.);
        let (_, full) = unpack(h.wave_block(0, 8192, None));
        assert_eq!(full.len(), 8192 * 8 + 64 * 60);
    }
    #[test]
    fn archive_frame_owns_the_slice_until_the_last_byte_without_device_access() {
        let id = Uuid::new_v4();
        let rows = Arc::new((0..16385).map(row).collect::<Vec<_>>());
        let block = Block::Capture {
            id,
            rows: Arc::clone(&rows),
            range: 1..16385,
            plot: false,
        };
        assert_eq!(Arc::strong_count(&rows), 2);
        let projection = Block::Capture {
            id,
            range: 1..16385,
            rows: Arc::clone(&rows),
            plot: true,
        };
        drop(rows);
        let (meta, words) = unpack(block);
        let (other, reduced) = unpack(projection);
        assert_eq!(other, meta);
        assert_eq!(reduced.len(), 16384 * 4);
        for (full, plot) in words.chunks_exact(8).zip(reduced.chunks_exact(4)) {
            for (x, y) in full.iter().zip(plot) {
                assert_eq!(x.to_bits(), y.to_bits());
            }
        }
        assert_eq!(
            meta,
            json!({"captureId":id,"nextCursor":16385,"total":16385})
        );
        assert_eq!(words.len(), 16384 * 8);
        assert_eq!(words[1], 1.);
        assert_eq!(words[16383 * 8 + 1], 16384.);
    }
}
