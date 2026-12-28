//! Live Move Quality classifier based on logistic win-probability deltas
//! (informed by en-croissant / Lichess win% formula).

use shakmaty::{Chess, Color, Position, Role};

use crate::protocol::{QualityClass, Score};
use crate::strategy::parse_uci_move;

#[derive(Debug, Clone)]
pub struct MoveQualityResult {
    pub classification: QualityClass,
    pub win_prob_loss: f64,
    pub best_uci: Option<String>,
}

fn material_score(pos: &Chess, color: Color) -> i32 {
    let b = pos.board();
    let count = |r: Role| (b.by_role(r) & b.by_color(color)).count() as i32;
    count(Role::Pawn)
        + count(Role::Knight) * 3
        + count(Role::Bishop) * 3
        + count(Role::Rook) * 5
        + count(Role::Queen) * 9
}

fn is_material_sacrifice(pos_before: &Chess, played_uci: &str) -> bool {
    let Ok(mv) = parse_uci_move(pos_before, played_uci) else {
        return false;
    };
    let mover = pos_before.turn();
    let before = material_score(pos_before, mover) - material_score(pos_before, !mover);
    let mut after = pos_before.clone();
    after.play_unchecked(mv);
    let after_diff = material_score(&after, mover) - material_score(&after, !mover);
    // Immediate sacrifice or moving a high-value piece onto an attacked square (heuristic).
    if after_diff < before {
        return true;
    }
    let piece_val = match mv.role() {
        Role::Knight | Role::Bishop => 3,
        Role::Rook => 5,
        Role::Queen => 9,
        _ => 0,
    };
    if piece_val >= 3 && after.board().attacks_to(mv.to(), !mover, after.board().occupied()).any() {
        let cap_val = mv
            .capture()
            .map(|r| match r {
                Role::Pawn => 1,
                Role::Knight | Role::Bishop => 3,
                Role::Rook => 5,
                Role::Queen => 9,
                Role::King => 0,
            })
            .unwrap_or(0);
        return piece_val > cap_val + 1;
    }
    false
}

/// Classify a played move given the pre-move top 2 scores and post-move score
/// (all scores from the **mover's** perspective BEFORE converting!).
pub fn classify_move(
    pos_before: &Chess,
    played_uci: &str,
    best_uci: Option<&str>,
    pv1_score_mover: Score,
    pv2_score_mover: Option<Score>,
    played_score_mover: Score,
) -> MoveQualityResult {
    let loss = (pv1_score_mover.win_percent() - played_score_mover.win_percent()).max(0.0);
    let gap_cp = pv2_score_mover
        .map(|s2| pv1_score_mover.approx_cp().saturating_sub(s2.approx_cp()))
        .unwrap_or(0);

    let matches_best = best_uci.is_some_and(|b| b.eq_ignore_ascii_case(played_uci));
    let is_unique_best = gap_cp >= 150 && (matches_best || loss <= 1.5);

    let classification = if is_unique_best && loss <= 1.0 && is_material_sacrifice(pos_before, played_uci) {
        QualityClass::Brilliant
    } else if is_unique_best && loss <= 1.5 {
        QualityClass::Great
    } else if matches_best || loss <= 1.5 {
        QualityClass::Best
    } else if loss <= 4.0 {
        QualityClass::Excellent
    } else if loss <= 8.0 {
        QualityClass::Good
    } else if loss <= 15.0 {
        QualityClass::Inaccuracy
    } else if loss <= 25.0 {
        QualityClass::Mistake
    } else {
        QualityClass::Blunder
    };

    MoveQualityResult {
        classification,
        win_prob_loss: (loss * 10.0).round() / 10.0,
        best_uci: best_uci.map(String::from),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::strategy::parse_fen;

    #[test]
    fn classifies_blunder_and_best_and_great() {
        let pos = parse_fen("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1").unwrap();

        let best = classify_move(
            &pos,
            "e7e5",
            Some("e7e5"),
            Score::Cp(20),
            Some(Score::Cp(10)),
            Score::Cp(20),
        );
        assert_eq!(best.classification, QualityClass::Best);

        let great = classify_move(
            &pos,
            "e7e5",
            Some("e7e5"),
            Score::Cp(200),
            Some(Score::Cp(-20)),
            Score::Cp(200),
        );
        assert_eq!(great.classification, QualityClass::Great);

        let blunder = classify_move(
            &pos,
            "f7f6",
            Some("e7e5"),
            Score::Cp(20),
            Some(Score::Cp(0)),
            Score::Cp(-600),
        );
        assert_eq!(blunder.classification, QualityClass::Blunder);
        assert!(blunder.win_prob_loss > 25.0);
    }
}
