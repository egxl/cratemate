pub mod cccp;
pub mod equalizer;
pub mod humanized;
pub mod random;
pub mod worstfish;

use std::collections::BTreeMap;

use anyhow::{anyhow, Context, Result};
use shakmaty::fen::Fen;
use shakmaty::uci::UciMove;
use shakmaty::{CastlingMode, Chess, Color, Move, Position};

use crate::protocol::{ClockState, PvSummary, Score, StrategySpec};
use crate::uci::codec::ParsedInfo;

pub fn parse_fen(fen: &str) -> Result<Chess> {
    let parsed: Fen = fen
        .parse()
        .with_context(|| format!("invalid FEN: {fen}"))?;
    parsed
        .into_position(CastlingMode::Standard)
        .with_context(|| format!("illegal chess position: {fen}"))
}

pub fn move_to_uci(mv: Move) -> String {
    UciMove::from_standard(mv).to_string()
}

pub fn parse_uci_move(pos: &Chess, uci: &str) -> Result<Move> {
    let parsed: UciMove = uci
        .parse()
        .with_context(|| format!("invalid UCI move: {uci}"))?;
    parsed
        .to_move(pos)
        .with_context(|| format!("illegal move {uci} for position"))
}

pub fn remaining_clock_ms(pos: &Chess, clocks: Option<&ClockState>) -> Option<u64> {
    let c = clocks?;
    Some(match pos.turn() {
        Color::White => c.wtime_ms,
        Color::Black => c.btime_ms,
    })
}

/// Group `ParsedInfo` records by depth and return the highest **complete** depth
/// (containing `expected_count` distinct MultiPV entries with a move & score).
/// Falls back to the deepest non-empty partial depth if none completed.
pub fn select_best_depth_lines(
    infos: &[ParsedInfo],
    expected_count: usize,
) -> (Option<u16>, Vec<ParsedInfo>) {
    let mut by_depth: BTreeMap<u16, BTreeMap<u16, ParsedInfo>> = BTreeMap::new();

    for info in infos {
        if info.is_bound {
            continue;
        }
        let Some(depth) = info.depth else { continue };
        if info.score.is_none() || info.pv.is_empty() {
            continue;
        }
        by_depth
            .entry(depth)
            .or_default()
            .insert(info.multipv, info.clone());
    }

    if let Some((&depth, map)) = by_depth
        .iter()
        .rev()
        .find(|(_, map)| map.len() >= expected_count && expected_count > 0)
    {
        return (Some(depth), map.values().cloned().collect());
    }

    // Fallback: include bound lines if no non-bound complete depth exists.
    if by_depth.is_empty() {
        for info in infos {
            let Some(depth) = info.depth else { continue };
            if info.score.is_none() || info.pv.is_empty() {
                continue;
            }
            by_depth
                .entry(depth)
                .or_default()
                .insert(info.multipv, info.clone());
        }
    }

    if let Some((&depth, map)) = by_depth.iter().next_back() {
        (Some(depth), map.values().cloned().collect())
    } else {
        (None, Vec::new())
    }
}

/// Select the deepest iteration with exact, distinct, legal root moves at
/// each requested rank. A partial or bounded iteration never supplies a gap.
pub(crate) fn select_exact_depth_lines(
    pos: &Chess,
    infos: &[ParsedInfo],
    count: u16,
) -> Option<(u16, Vec<PvSummary>)> {
    let mut by_depth = BTreeMap::<_, BTreeMap<_, _>>::new();
    for info in infos {
        if info.is_bound || !(1..=count).contains(&info.multipv) {
            continue;
        }
        let (Some(depth), Some(score), Some(root)) = (info.depth, info.score, info.pv.first())
        else {
            continue;
        };
        let Ok(root) = parse_uci_move(pos, root) else {
            continue;
        };
        let mut pv = info.pv.clone();
        pv[0] = move_to_uci(root);
        by_depth.entry(depth).or_default().insert(
            info.multipv,
            PvSummary {
                multipv: info.multipv,
                depth,
                score,
                pv,
            },
        );
    }

    by_depth.into_iter().rev().find_map(|(depth, lines)| {
        let roots = lines
            .values()
            .map(|line| &line.pv[0])
            .collect::<std::collections::HashSet<_>>();
        (roots.len() == usize::from(count)).then(|| (depth, lines.into_values().collect()))
    })
}

pub fn to_pv_summaries(lines: &[ParsedInfo]) -> Vec<PvSummary> {
    let mut sorted = lines.to_vec();
    sorted.sort_by_key(|l| l.multipv);
    sorted
        .into_iter()
        .filter_map(|l| {
            Some(PvSummary {
                multipv: l.multipv,
                depth: l.depth.unwrap_or(0),
                score: l.score?,
                pv: l.pv,
            })
        })
        .collect()
}

pub struct StrategySelection {
    pub uci_move: String,
    pub score: Option<Score>,
    pub top_pvs: Vec<PvSummary>,
}

