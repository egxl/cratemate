//! Equalizer strategy: selects the candidate move whose evaluation is closest to 0.00.

use anyhow::Result;

use crate::protocol::Score;
use crate::strategy::{select_best_depth_lines, to_pv_summaries, StrategySelection};
use crate::uci::codec::ParsedInfo;

pub fn select_equalizer_move(
    infos: &[ParsedInfo],
    expected_multipv: usize,
    fallback_best_move: &str,
) -> Result<StrategySelection> {
    let (_, lines) = select_best_depth_lines(infos, expected_multipv);

    let best = lines.iter().min_by_key(|line| match line.score {
        Some(Score::Cp(cp)) => (0u8, cp.abs() as u32),
        Some(Score::Mate(m)) => (1u8, 100_000u32.saturating_sub(m.unsigned_abs() as u32)),
        None => (2u8, u32::MAX),
    });

    if let Some(line) = best {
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

    #[test]
    fn picks_move_closest_to_zero_cp() {
        let mk = |multipv, score, mv: &str| ParsedInfo {
            depth: Some(10),
            seldepth: None,
            multipv,
            score: Some(score),
            is_bound: false,
            nodes: None,
            nps: None,
            time_ms: None,
            pv: vec![mv.into()],
        };
        let infos = vec![
            mk(1, Score::Cp(450), "e4e5"),
            mk(2, Score::Cp(-18), "a2a3"),
            mk(3, Score::Cp(120), "d2d4"),
        ];
        let picked = select_equalizer_move(&infos, 3, "e4e5").unwrap();
        assert_eq!(picked.uci_move, "a2a3");
    }
}
