use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;

/// Score from the perspective of the side to move.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum Score {
    Cp(i32),
    /// Positive = side to move mates in N moves; negative = gets mated in |N| moves.
    Mate(i16),
}

impl Score {
    /// Convert to a monotonic ordering key where higher = better for side to move.
    ///
    /// Order:
    ///   Mate(-1) < Mate(-2) < ... < Cp(-inf) < ... < Cp(0) < ... < Cp(+inf) < ... < Mate(+2) < Mate(+1)
    pub fn best_key(self) -> i32 {
        match self {
            Score::Mate(m) if m < 0 => -1_000_000 - (m as i32), // -1 => -999_999 < -3 => -999_997
            Score::Mate(0) => -1_000_000,
            Score::Cp(cp) => cp.clamp(-500_000, 500_000),
            Score::Mate(m) => 1_000_000 - (m as i32),
        }
    }

    pub fn cmp_best(self, other: Self) -> Ordering {
        self.best_key().cmp(&other.best_key())
    }

    /// Lower key = worse for side to move.
    pub fn cmp_worst(self, other: Self) -> Ordering {
        other.cmp_best(self)
    }

    /// Invert score when switching side to move.
    pub fn negate(self) -> Self {
        match self {
            Score::Cp(cp) => Score::Cp(-cp),
            Score::Mate(m) => Score::Mate(-m),
        }
    }

    /// Approximate numeric centipawn value for thresholds/deltas.
    pub fn approx_cp(self) -> i32 {
        match self {
            Score::Cp(cp) => cp,
            Score::Mate(m) if m > 0 => 30_000 - (m.min(25) as i32) * 1000,
            Score::Mate(m) => -30_000 - (m.max(-25) as i32) * 1000,
        }
    }

