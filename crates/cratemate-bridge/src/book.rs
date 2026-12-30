//! Native Polyglot (`.bin`) opening book reader backed by `shakmaty`'s Polyglot Zobrist hash.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use anyhow::{Context, Result};
use rand::Rng;
use shakmaty::zobrist::Zobrist64;
use shakmaty::{Chess, EnPassantMode, File as SkFile, Position, Rank as SkRank, Role, Square};

use crate::protocol::BookCandidate;
use crate::strategy::parse_uci_move;

const ENTRY_SIZE: u64 = 16;

#[derive(Debug, Clone)]
pub struct BookEntry {
    pub uci: String,
    pub weight: u16,
}

#[derive(Debug, Clone)]
pub struct BookPick {
    pub uci: String,
    pub candidates: Vec<BookCandidate>,
}

pub struct PolyglotBook {
    path: std::path::PathBuf,
    entry_count: u64,
}

impl PolyglotBook {
    pub fn open(path: &Path) -> Result<Self> {
        let meta = std::fs::metadata(path)
            .with_context(|| format!("failed to stat Polyglot book at {}", path.display()))?;
        let entry_count = meta.len() / ENTRY_SIZE;
        Ok(Self {
            path: path.to_path_buf(),
            entry_count,
        })
    }

    pub fn entry_count(&self) -> u64 {
        self.entry_count
    }

    pub fn polyglot_hash(pos: &Chess) -> u64 {
        let z: Zobrist64 = pos.zobrist_hash(EnPassantMode::Legal);
        z.0
    }

    pub fn has_legal_entry(&self, pos: &Chess) -> bool {
        self.try_has_legal_entry(pos).unwrap_or(false)
    }

    pub(crate) fn try_has_legal_entry(&self, pos: &Chess) -> Result<bool> {
        Ok(!self.legal_entries(pos)?.is_empty())
    }

    fn legal_entries(&self, pos: &Chess) -> Result<Vec<BookEntry>> {
        if self.entry_count == 0 {
            return Ok(Vec::new());
        }

        let target_key = Self::polyglot_hash(pos);
        let mut file = File::open(&self.path)
            .with_context(|| format!("failed to open Polyglot book at {}", self.path.display()))?;

        // Binary search for the first entry with key >= target_key.
        let mut lo = 0u64;
        let mut hi = self.entry_count;
        let mut buf = [0u8; 16];

        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            file.seek(SeekFrom::Start(mid * ENTRY_SIZE))?;
            file.read_exact(&mut buf)?;
            let key = u64::from_be_bytes(buf[0..8].try_into().unwrap());
            if key < target_key {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }

        let mut raw_entries: Vec<BookEntry> = Vec::new();
        let mut idx = lo;
        while idx < self.entry_count {
            file.seek(SeekFrom::Start(idx * ENTRY_SIZE))?;
            file.read_exact(&mut buf)?;
            let key = u64::from_be_bytes(buf[0..8].try_into().unwrap());
            if key != target_key {
                break;
            }
            let raw_move = u16::from_be_bytes(buf[8..10].try_into().unwrap());
            let weight = u16::from_be_bytes(buf[10..12].try_into().unwrap());
            if weight > 0 {
                if let Some(uci) = decode_polyglot_move(pos, raw_move) {
                    if parse_uci_move(pos, &uci).is_ok() {
                        raw_entries.push(BookEntry { uci, weight });
                    }
                }
            }
            idx += 1;
        }

        Ok(raw_entries)
    }

    pub fn probe(&self, pos: &Chess) -> Result<Option<BookPick>> {
        let mut raw_entries = self.legal_entries(pos)?;
        if raw_entries.is_empty() {
            return Ok(None);
        }

        raw_entries.sort_by(|a, b| b.weight.cmp(&a.weight));
        let total_weight: u64 = raw_entries.iter().map(|e| e.weight as u64).sum();
        if total_weight == 0 {
            return Ok(None);
        }

        let candidates: Vec<BookCandidate> = raw_entries
            .iter()
            .take(5)
            .map(|e| BookCandidate {
                uci: e.uci.clone(),
                weight: e.weight,
                probability: e.weight as f64 / total_weight as f64,
            })
            .collect();

        let mut r = rand::rng().random_range(0..total_weight);
        let mut chosen = &raw_entries[0].uci;
        for entry in &raw_entries {
            if r < entry.weight as u64 {
                chosen = &entry.uci;
                break;
            }
            r -= entry.weight as u64;
        }

        Ok(Some(BookPick {
            uci: chosen.clone(),
            candidates,
        }))
    }
}