/// Select the final move from completed UCI search info lines according to `strategy`.
pub fn select_from_infos(
    pos: &Chess,
    strategy: &StrategySpec,
    best_move: &str,
    infos: &[ParsedInfo],
) -> Result<StrategySelection> {
    let legal_count = pos.legal_moves().len();
    if legal_count == 0 {
        return Err(anyhow!("position has no legal moves"));
    }

    match strategy {
        StrategySpec::Worstfish { .. } | StrategySpec::WorstDrawfish { .. } => {
            worstfish::select_worst_move(infos, legal_count, best_move)
        }
        StrategySpec::Equalizer { max_multipv, .. } => {
            let target = (*max_multipv as usize).min(legal_count).max(1);
            equalizer::select_equalizer_move(infos, target, best_move)
        }
        StrategySpec::HumanizedTopN {
            top_n,
            threshold_cp,
            temperature,
            ..
        } => {
            let target = (*top_n as usize).min(legal_count).max(1);
            humanized::select_humanized_move(
                infos,
                target,
                *threshold_cp,
                *temperature,
                best_move,
            )
        }
        StrategySpec::Best { .. }
        | StrategySpec::EloCapped { .. }
        | StrategySpec::Drawfish { .. } => {
            let (_, lines) = select_best_depth_lines(infos, 1);
            let mut sorted = lines;
            sorted.sort_by_key(|l| l.multipv);
            let score = sorted.first().and_then(|l| l.score);
            Ok(StrategySelection {
                uci_move: best_move.to_string(),
                score,
                top_pvs: to_pv_summaries(&sorted),
            })
        }
        StrategySpec::Cccp => Err(anyhow!("cccp does not use UCI info lines")),
        StrategySpec::Random => Err(anyhow!("random does not use UCI info lines")),
    }
}

/// Build the UCI `go` command string for a strategy + optional clock state.
pub fn build_go_command(
    pos: &Chess,
    strategy: &StrategySpec,
    clocks: Option<&ClockState>,
    continuous: bool,
) -> (u16, Option<u16>, String, std::time::Duration) {
    let legal_count = pos.legal_moves().len().max(1);
    let side_clock = remaining_clock_ms(pos, clocks);

    match strategy {
        StrategySpec::Worstfish {
            per_move_ms,
            min_ms,
            max_ms,
            ..
        }
        | StrategySpec::WorstDrawfish {
            per_move_ms,
            min_ms,
            max_ms,
            ..
        } => {
            let budget = worstfish::compute_time_budget_ms(
                legal_count,
                side_clock,
                *per_move_ms,
                *min_ms,
                *max_ms,
            );
            let multipv = legal_count.min(u16::MAX as usize) as u16;
            let hard = std::time::Duration::from_millis(budget + 1500);
            (multipv, None, format!("go movetime {budget}"), hard)
        }
        StrategySpec::Equalizer {
            max_multipv,
            limits,
            ..
        } => {
            let multipv = (*max_multipv as usize).min(legal_count).max(1) as u16;
            let (go, hard) = standard_go(clocks, limits.as_ref(), continuous, 1500);
            (multipv, None, go, hard)
        }
        StrategySpec::HumanizedTopN { top_n, limits, .. } => {
            let multipv = (*top_n as usize).min(legal_count).max(1) as u16;
            let (go, hard) = standard_go(clocks, limits.as_ref(), continuous, 1000);
            (multipv, None, go, hard)
        }
        StrategySpec::EloCapped { elo, limits, .. } => {
            let multipv = limits
                .as_ref()
                .and_then(|l| l.multipv)
                .unwrap_or(1)
                .min(legal_count as u16)
                .max(1);
            let (go, hard) = standard_go(clocks, limits.as_ref(), continuous, 1000);
            (multipv, Some(*elo), go, hard)
        }
        StrategySpec::Best { limits, .. } | StrategySpec::Drawfish { limits, .. } => {
            let multipv = limits
                .as_ref()
                .and_then(|l| l.multipv)
                .unwrap_or(3)
                .min(legal_count as u16)
                .max(1);
            let (go, hard) = standard_go(clocks, limits.as_ref(), continuous, 1200);
            (multipv, None, go, hard)
        }
        StrategySpec::Cccp | StrategySpec::Random => (
            1,
            None,
            "go movetime 100".into(),
            std::time::Duration::from_secs(2),
        ),
    }
}

fn standard_go(
    clocks: Option<&ClockState>,
    limits: Option<&crate::protocol::SearchLimits>,
    continuous: bool,
    default_movetime_ms: u64,
) -> (String, std::time::Duration) {
    if continuous {
        // Hard safety cap of 30s idle / depth 26 per plan.
        return (
            "go depth 26".into(),
            std::time::Duration::from_secs(30),
        );
    }
    if let Some(lim) = limits {
        if let Some(mt) = lim.movetime_ms {
            let mt = mt.max(50);
            return (
                format!("go movetime {mt}"),
                std::time::Duration::from_millis(mt + 1500),
            );
        }
        if let Some(d) = lim.depth {
            let d = d.clamp(1, 30);
            return (
                format!("go depth {d}"),
                std::time::Duration::from_secs(15),
            );
        }
    }
    if let Some(c) = clocks {
        if c.wtime_ms > 0 || c.btime_ms > 0 {
            let hard_ms = (c.wtime_ms.max(c.btime_ms) / 5).clamp(1500, 15_000);
            return (
                format!(
                    "go wtime {} btime {} winc {} binc {}",
                    c.wtime_ms, c.btime_ms, c.winc_ms, c.binc_ms
                ),
                std::time::Duration::from_millis(hard_ms),
            );
        }
    }
    (
        format!("go movetime {default_movetime_ms}"),
        std::time::Duration::from_millis(default_movetime_ms + 1500),
    )
}
