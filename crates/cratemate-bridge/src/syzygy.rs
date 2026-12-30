//! Native Syzygy endgame tablebase probing via `shakmaty-syzygy`.

use std::path::PathBuf;

use anyhow::Result;
use shakmaty::{Chess, Position};
use shakmaty_syzygy::{AmbiguousWdl, MaybeRounded, Tablebase};
use tracing::{info, warn};

use crate::protocol::{EndgameTbInfo, EndgameWdl, Score};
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

    /// Probe the position itself, with the halfmove clock and side to move intact.
    pub fn probe_wdl(&self, pos: &Chess) -> Option<EndgameTbInfo> {
        if pos.board().occupied().count() > self.max_pieces {
            return None;
        }
        if let Ok(dtz) = self.tables.probe_dtz(pos) {
            let wdl = AmbiguousWdl::from_dtz_and_halfmoves(dtz, pos.halfmoves());
            return Some(wdl_info(wdl, Some(dtz)));
        }
        // Without DTZ, a WDL-only table gives a reliable answer after a reset.
        // Draws remain draws at any halfmove count.
        let wdl = self.tables.probe_wdl_after_zeroing(pos).ok()?;
        if pos.halfmoves() == 0 || wdl == shakmaty_syzygy::Wdl::Draw {
            Some(wdl_info(wdl.into(), None))
        } else {
            None
        }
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

fn wdl_info(wdl: AmbiguousWdl, dtz: Option<MaybeRounded<shakmaty_syzygy::Dtz>>) -> EndgameTbInfo {
    let wdl = match wdl {
        AmbiguousWdl::Win => EndgameWdl::Win,
        AmbiguousWdl::Draw => EndgameWdl::Draw,
        AmbiguousWdl::Loss => EndgameWdl::Loss,
        AmbiguousWdl::CursedWin => EndgameWdl::CursedWin,
        AmbiguousWdl::BlessedLoss => EndgameWdl::BlessedLoss,
        AmbiguousWdl::MaybeWin => EndgameWdl::MaybeWin,
        AmbiguousWdl::MaybeLoss => EndgameWdl::MaybeLoss,
    };
    EndgameTbInfo {
        wdl,
        pov: "stm".into(),
        dtz: dtz.map(|value| value.ignore_rounding().0),
        rounded: dtz.map(|value| matches!(value, MaybeRounded::Rounded(_))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use shakmaty_syzygy::Dtz;

    #[test]
    fn retains_every_wdl_class_and_signed_dtz_rounding() {
        for (wdl, expected) in [
            (AmbiguousWdl::Win, EndgameWdl::Win),
            (AmbiguousWdl::Draw, EndgameWdl::Draw),
            (AmbiguousWdl::Loss, EndgameWdl::Loss),
            (AmbiguousWdl::CursedWin, EndgameWdl::CursedWin),
            (AmbiguousWdl::BlessedLoss, EndgameWdl::BlessedLoss),
            (AmbiguousWdl::MaybeWin, EndgameWdl::MaybeWin),
            (AmbiguousWdl::MaybeLoss, EndgameWdl::MaybeLoss),
        ] {
            let info = wdl_info(wdl, Some(MaybeRounded::Rounded(Dtz(-101))));
            assert_eq!(info.wdl, expected);
            assert_eq!(info.pov, "stm");
            assert_eq!(info.dtz, Some(-101));
            assert_eq!(info.rounded, Some(true));
        }
    }

    #[test]
    fn wdl_probe_works_without_asking_for_a_move() {
        let prober = SyzygyProber {
            tables: Tablebase::new(),
            max_pieces: 2,
        };
        let pos = crate::strategy::parse_fen("7k/8/8/8/8/8/8/K7 w - - 12 10").unwrap();
        let info = prober.probe_wdl(&pos).unwrap();
        assert_eq!(info.wdl, EndgameWdl::Draw);
        assert_eq!(info.dtz, Some(0));
        assert_eq!(info.rounded, Some(false));
        assert!(prober.probe_wdl(&Chess::default()).is_none());
    }
}
