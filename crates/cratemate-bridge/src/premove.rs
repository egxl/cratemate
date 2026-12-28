//! Automatic Premove evaluator.
//!
//! Safety guarantee for `PremoveMode::Safe`:
//! Approves `my_reply` after `opp_expected` ONLY when:
//! 1. Opponent has exactly 1 legal move (forced), OR
//! 2. `my_reply` is legal after `opp_expected` AND for EVERY other legal opponent move
//!    it is either strictly illegal OR delivers immediate checkmate (`#1`).

use shakmaty::{Chess, Color, Position};

use crate::protocol::{ClockState, PremoveMode, Score};
use crate::strategy::parse_uci_move;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PremoveDecision {
    pub opp_expected: String,
    pub reply_move: String,
    pub approved: bool,
    pub reason: String,
}

fn evaluate_safe_premove(
    pos: &Chess,
    opp_move: shakmaty::Move,
    my_reply_uci: &str,
) -> Option<&'static str> {
    let opp_legal = pos.legal_moves();
    if opp_legal.len() <= 1 {
        return Some("forced_single_reply");
    }

    let mut used_mate_branch = false;
    for alt in opp_legal {
        if alt == opp_move {
            continue;
        }
        let mut after_alt = pos.clone();
        after_alt.play_unchecked(alt);
        if let Ok(reply_alt) = parse_uci_move(&after_alt, my_reply_uci) {
            let mut after_alt_reply = after_alt;
            after_alt_reply.play_unchecked(reply_alt);
            if !after_alt_reply.is_checkmate() {
                return None;
            }
            used_mate_branch = true;
        }
    }

    Some(if used_mate_branch {
        "safe_unique_or_mate"
    } else {
        "safe_unique_legality"
    })
}

