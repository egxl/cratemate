//! Native Syzygy endgame tablebase probing via `shakmaty-syzygy`.

use std::path::PathBuf;

use anyhow::Result;
use shakmaty::{Chess, Position};
use shakmaty_syzygy::{AmbiguousWdl, Tablebase};
use tracing::{info, warn};

use crate::protocol::Score;
use crate::strategy::move_to_uci;

#[derive(Debug, Clone)]
pub struct SyzygyHit {
    pub uci_move: String,
    pub score: Score,
}

pub struct SyzygyProber {
    tables: Tablebase<Chess>,
    max_pieces: usize,
}

impl SyzygyProber {
    pub fn load(paths: &[PathBuf]) -> Option<Self> {
        let valid: Vec<&PathBuf> = paths.iter().filter(|p| p.is_dir()).collect();
        if valid.is_empty() {
            return None;
        }

        let mut tables = Tablebase::new();
        let mut loaded = 0usize;
        for dir in valid {
            match tables.add_directory(dir) {
                Ok(count) => {
                    loaded += count;
                    info!(dir = %dir.display(), count, "loaded Syzygy tablebase files");
                }
                Err(err) => {
                    warn!(dir = %dir.display(), error = %err, "failed to load Syzygy directory");
                }
            }
        }

        if loaded == 0 {
            return None;
        }

        let max_pieces = tables.max_pieces();
        Some(Self { tables, max_pieces })
    }

    pub fn max_pieces(&self) -> usize {
        self.max_pieces
    }

    pub fn probe(&self, pos: &Chess) -> Result<Option<SyzygyHit>> {
        let piece_count = pos.board().occupied().count();
        if piece_count > self.max_pieces {
            return Ok(None);
        }

        let best = self.tables.best_move(pos)?;
        let Some((mv, dtz)) = best else {
            return Ok(None);
        };

        let wdl = self.tables.probe_wdl(pos)?;
        let dtz_abs = dtz.ignore_rounding().0.unsigned_abs() as i16;
        let score = match wdl {
            AmbiguousWdl::Win => Score::Mate(dtz_abs.max(1)),
            AmbiguousWdl::Loss => Score::Mate(-(dtz_abs.max(1))),
            AmbiguousWdl::Draw
            | AmbiguousWdl::BlessedLoss
            | AmbiguousWdl::CursedWin
            | AmbiguousWdl::MaybeWin
            | AmbiguousWdl::MaybeLoss => Score::Cp(0),
        };

        Ok(Some(SyzygyHit {
            uci_move: move_to_uci(mv),
            score,
        }))
    }
}