    /// Logistic win percentage in [0.0, 100.0] (side-to-move perspective).
    pub fn win_percent(self) -> f64 {
        match self {
            Score::Mate(m) if m > 0 => 100.0,
            Score::Mate(_) => 0.0,
            Score::Cp(cp) => 50.0 + 50.0 * (2.0 / (1.0 + (-0.00368208 * cp as f64).exp()) - 1.0),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineRole {
    Primary,
    Arena,
    Ponder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecommendationSource {
    Engine,
    Book,
    Syzygy,
    Heuristic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QualityClass {
    Brilliant,
    Great,
    Best,
    Excellent,
    Good,
    Inaccuracy,
    Mistake,
    Blunder,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClockState {
    pub wtime_ms: u64,
    pub btime_ms: u64,
    #[serde(default)]
    pub winc_ms: u64,
    #[serde(default)]
    pub binc_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchLimits {
    #[serde(default)]
    pub depth: Option<u16>,
    #[serde(default)]
    pub movetime_ms: Option<u64>,
    #[serde(default)]
    pub multipv: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StrategySpec {
    Best {
        #[serde(default)]
        engine_id: Option<String>,
        #[serde(default)]
        limits: Option<SearchLimits>,
    },
    EloCapped {
        #[serde(default)]
        engine_id: Option<String>,
        elo: u16,
        #[serde(default)]
        limits: Option<SearchLimits>,
    },
    Drawfish {
        #[serde(default)]
        engine_id: Option<String>,
        #[serde(default)]
        limits: Option<SearchLimits>,
    },
    Worstfish {
        #[serde(default)]
        engine_id: Option<String>,
        #[serde(default = "default_worst_per_move")]
        per_move_ms: u64,
        #[serde(default = "default_worst_min_ms")]
        min_ms: u64,
        #[serde(default = "default_worst_max_ms")]
        max_ms: u64,
    },
    WorstDrawfish {
        #[serde(default)]
        engine_id: Option<String>,
        #[serde(default = "default_worst_per_move")]
        per_move_ms: u64,
        #[serde(default = "default_worst_min_ms")]
        min_ms: u64,
        #[serde(default = "default_worst_max_ms")]
        max_ms: u64,
    },
    Equalizer {
        #[serde(default)]
        engine_id: Option<String>,
        #[serde(default = "default_equalizer_multipv")]
        max_multipv: u16,
        #[serde(default)]
        limits: Option<SearchLimits>,
    },
    HumanizedTopN {
        #[serde(default)]
        engine_id: Option<String>,
        #[serde(default = "default_top_n")]
        top_n: u16,
        #[serde(default = "default_threshold_cp")]
        threshold_cp: i32,
        #[serde(default = "default_temperature")]
        temperature: f64,
        #[serde(default)]
        limits: Option<SearchLimits>,
    },
    Cccp,
    Random,
}

impl StrategySpec {
    pub fn name(&self) -> &'static str {
        match self {
            StrategySpec::Best { .. } => "best",
            StrategySpec::EloCapped { .. } => "elo_capped",
            StrategySpec::Drawfish { .. } => "drawfish",
            StrategySpec::Worstfish { .. } => "worstfish",
            StrategySpec::WorstDrawfish { .. } => "worst_drawfish",
            StrategySpec::Equalizer { .. } => "equalizer",
            StrategySpec::HumanizedTopN { .. } => "humanized_top_n",
            StrategySpec::Cccp => "cccp",
            StrategySpec::Random => "random",
        }
    }

    pub fn requested_engine_id(&self) -> Option<&str> {
        match self {
            StrategySpec::Best { engine_id, .. }
            | StrategySpec::EloCapped { engine_id, .. }
            | StrategySpec::Drawfish { engine_id, .. }
            | StrategySpec::Worstfish { engine_id, .. }
            | StrategySpec::WorstDrawfish { engine_id, .. }
            | StrategySpec::Equalizer { engine_id, .. }
            | StrategySpec::HumanizedTopN { engine_id, .. } => engine_id.as_deref(),
            StrategySpec::Cccp | StrategySpec::Random => None,
        }
    }

    pub fn default_engine_id(&self) -> &'static str {
        match self {
            StrategySpec::Drawfish { .. } | StrategySpec::WorstDrawfish { .. } => "drawfish",
            _ => "stockfish",
        }
    }

    pub fn uses_engine(&self) -> bool {
        !matches!(self, StrategySpec::Cccp | StrategySpec::Random)
    }

    pub fn limits(&self) -> Option<&SearchLimits> {
        match self {
            StrategySpec::Best { limits, .. }
            | StrategySpec::EloCapped { limits, .. }
            | StrategySpec::Drawfish { limits, .. }
            | StrategySpec::Equalizer { limits, .. }
            | StrategySpec::HumanizedTopN { limits, .. } => limits.as_ref(),
            _ => None,
        }
    }
}

fn default_worst_per_move() -> u64 {
    100
}
fn default_worst_min_ms() -> u64 {
    250
}
fn default_worst_max_ms() -> u64 {
    4000
}
fn default_equalizer_multipv() -> u16 {
    20
}
fn default_top_n() -> u16 {
    4
}
fn default_threshold_cp() -> i32 {
    80
}
fn default_temperature() -> f64 {
    1.0
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum PremoveMode {
    #[default]
    Off,
    Safe,
    Aggressive {
        #[serde(default = "default_aggressive_gap")]
        min_gap_cp: i32,
    },
    LowTime {
        #[serde(default = "default_low_time_ms")]
        threshold_ms: u64,
        #[serde(default = "default_aggressive_gap")]
        min_gap_cp: i32,
        #[serde(default)]
        bullet_defense: bool,
    },
}

fn default_aggressive_gap() -> i32 {
    120
}
fn default_low_time_ms() -> u64 {
    15_000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Hello {
        #[serde(default)]
        auth_token: Option<String>,
        client_version: String,
    },
    Analyze {
        request_id: u64,
        tab_id: u32,
        fen: String,
        #[serde(default)]
        history_uci: Vec<String>,
        strategy: StrategySpec,
        /// Per-request UCI resource overrides. Omitted values use engines.toml defaults.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        threads: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hash_mb: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_movetime_ms: Option<u64>,
        #[serde(default)]
        arena: Option<StrategySpec>,
        #[serde(default)]
        clocks: Option<ClockState>,
        #[serde(default)]
        continuous: bool,
        #[serde(default)]
        use_book: bool,
        #[serde(default)]
        use_syzygy: bool,
        #[serde(default)]
        premove_mode: PremoveMode,
        #[serde(default)]
        quality_enabled: bool,
        /// Optional previous position + move played to arrive at `fen` for live move quality.
        #[serde(default)]
        last_move: Option<LastMoveInfo>,
    },
    Ponder {
        /// Per-request UCI resource overrides. Omitted values use engines.toml defaults.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        threads: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hash_mb: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_movetime_ms: Option<u64>,
        request_id: u64,
        tab_id: u32,
        fen: String,
        #[serde(default)]
        clocks: Option<ClockState>,
        premove_mode: PremoveMode,
    },
    Stop {
        #[serde(default)]
        tab_id: Option<u32>,
    },
    ListEngines,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LastMoveInfo {
    pub prev_fen: String,
    pub played_uci: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineSummary {
    pub id: String,
    pub name: String,
    pub path: String,
    pub exists: bool,
    pub threads: u16,
    pub hash_mb: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_threads: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_hash_mb: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookCandidate {
    pub uci: String,
    pub weight: u16,
    pub probability: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PvSummary {
    pub multipv: u16,
    pub depth: u16,
    pub score: Score,
    pub pv: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    Ready {
        protocol_version: u32,
        engines: Vec<EngineSummary>,
        has_book: bool,
        has_syzygy: bool,
    },
    EngineInfo {
        request_id: u64,
        role: EngineRole,
        engine_id: String,
        depth: u16,
        multipv: u16,
        score: Score,
        #[serde(skip_serializing_if = "Option::is_none")]
        nps: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        time_ms: Option<u64>,
        pv: Vec<String>,
    },
    Recommendation {
        request_id: u64,
        role: EngineRole,
        engine_id: String,
        strategy: String,
        uci_move: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        score: Option<Score>,
        source: RecommendationSource,
        #[serde(skip_serializing_if = "Option::is_none")]
        book_candidates: Option<Vec<BookCandidate>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        top_pvs: Option<Vec<PvSummary>>,
    },
    PremoveVerdict {
        request_id: u64,
        opp_expected: String,
        reply_move: String,
        approved: bool,
        reason: String,
        mode: PremoveMode,
    },
    MoveQuality {
        ply_fen: String,
        played_uci: String,
        classification: QualityClass,
        win_prob_loss: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        best_uci: Option<String>,
    },
    Engines {
        engines: Vec<EngineSummary>,
    },
    Error {
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<u64>,
        code: String,
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn score_ordering_is_monotonic_for_mate_and_cp() {
        let m_minus_1 = Score::Mate(-1);
        let m_minus_3 = Score::Mate(-3);
        let cp_neg = Score::Cp(-500);
        let cp_zero = Score::Cp(0);
        let cp_pos = Score::Cp(500);
        let m_plus_3 = Score::Mate(3);
        let m_plus_1 = Score::Mate(1);

        assert_eq!(m_minus_1.cmp_best(m_minus_3), Ordering::Less);
        assert_eq!(m_minus_3.cmp_best(cp_neg), Ordering::Less);
        assert_eq!(cp_neg.cmp_best(cp_zero), Ordering::Less);
        assert_eq!(cp_zero.cmp_best(cp_pos), Ordering::Less);
        assert_eq!(cp_pos.cmp_best(m_plus_3), Ordering::Less);
        assert_eq!(m_plus_3.cmp_best(m_plus_1), Ordering::Less);
    }

    #[test]
    fn approx_cp_mate_spacing_is_1000_and_monotonic() {
        assert_eq!(Score::Mate(-1).approx_cp(), -29_000);
        assert_eq!(Score::Mate(-2).approx_cp(), -28_000);
        assert_eq!(Score::Mate(-3).approx_cp(), -27_000);
        assert_eq!(
            Score::Mate(-3).approx_cp() - Score::Mate(-2).approx_cp(),
            1000
        );
        assert_eq!(
            Score::Mate(1).approx_cp() - Score::Mate(2).approx_cp(),
            1000
        );

        let ordered = [
            Score::Mate(0),
            Score::Mate(-1),
            Score::Mate(-2),
            Score::Mate(-3),
            Score::Mate(-25),
            Score::Cp(-500),
            Score::Cp(0),
            Score::Cp(500),
            Score::Mate(25),
            Score::Mate(3),
            Score::Mate(2),
            Score::Mate(1),
        ];
        for pair in ordered.windows(2) {
            assert!(
                pair[0].approx_cp() < pair[1].approx_cp(),
                "expected {:?} ({}) < {:?} ({})",
                pair[0],
                pair[0].approx_cp(),
                pair[1],
                pair[1].approx_cp()
            );
        }
    }
}
