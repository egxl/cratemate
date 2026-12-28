//! WorstFish move selection strategy.
//! Ported from VisibleReality/lichess-worstfish (`MultiPV = legal_moves`,
//! `min(100ms * N, 10% clock)` time budget, lowest-score selection).

use anyhow::Result;

use crate::strategy::{select_best_depth_lines, to_pv_summaries, StrategySelection};
use crate::uci::codec::ParsedInfo;

/// Compute the WorstFish time budget matching `lichess-worstfish`:
/// `min(per_move_ms * legal_moves, remaining_clock_ms / 10)`, clamped to `[min_ms, max_ms]`.
pub fn compute_time_budget_ms(
    legal_moves: usize,
    remaining_clock_ms: Option<u64>,
    per_move_ms: u64,
    min_ms: u64,
    max_ms: u64,
) -> u64 {
    let base = (legal_moves as u64).saturating_mul(per_move_ms.max(10));
    let raw = match remaining_clock_ms {
        Some(clock) if clock > 0 => base.min((clock / 10).max(50)),
        _ => 1500.min(base.max(min_ms)),
    };
    let floor = min_ms.min(max_ms.max(50));
    let ceil = max_ms.max(floor);
    if let Some(clock) = remaining_clock_ms {
        // Never spend more than 15% of remaining clock even if min_ms is higher.
        raw.min((clock * 15 / 100).max(50)).clamp(50, ceil)
    } else {
        raw.clamp(floor, ceil)
    }
}

/// Select the worst legal move from MultiPV search info lines.
///
/// Ranking (worst first): `Mate(-1) < Mate(-2) < ... < Cp(-500) < Cp(0) < Cp(+500) < ... < Mate(+2) < Mate(+1)`.
pub fn select_worst_move(
    infos: &[ParsedInfo],
    legal_count: usize,
    fallback_best_move: &str,
) -> Result<StrategySelection> {
    let (_, lines) = select_best_depth_lines(infos, legal_count);

    let worst = lines.iter().min_by(|a, b| match (a.score, b.score) {
        (Some(sa), Some(sb)) => sa.cmp_best(sb),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });

    if let Some(line) = worst {
        let mv = line
            .pv
            .first()
            .map(String::as_str)
            .unwrap_or(fallback_best_move);
        return Ok(StrategySelection {
            uci_move: mv.to_string(),
            score: line.score,
            top_pvs: to_pv_summaries(&lines),
        });
    }

    Ok(StrategySelection {
        uci_move: fallback_best_move.to_string(),
        score: None,
        top_pvs: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Score;

    fn mk_info(depth: u16, multipv: u16, score: Score, mv: &str) -> ParsedInfo {
        ParsedInfo {
            depth: Some(depth),
            seldepth: None,
            multipv,
            score: Some(score),
            is_bound: false,
            nodes: None,
            nps: None,
            time_ms: None,
            pv: vec![mv.into()],
        }
    }

    #[test]
    fn budget_respects_legal_count_and_clock_fraction() {
        // 30 legal moves * 100ms = 3000ms, clock = 20000 -> 10% = 2000ms wins
        assert_eq!(compute_time_budget_ms(30, Some(20_000), 100, 250, 4000), 2000);
        // 10 legal moves * 100ms = 1000ms, clock = 60000 -> 1000ms wins
        assert_eq!(compute_time_budget_ms(10, Some(60_000), 100, 250, 4000), 1000);
        // Very low clock overrides min_ms safely
        assert_eq!(compute_time_budget_ms(20, Some(1_000), 100, 500, 4000), 100);
        // Untimed fallback capped cleanly
        assert_eq!(compute_time_budget_ms(40, None, 100, 250, 4000), 1500);
    }

    #[test]
    fn picks_fastest_mate_against_us_as_worst() {
        let infos = vec![
            mk_info(6, 1, Score::Cp(50), "e2e4"),
            mk_info(6, 2, Score::Mate(-3), "f2f3"),
            mk_info(6, 3, Score::Mate(-1), "g2g4"),
        ];
        let picked = select_worst_move(&infos, 3, "e2e4").unwrap();
        assert_eq!(picked.uci_move, "g2g4");
        assert_eq!(picked.score, Some(Score::Mate(-1)));
    }

    #[test]
    fn prefers_highest_complete_depth_over_partial_deeper_depth() {
        let infos = vec![
            mk_info(5, 1, Score::Cp(100), "e2e4"),
            mk_info(5, 2, Score::Cp(-200), "f2f3"),
            // Depth 6 is incomplete (only 1 of 2 moves scored)
            mk_info(6, 1, Score::Cp(120), "e2e4"),
        ];
        let picked = select_worst_move(&infos, 2, "e2e4").unwrap();
        assert_eq!(picked.uci_move, "f2f3");
    }

    #[test]
    fn among_forced_wins_picks_slowest_mate() {
        let infos = vec![
            mk_info(6, 1, Score::Mate(1), "d1h5"),
            mk_info(6, 2, Score::Mate(5), "b1c3"),
        ];
        let picked = select_worst_move(&infos, 2, "d1h5").unwrap();
        assert_eq!(picked.uci_move, "b1c3");
    }
}
