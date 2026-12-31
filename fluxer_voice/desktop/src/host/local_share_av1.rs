// SPDX-License-Identifier: AGPL-3.0-or-later

//! Makes the encoder's AV1 units ready for a local share.

const FORBIDDEN_BIT: u8 = 0x80;
const EXTENSION_BIT: u8 = 0x04;
const HAS_SIZE_BIT: u8 = 0x02;
const TYPE_MASK: u8 = 0x78;
const TYPE_SHIFT: u8 = 3;
const TYPE_SEQUENCE_HEADER: u8 = 1;
const TYPE_TEMPORAL_DELIMITER: u8 = 2;
const TYPE_PADDING: u8 = 15;
const SIZE_BYTES_MAX: usize = 8;

/// Remembers the last sequence header, because not every encoder repeats it on a later key frame.
#[derive(Debug, Default)]
pub struct Av1Units {
    sequence_header: Option<Vec<u8>>,
}

impl Av1Units {
    /// Removes padding and the temporal delimiter, which keeps viewers from decrypting an encrypted share, and makes
    /// sure a key frame has a sequence header. `None` means viewers could not use the unit.
    pub fn clean(&mut self, unit: &[u8], keyframe: bool) -> Option<Vec<u8>> {
        let mut cleaned = Vec::with_capacity(unit.len());
        let mut sequence_header = None;
        let mut rest = unit;
        while !rest.is_empty() {
            let (obu_type, len) = first_obu(rest)?;
            let (obu, after) = rest.split_at_checked(len)?;
            rest = after;
            match obu_type {
                TYPE_TEMPORAL_DELIMITER | TYPE_PADDING => continue,
                TYPE_SEQUENCE_HEADER => sequence_header = Some(obu),
                _ => {}
            }
            cleaned.extend_from_slice(obu);
        }
        if cleaned.is_empty() {
            return None;
        }
        if let Some(sequence_header) = sequence_header {
            self.sequence_header = Some(sequence_header.to_vec());
        } else if keyframe {
            cleaned.splice(0..0, self.sequence_header.as_ref()?.iter().copied());
        }
        Some(cleaned)
    }
}

/// The type and whole length of the OBU at the start of `bytes`. The length can reach past the end of `bytes`.
fn first_obu(bytes: &[u8]) -> Option<(u8, usize)> {
    let header = *bytes.first()?;
    if header & FORBIDDEN_BIT != 0 || header & HAS_SIZE_BIT == 0 {
        return None;
    }
    let header_len = if header & EXTENSION_BIT == 0 { 1 } else { 2 };
    let (payload_len, size_len) = read_size(bytes.get(header_len..)?)?;
    let len = payload_len.checked_add(header_len + size_len)?;
    Some(((header & TYPE_MASK) >> TYPE_SHIFT, len))
}

fn read_size(bytes: &[u8]) -> Option<(usize, usize)> {
    let mut size = 0u64;
    for (index, byte) in bytes.iter().take(SIZE_BYTES_MAX).enumerate() {
        size |= u64::from(byte & 0x7F) << (index * 7);
        if byte & 0x80 == 0 {
            return Some((usize::try_from(size).ok()?, index + 1));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const DELIMITER: &[u8] = &[0x12, 0x00];
    const SEQUENCE: &[u8] = &[0x0A, 0x02, 0x11, 0x22];
    const OTHER_SEQUENCE: &[u8] = &[0x0A, 0x02, 0x33, 0x44];
    const FRAME: &[u8] = &[0x32, 0x03, 0xAA, 0xBB, 0xCC];
    const PADDING: &[u8] = &[0x7A, 0x02, 0x00, 0x80];

    fn unit(obus: &[&[u8]]) -> Vec<u8> {
        obus.concat()
    }

    #[test]
    fn removes_the_temporal_delimiter() {
        let cleaned = Av1Units::default().clean(&unit(&[DELIMITER, FRAME]), false);
        assert_eq!(cleaned.as_deref(), Some(FRAME));
    }

    #[test]
    fn removes_padding() {
        let cleaned = Av1Units::default().clean(&unit(&[FRAME, PADDING]), false);
        assert_eq!(cleaned.as_deref(), Some(FRAME));
    }

    #[test]
    fn keeps_everything_else_byte_for_byte() {
        let whole = unit(&[SEQUENCE, FRAME]);
        assert_eq!(Av1Units::default().clean(&whole, true), Some(whole));
    }

    #[test]
    fn keeps_obus_with_an_extension_and_a_long_size() {
        let mut long = vec![0x36, 0x28, 0xC8, 0x01];
        long.resize(4 + 200, 0x12);
        let cleaned = Av1Units::default().clean(&unit(&[DELIMITER, &long, FRAME]), false);
        assert_eq!(cleaned, Some(unit(&[&long, FRAME])));
    }

    #[test]
    fn adds_the_last_sequence_header_to_a_key_frame_without_one() {
        let mut units = Av1Units::default();
        for sequence in [SEQUENCE, OTHER_SEQUENCE] {
            assert!(
                units
                    .clean(&unit(&[DELIMITER, sequence, FRAME]), true)
                    .is_some()
            );
        }
        assert_eq!(
            units.clean(&unit(&[DELIMITER, FRAME]), true),
            Some(unit(&[OTHER_SEQUENCE, FRAME]))
        );
        assert_eq!(
            units.clean(&unit(&[DELIMITER, FRAME]), false).as_deref(),
            Some(FRAME)
        );
    }

    #[test]
    fn refuses_a_key_frame_with_no_sequence_header_known() {
        assert_eq!(Av1Units::default().clean(FRAME, true), None);
    }

    #[test]
    fn refuses_a_unit_it_cannot_parse() {
        let mut units = Av1Units::default();
        let broken: [&[u8]; 6] = [
            &[0x32],
            &[0x32, 0x80],
            &[0x32, 0x03, 0xAA],
            &[0x36],
            // Without a size field nothing says where the OBU ends.
            &[0x30, 0xAA],
            &[0xB2, 0x01, 0xAA],
        ];
        for broken in broken {
            assert_eq!(units.clean(broken, false), None, "{broken:02x?}");
        }
        assert_eq!(units.clean(&unit(&[SEQUENCE, &[0x32, 0x80]]), true), None);
        assert_eq!(units.clean(FRAME, true), None);
    }

    #[test]
    fn refuses_a_unit_with_nothing_to_show() {
        assert_eq!(Av1Units::default().clean(DELIMITER, false), None);
    }
}
