//! Humanized Top-N strategy: filters candidates within `threshold_cp` of best
//! and samples with temperature-weighted softmax.

use anyhow::Result;
use rand::Rng;

use crate::strategy::{select_best_depth_lines, to_pv_summaries, StrategySelection};
use crate::uci::codec::ParsedInfo;

pub fn select_humanized_move(
    infos: &[ParsedInfo],
    expected_multipv: usize,
    threshold_cp: i32,
    temperature: f64,
    fallback_best_move: &str,
) -> Result<StrategySelection> {
    let (_, mut lines) = select_best_depth_lines(infos, expected_multipv);
    lines.sort_by(|a, b| match (b.score, a.score) {
        (Some(sb), Some(sa)) => sb.cmp_best(sa),
        _ => std::cmp::Ordering::Equal,
    });

    if lines.is_empty() {
        return Ok(StrategySelection {
            uci_move: fallback_best_move.to_string(),
            score: None,
            top_pvs: Vec::new(),
        });
    }

    let best_cp = lines[0].score.map(|s| s.approx_cp()).unwrap_or(0);
    let threshold = threshold_cp.max(0);
    let candidates: Vec<&ParsedInfo> = lines
        .iter()
        .filter(|l| {
            let cp = l.score.map(|s| s.approx_cp()).unwrap_or(i32::MIN / 2);
            best_cp.saturating_sub(cp) <= threshold
        })
        .collect();

    if candidates.is_empty() || candidates.len() == 1 || temperature <= 0.01 {
        let pick = candidates.first().copied().unwrap_or(&lines[0]);
        return Ok(StrategySelection {
            uci_move: pick
                .pv
                .first()
                .map(String::as_str)
                .unwrap_or(fallback_best_move)
                .to_string(),
            score: pick.score,
            top_pvs: to_pv_summaries(&lines),
        });
    }

    let temp = (temperature.max(0.05) * 100.0).max(5.0);
    let weights: Vec<f64> = candidates
        .iter()
        .map(|l| {
            let delta = (l.score.map(|s| s.approx_cp()).unwrap_or(best_cp) - best_cp) as f64;
            (delta / temp).exp()
        })
        .collect();

    let total: f64 = weights.iter().sum();
    let mut r = rand::rng().random::<f64>() * total;
    let mut chosen = candidates[0];
    for (cand, w) in candidates.iter().zip(weights.iter()) {
        if r <= *w {
            chosen = cand;
            break;
        }
        r -= *w;
    }

    Ok(StrategySelection {
        uci_move: chosen
            .pv
            .first()
            .map(String::as_str)
            .unwrap_or(fallback_best_move)
            .to_string(),
        score: chosen.score,
        top_pvs: to_pv_summaries(&lines),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Score;

    #[test]
    fn filters_out_moves_outside_threshold() {
        let mk = |multipv, cp, mv: &str| ParsedInfo {
            depth: Some(12),
            seldepth: None,
            multipv,
            score: Some(Score::Cp(cp)),
            is_bound: false,
            nodes: None,
            nps: None,
            time_ms: None,
            pv: vec![mv.into()],
        };
        let infos = vec![
            mk(1, 100, "e2e4"),
            mk(2, -300, "a2a3"), // 400cp worse, must never be picked
        ];
        for _ in 0..25 {
            let picked = select_humanized_move(&infos, 2, 80, 1.5, "e2e4").unwrap();
            assert_eq!(picked.uci_move, "e2e4");
        }
    }
}