/// Decode a 16-bit Polyglot move into standard UCI (including castling normalization).
pub fn decode_polyglot_move(pos: &Chess, raw: u16) -> Option<String> {
    let to_file = (raw & 0x7) as u32;
    let to_rank = ((raw >> 3) & 0x7) as u32;
    let from_file = ((raw >> 6) & 0x7) as u32;
    let from_rank = ((raw >> 9) & 0x7) as u32;
    let promo = ((raw >> 12) & 0x7) as u8;

    let from = Square::from_coords(SkFile::new(from_file), SkRank::new(from_rank));
    let mut to = Square::from_coords(SkFile::new(to_file), SkRank::new(to_rank));

    // Polyglot encodes castling as king-captures-rook. Convert to standard UCI.
    if pos.board().role_at(from) == Some(Role::King) {
        match (from, to) {
            (Square::E1, Square::H1) => to = Square::G1,
            (Square::E1, Square::A1) => to = Square::C1,
            (Square::E8, Square::H8) => to = Square::G8,
            (Square::E8, Square::A8) => to = Square::C8,
            _ => {}
        }
    }

    let promo_ch = match promo {
        1 => "n",
        2 => "b",
        3 => "r",
        4 => "q",
        _ => "",
    };

    Some(format!("{from}{to}{promo_ch}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::NamedTempFile;

    #[test]
    fn startpos_polyglot_hash_matches_spec() {
        let pos = Chess::default();
        assert_eq!(PolyglotBook::polyglot_hash(&pos), 0x463b_9618_1691_fc9c);
    }

    #[test]
    fn probes_binary_polyglot_fixture() {
        // Encode e2e4: from=e2 (file 4, rank 1), to=e4 (file 4, rank 3)
        let raw_e2e4: u16 = (4) | (3 << 3) | (4 << 6) | (1 << 9);
        let key = PolyglotBook::polyglot_hash(&Chess::default());

        let mut tmp = NamedTempFile::new().unwrap();
        let mut entry = [0u8; 16];
        entry[0..8].copy_from_slice(&key.to_be_bytes());
        entry[8..10].copy_from_slice(&raw_e2e4.to_be_bytes());
        entry[10..12].copy_from_slice(&10u16.to_be_bytes());
        tmp.write_all(&entry).unwrap();
        tmp.flush().unwrap();

        let book = PolyglotBook::open(tmp.path()).unwrap();
        assert!(book.has_legal_entry(&Chess::default()));
        let pick = book.probe(&Chess::default()).unwrap().unwrap();
        assert_eq!(pick.uci, "e2e4");
        assert_eq!(pick.candidates.len(), 1);
        assert!((pick.candidates[0].probability - 1.0).abs() < 1e-9);
    }

    #[test]
    fn membership_rejects_illegal_entries_even_with_positive_weights() {
        let mut tmp = NamedTempFile::new().unwrap();
        let pos = Chess::default();
        let illegal_e2e5: u16 = 4 | (4 << 3) | (4 << 6) | (1 << 9);
        tmp.write_all(&PolyglotBook::polyglot_hash(&pos).to_be_bytes())
            .unwrap();
        tmp.write_all(&illegal_e2e5.to_be_bytes()).unwrap();
        tmp.write_all(&[0, 10, 0, 0, 0, 0]).unwrap();
        tmp.flush().unwrap();
        let book = PolyglotBook::open(tmp.path()).unwrap();
        assert!(!book.has_legal_entry(&pos));
        assert!(book.probe(&pos).unwrap().is_none());
    }
}