pub fn evaluate_premove(
    pos: &Chess,
    opp_expected_uci: &str,
    my_reply_uci: &str,
    pv1_score: Option<Score>,
    pv2_score: Option<Score>,
    clocks: Option<&ClockState>,
    mode: &PremoveMode,
) -> PremoveDecision {
    let deny = |reason: &str| PremoveDecision {
        opp_expected: opp_expected_uci.to_string(),
        reply_move: my_reply_uci.to_string(),
        approved: false,
        reason: reason.to_string(),
    };

    let approve = |reason: &str| PremoveDecision {
        opp_expected: opp_expected_uci.to_string(),
        reply_move: my_reply_uci.to_string(),
        approved: true,
        reason: reason.to_string(),
    };

    if matches!(mode, PremoveMode::Off) {
        return deny("premove_disabled");
    }

    let Ok(opp_move) = parse_uci_move(pos, opp_expected_uci) else {
        return deny("invalid_opponent_move");
    };

    let mut after_opp = pos.clone();
    after_opp.play_unchecked(opp_move);

    if parse_uci_move(&after_opp, my_reply_uci).is_err() {
        return deny("reply_illegal_after_expected");
    }

    let effective_aggressive_gap: Option<i32> = match mode {
        PremoveMode::Off => return deny("premove_disabled"),
        PremoveMode::Safe => None,
        PremoveMode::Aggressive { min_gap_cp } => Some(*min_gap_cp),
        PremoveMode::LowTime {
            threshold_ms,
            min_gap_cp,
        } => {
            // It is currently the opponent's turn, so "my" color is opposite of pos.turn().
            let my_clock = clocks.map(|c| match pos.turn() {
                Color::White => c.btime_ms,
                Color::Black => c.wtime_ms,
            });
            if my_clock.is_some_and(|ms| ms < *threshold_ms) {
                Some(*min_gap_cp)
            } else {
                None
            }
        }
    };

    if let Some(min_gap_cp) = effective_aggressive_gap {
        if min_gap_cp <= 0 {
            return approve("aggressive_always");
        }
        let gap = match (pv1_score, pv2_score) {
            (Some(s1), Some(s2)) => s1.approx_cp().saturating_sub(s2.approx_cp()),
            (Some(_), None) => i32::MAX, // Only 1 legal move
            _ => 0,
        };
        if gap >= min_gap_cp {
            return approve("aggressive_gap_met");
        }
        if let Some(safe_reason) = evaluate_safe_premove(pos, opp_move, my_reply_uci) {
            return approve(safe_reason);
        }
        return deny("aggressive_gap_too_small");
    }

    // Strict Unique-Legality or Checkmate Safe Mode
    if let Some(safe_reason) = evaluate_safe_premove(pos, opp_move, my_reply_uci) {
        approve(safe_reason)
    } else {
        deny("ambiguous_premove_branch")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::strategy::parse_fen;

    #[test]
    fn rejects_ambiguous_recapture_in_safe_mode() {
        // White to move (opponent). Both Qxh5 and Rxh5 exist? Even simpler:
        // Black king e8, White pawn e4, Black pawn d5. Black can play dxe4 OR other moves;
        // White wants to premove fxe4 (illegal now since no piece on e4? No, pawn on f3 -> e4).
        // Better: White king e1, White rook d1, White knight d4, Black queen d8, Black rook a8, Black king e8.
        // If White moves d4 -> f5, Black can take Rxd4? No, test exact:
        // White (opp) has Q on d1, R on c1, pawn d4; Black (me) has N on f6, P on d5?
        // Construct clean position:
        // White (opp) to move: Kc1, Qd4. Black (me) to move after: Kf7, e6, Nd5? No, simple capture!
        // White (opp) to move: Ke1, Ra1, Qh5; Black (me): Ke8, Ng6. If White plays Qh5xg6, ...
        // Actually: White (opp) plays e4xd5, Black (me) premoves c6xd5.
        // In initial position before White moves: d5 has a White-capturable Black pawn? Yes, Black pawn d5.
        // Can ANY other White move land on d5? Yes, White Knight c3 -> d5!
        let pos = parse_fen("4k3/8/2p5/3p4/4P3/2N5/8/4K3 w - - 0 1").unwrap();
        let verdict = evaluate_premove(&pos, "e4d5", "c6d5", None, None, None, &PremoveMode::Safe);
        assert!(!verdict.approved);
        assert_eq!(verdict.reason, "ambiguous_premove_branch");
    }

    #[test]
    fn approves_unique_legal_premove_in_safe_mode() {
        // White (opp) to move: only exd5 can put a White piece on d5!
        // Black (me) has pawn on c6 ready to recapture c6d5 (illegal right now because own pawn is on d5).
        let pos = parse_fen("4k3/8/2p5/3p4/4P3/8/8/4K3 w - - 0 1").unwrap();
        let verdict = evaluate_premove(&pos, "e4d5", "c6d5", None, None, None, &PremoveMode::Safe);
        assert!(verdict.approved);
        assert_eq!(verdict.reason, "safe_unique_legality");
    }

    #[test]
    fn low_time_switches_to_aggressive_below_threshold() {
        // Ambiguous position; safe mode denies, low_time approves when player (Black) clock < 15s.
        let pos = parse_fen("4k3/8/2p5/3p4/4P3/2N5/8/4K3 w - - 0 1").unwrap();
        let low = ClockState {
            wtime_ms: 60_000,
            btime_ms: 8_000,
            winc_ms: 0,
            binc_ms: 0,
        };
        let high = ClockState {
            wtime_ms: 60_000,
            btime_ms: 30_000,
            winc_ms: 0,
            binc_ms: 0,
        };
        let mode = PremoveMode::LowTime {
            threshold_ms: 15_000,
            min_gap_cp: 100,
        };
        let v_low = evaluate_premove(
            &pos,
            "e4d5",
            "c6d5",
            Some(Score::Cp(200)),
            Some(Score::Cp(50)),
            Some(&low),
            &mode,
        );
        let v_high = evaluate_premove(
            &pos,
            "e4d5",
            "c6d5",
            Some(Score::Cp(200)),
            Some(Score::Cp(50)),
            Some(&high),
            &mode,
        );
        assert!(v_low.approved);
        assert!(!v_high.approved);
    }

    #[test]
    fn safe_approves_checkmate_premove_across_all_legal_alternatives() {
        // Black (opp) to move has 2 legal moves: a7a6 and a7a5 (Kh8 has no squares).
        // White's reply b1b8 (Rb8#) is legal and delivers checkmate after BOTH moves.
        let pos = parse_fen("7k/p4K2/6P1/8/8/8/8/1R6 b - - 0 1").unwrap();
        assert_eq!(pos.legal_moves().len(), 2);
        let verdict = evaluate_premove(&pos, "a7a6", "b1b8", None, None, None, &PremoveMode::Safe);
        assert!(verdict.approved);
        assert_eq!(verdict.reason, "safe_unique_or_mate");
    }

    #[test]
    fn safe_denies_when_alternative_leaves_reply_legal_and_non_mating() {
        // Black (opp) to move: after a7a6, b1b8 is Rb8#,
        // but after h7h6, b1b8 is legal (Rb8+) and NOT checkmate (Kh7 escapes).
        let pos = parse_fen("6k1/p4ppp/8/8/8/8/8/1R2K3 b - - 0 1").unwrap();
        let verdict = evaluate_premove(&pos, "a7a6", "b1b8", None, None, None, &PremoveMode::Safe);
        assert!(!verdict.approved);
        assert_eq!(verdict.reason, "ambiguous_premove_branch");
    }

    #[test]
    fn aggressive_approves_mate_distance_gap_with_default_threshold() {
        let pos = parse_fen("4k3/8/2p5/3p4/4P3/2N5/8/4K3 w - - 0 1").unwrap();
        let verdict = evaluate_premove(
            &pos,
            "e4d5",
            "c6d5",
            Some(Score::Mate(-3)),
            Some(Score::Mate(-2)),
            None,
            &PremoveMode::Aggressive { min_gap_cp: 120 },
        );
        assert!(verdict.approved);
        assert_eq!(verdict.reason, "aggressive_gap_met");
    }

    #[test]
    fn aggressive_approves_equal_length_mate_when_safe_checkmate_holds() {
        let pos = parse_fen("7k/p4K2/6P1/8/8/8/8/1R6 b - - 0 1").unwrap();
        let verdict = evaluate_premove(
            &pos,
            "a7a6",
            "b1b8",
            Some(Score::Mate(-2)),
            Some(Score::Mate(-2)),
            None,
            &PremoveMode::Aggressive { min_gap_cp: 120 },
        );
        assert!(verdict.approved);
        assert_eq!(verdict.reason, "safe_unique_or_mate");
    }
}
