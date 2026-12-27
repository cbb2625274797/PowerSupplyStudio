//! Narrow fast path for the numeric tail of a Studio recording. No filesystem or device access.
//! The caller owns timestamp parsing, CSV compatibility, row limits and cancellation.

#[repr(C)]
#[derive(Debug, PartialEq)]
pub struct Fields {
    values: [f64; 6],
    output: i32,
    mode: i32,
}

const MAX_LEN: usize = 256;

fn decode(text: &str) -> Option<Fields> {
    let mut cells = text.split(',');
    let mut values = [0.0; 6];
    for value in &mut values {
        let number = cells.next()?.parse::<f64>().ok()?;
        if !number.is_finite() {
            return None;
        }
        *value = number;
    }
    let output = match cells.next()? {
        "true" => 1,
        "false" => 0,
        _ => return None,
    };
    let mode = match cells.next()? {
        "Off" => 0,
        "Cv" => 1,
        "Cc" => 2,
        "Fault" => 3,
        _ => return None,
    };
    if cells.next().is_some() {
        return None;
    }
    Some(Fields {
        values,
        output,
        mode,
    })
}

/// Returns 0 without writing a result when the managed parser should handle the row.
///
/// # Safety
/// `input` points to `len` readable UTF-16 units. `out` points to a writable, aligned
/// `Fields` outside that slice. Both are borrowed for this call only.
#[no_mangle]
pub unsafe extern "C" fn pss_replay_fields_v1(
    input: *const u16,
    len: usize,
    out: *mut Fields,
) -> i32 {
    if input.is_null() || out.is_null() || len == 0 || len > MAX_LEN {
        return 0;
    }
    let units = unsafe { std::slice::from_raw_parts(input, len) };
    let mut ascii = [0u8; MAX_LEN];
    for (byte, &unit) in ascii.iter_mut().zip(units) {
        if unit > 127 {
            return 0;
        }
        *byte = unit as u8;
    }
    let Ok(text) = std::str::from_utf8(&ascii[..len]) else {
        return 0;
    };
    let Some(fields) = decode(text) else {
        return 0;
    };
    unsafe { out.write(fields) };
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn units_and_mode_order() {
        assert_eq!(std::mem::size_of::<Fields>(), 56);
        for (mode, name) in ["Off", "Cv", "Cc", "Fault"].iter().enumerate() {
            let result = decode(&format!("0,1.125,2.5E-4,-12.3,0.0002,10,true,{name}")).unwrap();
            assert_eq!(result.values, [0.0, 1.125, 0.00025, -12.3, 0.0002, 10.0]);
            assert_eq!((result.output, result.mode), (1, mode as i32));
        }
    }

    #[test]
    fn rejects_nonfinite_and_nonstandard_fields() {
        for text in [
            "",
            "NaN,0,1,1,1,1,true,Cv",
            "1e400,0,0,0,0,0,true,Cv",
            "0,0,0,0,0,,false,Cv",
            "0,0,0,0,0,0,true,0",
            "0,0,0,0,0,0,off,Off",
            "0,0,0,0,0,0,false,Cc,extra",
        ] {
            assert!(decode(text).is_none());
        }
    }

    #[test]
    fn utf16_boundaries_and_failure_leave_output_untouched() {
        let mut out = Fields {
            values: [12.0; 6],
            output: 0,
            mode: 0,
        };
        for s in [
            "".to_string(),
            "0,0,0,0,0,0,true,开".to_string(),
            "0".repeat(257),
        ] {
            let data: Vec<u16> = s.encode_utf16().collect();
            assert_eq!(
                unsafe { pss_replay_fields_v1(data.as_ptr(), data.len(), &mut out) },
                0
            );
            assert_eq!(out.values, [12.0; 6]);
        }
        let data: Vec<u16> = "5,0.25,1.25,-5,0,0,false,Cc".encode_utf16().collect();
        assert_eq!(
            unsafe { pss_replay_fields_v1(data.as_ptr(), data.len(), &mut out) },
            1
        );
        assert_eq!(out.values, [5.0, 0.25, 1.25, -5.0, 0.0, 0.0]);
        assert_eq!((out.output, out.mode), (0, 2));
    }
}
