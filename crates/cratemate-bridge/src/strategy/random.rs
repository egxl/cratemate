use rand::seq::IndexedRandom;
use shakmaty::{Chess, Position};

use crate::strategy::move_to_uci;

pub fn pick_random_move(pos: &Chess) -> Option<String> {
    let legal = pos.legal_moves();
    legal
        .choose(&mut rand::rng())
        .map(|mv| move_to_uci(*mv))
}
