//! Checkmate, Check, Capture, Push (CCCP) strategy inspired by Tom7 (SIGBOVIK 2019).
//! Clean Rust port fixing original Chesshook's `b.piece` typo in MVV-LVA capture sorting.

use shakmaty::{Chess, Color, Move, Position, Role};

use crate::strategy::move_to_uci;

fn piece_value(role: Role, score_activity: bool) -> i32 {
    match role {
        Role::Pawn => 1,
        Role::Knight => 3,
        Role::Bishop => 3,
        Role::Rook => 5,
        Role::Queen => 9,
        Role::King => {
            if score_activity {
                -3
            } else {
                99
            }
        }
    }
}

fn column_score(file_idx: usize) -> i32 {
    match file_idx {
        0 | 7 => -1,
        1 | 6 => 0,
        2 | 5 => 1,
        3 | 4 => 3,
        _ => 0,
    }
}

pub fn pick_cccp_move(pos: &Chess) -> Option<String> {
    let legal = pos.legal_moves();
    if legal.is_empty() {
        return None;
    }

    // 1. Immediate checkmate
    for mv in &legal {
        let mut next = pos.clone();
        next.play_unchecked(*mv);
        if next.is_checkmate() {
            return Some(move_to_uci(*mv));
        }
    }

    let mut checks: Vec<Move> = Vec::new();
    let mut captures: Vec<Move> = Vec::new();

    for mv in &legal {
        let mut next = pos.clone();
        next.play_unchecked(*mv);
        if next.is_check() {
            checks.push(*mv);
        }
        if mv.is_capture() {
            captures.push(*mv);
        }
    }

    let good_capture_exists = captures.iter().any(|mv| {
        let captured = mv.capture().map(|r| piece_value(r, true)).unwrap_or(0);
        let attacker = piece_value(mv.role(), true);
        captured > 4 || attacker < captured
    });

    // 2. Check (unless a clearly good capture exists)
    if let Some(check_mv) = checks.first().filter(|_| !good_capture_exists) {
        return Some(move_to_uci(*check_mv));
    }

    // 3. Best capture (MVV-LVA — fixed: uses each move's own attacker value!)
    if !captures.is_empty() {
        let best_capture = captures.into_iter().max_by(|a, b| {
            let score = |mv: &Move| -> f64 {
                let cap = mv.capture().map(|r| piece_value(r, false)).unwrap_or(0) as f64;
                let atk = piece_value(mv.role(), false) as f64;
                cap - atk + cap * 0.1
            };
            score(a).total_cmp(&score(b))
        })?;
        return Some(move_to_uci(best_capture));
    }

    // 4. Push (center + advancement + piece activity)
    let is_white = pos.turn() == Color::White;
    let best_push = legal.into_iter().max_by_key(|mv| {
        let to = mv.to();
        let file = to.file() as usize;
        let rank_1based = to.rank() as i32 + 1;
        let push_score = if is_white {
            rank_1based
        } else {
            9 - rank_1based
        };
        piece_value(mv.role(), true) + column_score(file) + push_score
    })?;

    Some(move_to_uci(best_push))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::strategy::parse_fen;

    #[test]
    fn prefers_checkmate_in_one() {
        // Fool's mate position: black plays Qh4#
        let pos = parse_fen("rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2").unwrap();
        assert_eq!(pick_cccp_move(&pos).as_deref(), Some("d8h4"));
    }

    #[test]
    fn uses_own_attacker_value_for_capture_sort() {
        // Pawn can take queen (P x Q = +8.9), Queen can take queen (Q x Q = +0.9).
        let pos = parse_fen("4k3/8/8/3q4/2P5/3Q4/8/4K3 w - - 0 1").unwrap();
        assert_eq!(pick_cccp_move(&pos).as_deref(), Some("c4d5"));
    }
}
