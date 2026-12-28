use vampirc_uci::{parse_one, UciInfoAttribute, UciMessage, UciOptionConfig};

use crate::protocol::Score;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedInfo {
    pub depth: Option<u16>,
    pub seldepth: Option<u16>,
    pub multipv: u16,
    pub score: Option<Score>,
    pub is_bound: bool,
    pub nodes: Option<u64>,
    pub nps: Option<u64>,
    pub time_ms: Option<u64>,
    pub pv: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UciEvent {
    UciOk,
    ReadyOk,
    IdName(String),
    Info(ParsedInfo),
    BestMove {
        best_move: String,
        ponder: Option<String>,
    },
    OptionName(String),
    Other,
}

fn strip_wdl(line: &str) -> Option<String> {
    if !line.contains("wdl") {
        return None;
    }

    let mut fields: Vec<_> = line.split_whitespace().collect();
    if fields.first() != Some(&"info") {
        return None;
    }
    let wdl = fields
        .iter()
        .take_while(|&&field| field != "string")
        .position(|&field| field == "wdl")?;
    let end = wdl + 4;
    if !fields
        .get(wdl + 1..end)?
        .iter()
        .all(|value| value.parse::<u32>().is_ok())
    {
        return None;
    }
    fields.drain(wdl..end);
    Some(fields.join(" "))
}

/// Thin adapter over `vampirc-uci` converting raw stdout lines into typed events.
pub fn parse_line(line: &str) -> UciEvent {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return UciEvent::Other;
    }

    // vampirc-uci drops fields after the WDL extension.
    let without_wdl = strip_wdl(trimmed);
    match parse_one(without_wdl.as_deref().unwrap_or(trimmed)) {
        UciMessage::UciOk => UciEvent::UciOk,
        UciMessage::ReadyOk => UciEvent::ReadyOk,
        UciMessage::Id {
            name: Some(name), ..
        } => UciEvent::IdName(name),
        UciMessage::Option(opt) => {
            let name = match opt {
                UciOptionConfig::Check { name, .. }
                | UciOptionConfig::Spin { name, .. }
                | UciOptionConfig::Combo { name, .. }
                | UciOptionConfig::Button { name }
                | UciOptionConfig::String { name, .. } => name,
            };
            UciEvent::OptionName(name)
        }
        UciMessage::BestMove { best_move, ponder } => UciEvent::BestMove {
            best_move: best_move.to_string(),
            ponder: ponder.map(|p| p.to_string()),
        },
        UciMessage::Info(attrs) => {
            let mut info = ParsedInfo {
                depth: None,
                seldepth: None,
                multipv: 1,
                score: None,
                is_bound: false,
                nodes: None,
                nps: None,
                time_ms: None,
                pv: Vec::new(),
            };

            for attr in attrs {
                match attr {
                    UciInfoAttribute::Depth(d) => info.depth = Some(d as u16),
                    UciInfoAttribute::SelDepth(sd) => info.seldepth = Some(sd as u16),
                    UciInfoAttribute::MultiPv(mpv) => info.multipv = mpv as u16,
                    UciInfoAttribute::Score {
                        cp,
                        mate,
                        lower_bound,
                        upper_bound,
                    } => {
                        if lower_bound.unwrap_or(false) || upper_bound.unwrap_or(false) {
                            info.is_bound = true;
                        }
                        if let Some(m) = mate {
                            info.score = Some(Score::Mate(m as i16));
                        } else if let Some(c) = cp {
                            info.score = Some(Score::Cp(c));
                        }
                    }
                    UciInfoAttribute::Nodes(n) => info.nodes = Some(n),
                    UciInfoAttribute::Nps(n) => info.nps = Some(n),
                    UciInfoAttribute::Time(dur) => {
                        info.time_ms = Some(dur.num_milliseconds().max(0) as u64);
                    }
                    UciInfoAttribute::Pv(moves) => {
                        info.pv = moves.into_iter().map(|m| m.to_string()).collect();
                    }
                    _ => {}
                }
            }

            if info.depth.is_some() || info.score.is_some() || !info.pv.is_empty() {
                UciEvent::Info(info)
            } else {
                UciEvent::Other
            }
        }
        _ => UciEvent::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multipv_cp_info_line() {
        let line = "info depth 14 seldepth 20 multipv 2 score cp -45 nodes 123456 nps 987654 time 125 pv e2e4 e7e5 g1f3";
        match parse_line(line) {
            UciEvent::Info(info) => {
                assert_eq!(info.depth, Some(14));
                assert_eq!(info.seldepth, Some(20));
                assert_eq!(info.multipv, 2);
                assert_eq!(info.score, Some(Score::Cp(-45)));
                assert!(!info.is_bound);
                assert_eq!(info.nodes, Some(123456));
                assert_eq!(info.nps, Some(987654));
                assert_eq!(info.time_ms, Some(125));
                assert_eq!(info.pv, vec!["e2e4", "e7e5", "g1f3"]);
            }
            other => panic!("expected Info, got {other:?}"),
        }
    }

    #[test]
    fn parses_maia3_info_line_with_wdl() {
        for (multipv, cp, expected_move) in [(1, 20, "e2e4"), (2, -20, "d2d4")] {
            let line = format!(
                "info depth 1 multipv {multipv} score cp {cp} wdl 400 200 400 pv {expected_move}"
            );
            match parse_line(&line) {
                UciEvent::Info(info) => {
                    assert_eq!(info.depth, Some(1));
                    assert_eq!(info.multipv, multipv);
                    assert_eq!(info.score, Some(Score::Cp(cp)));
                    assert_eq!(info.pv, vec![expected_move]);
                }
                other => panic!("expected Info, got {other:?}"),
            }
        }
    }

    #[test]
    fn parses_mate_and_bound_flags() {
        let line = "info depth 8 multipv 1 score mate -1 lowerbound pv a1a2 b2b1";
        match parse_line(line) {
            UciEvent::Info(info) => {
                assert_eq!(info.score, Some(Score::Mate(-1)));
                assert!(info.is_bound);
                assert_eq!(info.pv, vec!["a1a2", "b2b1"]);
            }
            other => panic!("expected Info, got {other:?}"),
        }
    }

    #[test]
    fn parses_bestmove_with_ponder() {
        match parse_line("bestmove e2e4 ponder e7e5") {
            UciEvent::BestMove { best_move, ponder } => {
                assert_eq!(best_move, "e2e4");
                assert_eq!(ponder.as_deref(), Some("e7e5"));
            }
            other => panic!("expected BestMove, got {other:?}"),
        }
    }

    #[test]
    fn parses_uciok_and_readyok() {
        assert_eq!(parse_line("uciok"), UciEvent::UciOk);
        assert_eq!(parse_line("readyok"), UciEvent::ReadyOk);
    }
}
