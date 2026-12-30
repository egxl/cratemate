import { useState } from 'preact/hooks';
import {
  detectLearningPreset,
  type CratemateConfig,
  type LearningPreset,
  type MissedMoveDisplay,
  type QualityClass,
} from '@cratemate/shared';
import type { EvalSparklinePoint, MistakeEntry, SharedState, UiCommand } from './messages';
import { QUALITY_BADGES, type DrillLaunchRequest } from './LiveCoachStrip';

interface Props {
  state: SharedState;
  onCommand: (cmd: UiCommand) => void;
  onLaunchDrill: (req: DrillLaunchRequest) => void;
}

const PRESETS: Array<{ id: Exclude<LearningPreset, 'custom'>; label: string }> = [
  { id: 'focused', label: 'Focused' },
  { id: 'board_vision', label: 'Board Vision' },
  { id: 'strategic_gm', label: 'Strategic / GM' },
  { id: 'full_coach', label: 'Full Coach' },
];

const QUALITY_ORDER: QualityClass[] = [
  'brilliant',
  'great',
  'best',
  'excellent',
  'good',
  'inaccuracy',
  'mistake',
  'blunder',
];

function EvalSparkline({ points }: { points: EvalSparklinePoint[] }) {
  if (points.length === 0) {
    return <div class="cm-hint">Play moves to populate the White-perspective eval sparkline.</div>;
  }
  const width = 276;
  const height = 46;
  const stepX = points.length > 1 ? width / (points.length - 1) : width;
  const coords = points.map((pt, i) => {
    const x = points.length > 1 ? i * stepX : width / 2;
    const y = height - (Math.max(0, Math.min(100, pt.whitePct)) / 100) * height;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const areaPoints = `0,${height} ${coords.join(' ')} ${points.length > 1 ? width : width / 2},${height}`;
  const last = points[points.length - 1];

  return (
    <div class="cm-sparkline">
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img" aria-label="Evaluation sparkline">
        <line x1="0" y1={height / 2} x2={width} y2={height / 2} stroke="rgba(148,163,184,0.3)" stroke-dasharray="3 3" stroke-width="1" />
        <polygon points={areaPoints} fill="rgba(241,245,249,0.12)" />
        <polyline points={coords.join(' ')} fill="none" stroke="#86efac" stroke-width="1.6" />
      </svg>
      <div class="cm-sparkline-meta">
        <span>Ply {last.ply}</span>
        <span>{last.scoreLabel}</span>
      </div>
    </div>
  );
}

interface DrawerProps {
  id: string;
  title: string;
  openDrawer: string | null;
  onToggle: (id: string) => void;
  children: preact.ComponentChildren;
}

function Drawer({ id, title, openDrawer, onToggle, children }: DrawerProps) {
  const isOpen = openDrawer === id;
  return (
    <div class={`cm-drawer ${isOpen ? 'open' : ''}`}>
      <button
        type="button"
        class="cm-drawer-trigger"
        aria-expanded={isOpen}
        onClick={() => onToggle(id)}
      >
        <span>{title}</span>
        <span>{isOpen ? '▾' : '▸'}</span>
      </button>
      {isOpen && <div class="cm-drawer-body">{children}</div>}
    </div>
  );
}

interface ToggleRowProps {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

function ToggleRow({ label, checked, onChange }: ToggleRowProps) {
  return (
    <div class="cm-row">
      <label>{label}</label>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange((e.target as HTMLInputElement).checked)}
      />
    </div>
  );
}

export function LearnTab({ state, onCommand, onLaunchDrill }: Props) {
  const cfg = state.config;
  const learning = state.learning;
  const snap = learning.snapshot;
  const [openDrawer, setOpenDrawer] = useState<string | null>(null);

  const update = (patch: Partial<CratemateConfig>) => onCommand({ type: 'UPDATE_CONFIG', patch });
  const activePreset = detectLearningPreset(cfg);
  const toggleDrawer = (id: string) => setOpenDrawer((cur) => (cur === id ? null : id));

  const sessionSummary = snap?.coaching.sessionSummary;

  const handleMistakeRematch = (m: MistakeEntry) => {
    onLaunchDrill({
      kind: 'rematch',
      reviewId: m.reviewId,
      root: {
        gameId: m.gameId,
        branch: 'main',
        ply: m.ply,
        fen: m.prevFen,
        historyUci: [],
        side: m.side,
      },
    });
  };

  const handleSaveCurrentLine = () => {
    if (!state.fen) return;
    onCommand({
      type: 'SAVE_REPERTOIRE_LINE',
      side: snap?.myColor ?? state.turn,
      originFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      moves: [],
    });
  };

  const hasStrategicTiles = Boolean(
    snap && (
      cfg.learningCenterTugOfWar ||
      cfg.learningSpaceCrampMeter ||
      cfg.learningKingZoneMeter ||
      cfg.learningCastlingCoach ||
      cfg.learningImbalanceStrip ||
      cfg.learningAsymmetricMaterial ||
      cfg.learningMinorPieceMeter ||
      cfg.learningPawnStructureCompass ||
      cfg.learningPawnMajorityRace ||
      cfg.learningTarraschBlockade ||
      cfg.learningTheoreticalEndgame ||
      cfg.learningZugzwangDetector ||
      cfg.learningTensionSafeChecks ||
      cfg.learningLpdoHarmony ||
      cfg.learningWeakestTarget ||
      cfg.learningPawnStormHooks ||
      cfg.learningOpponentsEyes ||
      cfg.learningOpponentRhythm ||
      cfg.learningResilienceStreak ||
      cfg.learningOpeningTempo ||
      cfg.learningMaterialCompensation ||
      cfg.learningRepetitionFiftyMove
    ),
  );

  return (
    <>
      {/* 4-Preset Bar */}
      <div class="cm-group">
        <div class="cm-row">
          <div class="cm-group-title">Learning Preset</div>
          <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            {activePreset === 'custom' && <span class="cm-chip warn">Custom</span>}
            {learning.effectiveMode.relaxedOnAnalysis && (
              <span class="cm-chip accent">Relaxed on Analysis</span>
            )}
          </div>
        </div>
        <div class="cm-preset-bar">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              class={`cm-preset-btn ${activePreset === p.id ? 'active' : ''}`}
              onClick={() => onCommand({ type: 'APPLY_LEARNING_PRESET', preset: p.id })}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* Live Accuracy & Eval Sparkline Card */}
      {cfg.learningAccuracySparkline && (
        <div class="cm-group">
          <div class="cm-row">
            <div class="cm-group-title">Est. Accuracy &amp; Eval</div>
            <span class="cm-accuracy-val">
              {learning.accuracyPct !== null ? `${learning.accuracyPct.toFixed(1)}%` : '—'}
              {learning.gradedPlies > 0 ? ` (${learning.gradedPlies}p)` : ''}
            </span>
          </div>
          <div class="cm-quality-grid">
            {QUALITY_ORDER.map((qc) => (
              <span key={qc} class={`cm-qc-chip qc-${qc}`} title={qc}>
                {QUALITY_BADGES[qc]} {learning.qualityCounts[qc] ?? 0}
              </span>
            ))}
          </div>
          <EvalSparkline points={learning.evalHistory} />
        </div>
      )}

      {/* Live Strategic Snapshot */}
      {hasStrategicTiles && snap && (
        <div class="cm-group">
          <div class="cm-group-title">Live Strategic Snapshot</div>
          <div class="cm-snapshot-grid">
            {/* Center Tug-of-War & Space */}
            {cfg.learningCenterTugOfWar && (
              <div class="cm-tile">
                <div class="cm-tile-label">
                  <span>Center Control</span>
                  <span>Core {snap.positional.centerControl.myCorePct}% · Ext {snap.positional.centerControl.myExtendedPct}%</span>
                </div>
                <div class="cm-meter">
                  <div class="cm-meter-fill" style={{ width: `${snap.positional.centerControl.myCorePct}%` }} />
                </div>
                {cfg.learningSpaceCrampMeter && snap.positional.spaceMeter.cue && (
                  <div class="cm-hint">{snap.positional.spaceMeter.cue}</div>
                )}
              </div>
            )}
            {!cfg.learningCenterTugOfWar && cfg.learningSpaceCrampMeter && (
              <div class="cm-tile">
                <div class="cm-tile-label">
                  <span>Space</span>
                  <span>{snap.positional.spaceMeter.mySpace} vs {snap.positional.spaceMeter.oppSpace}</span>
                </div>
                {snap.positional.spaceMeter.cue && <div class="cm-hint">{snap.positional.spaceMeter.cue}</div>}
              </div>
            )}

            {/* King Safety & Castling Coach */}
            {(cfg.learningKingZoneMeter || cfg.learningCastlingCoach) && (
              <div class="cm-tile">
                {cfg.learningKingZoneMeter && (
                  <>
                    <div class="cm-tile-label">
                      <span>King Safety</span>
                      <span>
                        You {snap.positional.kingSafety[snap.myColor].score}% · Opp{' '}
                        {snap.positional.kingSafety[snap.myColor === 'w' ? 'b' : 'w'].score}%
                      </span>
                    </div>
                    <div class="cm-meter-pair">
                      <div class="cm-meter">
                        <div class="cm-meter-fill" style={{ width: `${snap.positional.kingSafety[snap.myColor].score}%` }} />
                      </div>
                      <div class="cm-meter">
                        <div class="cm-meter-fill opp" style={{ width: `${snap.positional.kingSafety[snap.myColor === 'w' ? 'b' : 'w'].score}%` }} />
                      </div>
                    </div>
                  </>
                )}
                {cfg.learningCastlingCoach && snap.positional.castlingCoach.message && (
                  <span class="cm-chip warn">{snap.positional.castlingCoach.message}</span>
                )}
              </div>
            )}

            {/* Imbalances & Asymmetric Material & Minor Piece */}
            {(cfg.learningImbalanceStrip || cfg.learningAsymmetricMaterial || cfg.learningMinorPieceMeter) && (
              <div class="cm-tile">
                {cfg.learningImbalanceStrip && (
                  <>
                    <div class="cm-chip-wrap">
                      {snap.positional.imbalances.chips.length === 0 ? (
                        <span class="cm-chip">Balanced imbalances</span>
                      ) : (
                        snap.positional.imbalances.chips.map((c, i) => (
                          <span key={i} class={`cm-chip ${c.favors === 'you' ? 'accent' : c.favors === 'opp' ? 'danger' : ''}`}>
                            {c.label}: {c.favors}
                          </span>
                        ))
                      )}
                    </div>
                    {snap.positional.imbalances.tradeBias && (
                      <div class="cm-hint">{snap.positional.imbalances.tradeBias}</div>
                    )}
                  </>
                )}
                {cfg.learningAsymmetricMaterial && snap.positional.asymmetricMaterial && (
                  <div class="cm-mini-card">
                    <b>{snap.positional.asymmetricMaterial.title}</b>
                    <span>{snap.positional.asymmetricMaterial.rule}</span>
                  </div>
                )}
                {cfg.learningMinorPieceMeter && snap.positional.minorPieceStrength.summary && (
                  <div class="cm-hint">{snap.positional.minorPieceStrength.summary}</div>
                )}
              </div>
            )}

            {/* Pawn-Structure Strategic Compass */}
            {cfg.learningPawnStructureCompass && snap.positional.pawnStructure && (
              <div class="cm-tile">
                <div class="cm-tile-label">
                  <span>Structure</span>
                  <span class="cm-chip accent">{snap.positional.pawnStructure.archetype}</span>
                </div>
                <div class="cm-hint"><b>You:</b> {snap.positional.pawnStructure.planForYou}</div>
                <div class="cm-hint"><b>Opp:</b> {snap.positional.pawnStructure.planForOpp}</div>
              </div>
            )}

            {/* Endgame: Majority/Race, Tarrasch, Theoretical Pattern, Zugzwang */}
            {(cfg.learningPawnMajorityRace || cfg.learningTarraschBlockade || cfg.learningTheoreticalEndgame || cfg.learningZugzwangDetector) && (
              <div class="cm-tile">
                <div class="cm-chip-wrap">
                  {cfg.learningPawnMajorityRace && snap.positional.pawnMajorityRace.majorityLabel && (
                    <span class="cm-chip">{snap.positional.pawnMajorityRace.majorityLabel}</span>
                  )}
                  {cfg.learningZugzwangDetector && snap.positional.zugzwang.isTempoCritical && (
                    <span class="cm-chip warn">Zugzwang / Tempo</span>
                  )}
                </div>
                {cfg.learningPawnMajorityRace && snap.positional.pawnMajorityRace.promotionRace && (
                  <div class="cm-hint">{snap.positional.pawnMajorityRace.promotionRace.summary}</div>
                )}
                {cfg.learningTarraschBlockade && snap.positional.tarraschBlockade.summary && (
                  <div class="cm-hint">{snap.positional.tarraschBlockade.summary}</div>
                )}
                {cfg.learningTheoreticalEndgame && snap.positional.theoreticalEndgame && (
                  <div class="cm-mini-card">
                    <b>{snap.positional.theoreticalEndgame.pattern}</b>
                    <span>{snap.positional.theoreticalEndgame.rule}</span>
                  </div>
                )}
              </div>
            )}

            {/* Tension, Safe Checks, LPDO, Weakest Target, Pawn Storm */}
            {(cfg.learningTensionSafeChecks || cfg.learningLpdoHarmony || cfg.learningWeakestTarget || cfg.learningPawnStormHooks) && (
              <div class="cm-tile">
                <div class="cm-chip-wrap">
                  {cfg.learningTensionSafeChecks && (
                    <>
                      <span class="cm-chip">Tension: {snap.tactics.tensionAndSafeChecks.tensions.length}</span>
                      <span class="cm-chip">Safe checks: {snap.tactics.tensionAndSafeChecks.safeChecks.length}</span>
                    </>
                  )}
                  {cfg.learningLpdoHarmony && (
                    <>
                      <span class="cm-chip">LPDO: {snap.tactics.lpdoAndHarmony.lpdoByColor[snap.myColor].length}</span>
                      <span class={`cm-chip ${snap.tactics.lpdoAndHarmony.connectedRooks[snap.myColor] ? 'accent' : ''}`}>
                        Rooks: {snap.tactics.lpdoAndHarmony.connectedRooks[snap.myColor] ? 'Connected' : 'Split'}
                      </span>
                    </>
                  )}
                </div>
                {cfg.learningWeakestTarget && snap.positional.weakestTarget && (
                  <div class="cm-hint">
                    <b>Target {snap.positional.weakestTarget.square}:</b> {snap.positional.weakestTarget.reason}
                  </div>
                )}
                {cfg.learningPawnStormHooks && snap.positional.pawnStormHooks.summary && (
                  <div class="cm-hint">{snap.positional.pawnStormHooks.summary}</div>
                )}
              </div>
            )}

            {/* Opponent's Eyes Card */}
            {cfg.learningOpponentsEyes && (
              <div class="cm-tile cm-opp-eyes">
                <div class="cm-tile-label">
                  <span>Opponent&apos;s Eyes</span>
                  <span class="mono">
                    C:{snap.tactics.opponentsEyes.cct.checks} X:{snap.tactics.opponentsEyes.cct.captures} T:{snap.tactics.opponentsEyes.cct.threats}
                  </span>
                </div>
                <div class="cm-chip-wrap">
                  {snap.tactics.opponentsEyes.topActivePieces.map((p) => (
                    <span key={p.sq} class="cm-chip">
                      {p.role.toUpperCase()}@{p.sq} ({p.mobility})
                    </span>
                  ))}
                  {snap.tactics.opponentsEyes.mostUrgentTarget && (
                    <span class="cm-chip danger">
                      Eyes {snap.tactics.opponentsEyes.mostUrgentTarget.sq}: {snap.tactics.opponentsEyes.mostUrgentTarget.reason}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Rhythm, Resilience, Opening Tempo, Compensation, 3-Fold / 50-Move */}
            {(cfg.learningOpponentRhythm || cfg.learningResilienceStreak || cfg.learningOpeningTempo || cfg.learningMaterialCompensation || cfg.learningRepetitionFiftyMove) && (
              <div class="cm-tile">
                <div class="cm-chip-wrap">
                  {cfg.learningOpeningTempo && (
                    <span class="cm-chip">
                      Dev lead: {snap.coaching.openingTempo.devLead >= 0 ? `+${snap.coaching.openingTempo.devLead}` : snap.coaching.openingTempo.devLead}
                    </span>
                  )}
                  {cfg.learningResilienceStreak && snap.coaching.resilience.bounceBackStreak > 0 && (
                    <span class="cm-chip accent">
                      Streak: {snap.coaching.resilience.bounceBackStreak}
                    </span>
                  )}
                  {cfg.learningRepetitionFiftyMove && (
                    <span class="cm-chip">
                      Rep: {snap.coaching.repetitionFifty.occurrences}× · 50m: {Math.floor(snap.coaching.repetitionFifty.halfmoveClock / 2)}/50
                    </span>
                  )}
                </div>
                {cfg.learningOpponentRhythm && snap.coaching.opponentRhythm.cue && (
                  <div class="cm-hint">{snap.coaching.opponentRhythm.cue}</div>
                )}
                {cfg.learningMaterialCompensation && snap.coaching.materialCompensation.compensationMessage && (
                  <div class="cm-hint">{snap.coaching.materialCompensation.compensationMessage}</div>
                )}
                {cfg.learningOpeningTempo && snap.coaching.openingTempo.repeatedPieceWarning && (
                  <div class="cm-hint">{snap.coaching.openingTempo.repeatedPieceWarning}</div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Current-Game Mistake Feed */}
      <div class="cm-group">
        <div class="cm-row">
          <div class="cm-group-title">Current-Game Mistakes ({learning.mistakes.length})</div>
          <button
            type="button"
            class="cm-btn subtle"
            disabled={!state.fen}
            onClick={handleSaveCurrentLine}
          >
            Save Line
          </button>
        </div>
        {learning.mistakes.length === 0 ? (
          <div class="cm-hint">No mistakes recorded this game yet.</div>
        ) : (
          <div class="cm-mistake-list">
            {learning.mistakes.map((m) => (
              <div key={m.reviewId} class="cm-mistake-item">
                <div class="cm-mistake-info">
                  <span class={`cm-qc-badge qc-${m.classification}`}>
                    {QUALITY_BADGES[m.classification]}
                  </span>
                  <span>
                    <b>p{m.ply} {m.playedSan}</b> · {m.motif} (−{m.winProbLoss.toFixed(1)}%)
                  </span>
                </div>
                <button type="button" class="cm-btn subtle" onClick={() => handleMistakeRematch(m)}>
                  Rematch
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 5 Collapsible Settings Drawers (closed by default) */}
      <div class="cm-group">
        <div class="cm-group-title">Coach Settings</div>

        <Drawer id="hints" title="Hints, Review & Audio" openDrawer={openDrawer} onToggle={toggleDrawer}>
            <div class="cm-row">
              <label>Missed Move Display</label>
              <select
                class="cm-select"
                value={cfg.learningMissedMoveDisplay}
                onChange={(e) =>
                  update({ learningMissedMoveDisplay: (e.target as HTMLSelectElement).value as MissedMoveDisplay })
                }
              >
                <option value="hover_card">Hover Card</option>
                <option value="ghost_arrow">Ghost Arrow</option>
                <option value="text_only">Text Only</option>
              </select>
            </div>
            <div class="cm-row">
              <label>Hint Limit (0 = ∞)</label>
              <input
                class="cm-input"
                type="number"
                min={0}
                max={20}
                value={cfg.learningHintLimit}
                onChange={(e) => update({ learningHintLimit: Number((e.target as HTMLInputElement).value) })}
              />
            </div>
            <div class="cm-row">
              <label>Critical Gap (cp)</label>
              <input
                class="cm-input"
                type="number"
                min={50}
                max={500}
                step={10}
                value={cfg.learningCriticalGapCp}
                onChange={(e) => update({ learningCriticalGapCp: Number((e.target as HTMLInputElement).value) })}
              />
            </div>
            <ToggleRow label="Audio Cues" checked={cfg.learningAudioCues} onChange={(v) => update({ learningAudioCues: v })} />
            <div class="cm-row">
              <label>Audio Volume</label>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={cfg.learningAudioVolume}
                onChange={(e) => update({ learningAudioVolume: Number((e.target as HTMLInputElement).value) })}
              />
            </div>
            <ToggleRow
              label="Auto-relax on Analysis"
              checked={cfg.learningAutoRelaxAnalysis}
              onChange={(v) => update({ learningAutoRelaxAnalysis: v })}
            />
        </Drawer>

        <Drawer id="tactical" title="Tactical & Threat Overlays" openDrawer={openDrawer} onToggle={toggleDrawer}>
            <ToggleRow label="Render Threats" checked={cfg.renderThreats} onChange={(v) => update({ renderThreats: v })} />
            <ToggleRow label="Board-Vision Motifs" checked={cfg.learningBoardVision} onChange={(v) => update({ learningBoardVision: v })} />
            <ToggleRow label="Square Control Heatmap" checked={cfg.learningControlHeatmap} onChange={(v) => update({ learningControlHeatmap: v })} />
            <ToggleRow label="Queen/King Taboo Squares" checked={cfg.learningTabooSquares} onChange={(v) => update({ learningTabooSquares: v })} />
            <ToggleRow label="Destination SEE Coloring" checked={cfg.learningDestinationSee} onChange={(v) => update({ learningDestinationSee: v })} />
            <ToggleRow label="Piece-Hover Inspector" checked={cfg.learningHoverInspector} onChange={(v) => update({ learningHoverInspector: v })} />
            <ToggleRow label="Sole-Defender Warning" checked={cfg.learningSoleDefenderWarning} onChange={(v) => update({ learningSoleDefenderWarning: v })} />
            <ToggleRow label="Opponent Intent" checked={cfg.learningOpponentIntent} onChange={(v) => update({ learningOpponentIntent: v })} />
            <ToggleRow label="Overloaded Defenders & Alignments" checked={cfg.learningOverloadAlignment} onChange={(v) => update({ learningOverloadAlignment: v })} />
            <ToggleRow label="Knight Fork-Magnets" checked={cfg.learningKnightForkMagnets} onChange={(v) => update({ learningKnightForkMagnets: v })} />
            <ToggleRow label="Safe-Retreat Piece-Trap Radar" checked={cfg.learningPieceTrapRadar} onChange={(v) => update({ learningPieceTrapRadar: v })} />
            <ToggleRow label="Batteries & Discovery Triggers" checked={cfg.learningBatteryDiscovery} onChange={(v) => update({ learningBatteryDiscovery: v })} />
            <ToggleRow label="Unresolved Tension & Safe Checks" checked={cfg.learningTensionSafeChecks} onChange={(v) => update({ learningTensionSafeChecks: v })} />
            <ToggleRow label="LPDO & Harmony" checked={cfg.learningLpdoHarmony} onChange={(v) => update({ learningLpdoHarmony: v })} />
            <ToggleRow label="Open Highways" checked={cfg.learningOpenHighways} onChange={(v) => update({ learningOpenHighways: v })} />
            <ToggleRow label="Checkmate Patterns" checked={cfg.learningCheckmatePatterns} onChange={(v) => update({ learningCheckmatePatterns: v })} />
            <ToggleRow label="Stalemate Guard" checked={cfg.learningStalemateGuard} onChange={(v) => update({ learningStalemateGuard: v })} />
        </Drawer>

        <Drawer id="positional" title="Positional & Endgame Overlays" openDrawer={openDrawer} onToggle={toggleDrawer}>
            <ToggleRow label="Positional & Endgame WDL Radar" checked={cfg.learningPositionalRadar} onChange={(v) => update({ learningPositionalRadar: v })} />
            <ToggleRow label="Endgame Geometry" checked={cfg.learningEndgameGeometry} onChange={(v) => update({ learningEndgameGeometry: v })} />
            <ToggleRow label="Theoretical Endgame Patterns" checked={cfg.learningTheoreticalEndgame} onChange={(v) => update({ learningTheoreticalEndgame: v })} />
            <ToggleRow label="Zugzwang Detector" checked={cfg.learningZugzwangDetector} onChange={(v) => update({ learningZugzwangDetector: v })} />
            <ToggleRow label="Passed-Pawn Blockade & Tarrasch" checked={cfg.learningTarraschBlockade} onChange={(v) => update({ learningTarraschBlockade: v })} />
            <ToggleRow label="Pawn-Majority & Promotion Race" checked={cfg.learningPawnMajorityRace} onChange={(v) => update({ learningPawnMajorityRace: v })} />
            <ToggleRow label="Sleeping Pieces" checked={cfg.learningSleepingPieces} onChange={(v) => update({ learningSleepingPieces: v })} />
            <ToggleRow label="Pawn Breaks" checked={cfg.learningPawnBreaks} onChange={(v) => update({ learningPawnBreaks: v })} />
            <ToggleRow label="Color-Complex Holes" checked={cfg.learningColorComplexHoles} onChange={(v) => update({ learningColorComplexHoles: v })} />
            <ToggleRow label="Weakest-Target Crosshair" checked={cfg.learningWeakestTarget} onChange={(v) => update({ learningWeakestTarget: v })} />
            <ToggleRow label="Pawn-Storm & Hooks" checked={cfg.learningPawnStormHooks} onChange={(v) => update({ learningPawnStormHooks: v })} />
        </Drawer>

        <Drawer id="strategic" title="Strategic Readouts & Compass" openDrawer={openDrawer} onToggle={toggleDrawer}>
            <ToggleRow label="Pawn-Structure Compass" checked={cfg.learningPawnStructureCompass} onChange={(v) => update({ learningPawnStructureCompass: v })} />
            <ToggleRow label="Imbalances & Trade Bias" checked={cfg.learningImbalanceStrip} onChange={(v) => update({ learningImbalanceStrip: v })} />
            <ToggleRow label="Asymmetric Material Card" checked={cfg.learningAsymmetricMaterial} onChange={(v) => update({ learningAsymmetricMaterial: v })} />
            <ToggleRow label="Good Knight vs. Bad Bishop" checked={cfg.learningMinorPieceMeter} onChange={(v) => update({ learningMinorPieceMeter: v })} />
            <ToggleRow label="Center Tug-of-War" checked={cfg.learningCenterTugOfWar} onChange={(v) => update({ learningCenterTugOfWar: v })} />
            <ToggleRow label="Space & Cramp Meter" checked={cfg.learningSpaceCrampMeter} onChange={(v) => update({ learningSpaceCrampMeter: v })} />
            <ToggleRow label="King-Zone & Back-Rank Meter" checked={cfg.learningKingZoneMeter} onChange={(v) => update({ learningKingZoneMeter: v })} />
            <ToggleRow label="Castling Coach" checked={cfg.learningCastlingCoach} onChange={(v) => update({ learningCastlingCoach: v })} />
            <ToggleRow label="Opening Status" checked={cfg.learningOpeningStatus} onChange={(v) => update({ learningOpeningStatus: v })} />
        </Drawer>

        <Drawer id="discipline" title="Clock, Tempo & Discipline" openDrawer={openDrawer} onToggle={toggleDrawer}>
            <ToggleRow label="CCT Counter" checked={cfg.learningCctCounter} onChange={(v) => update({ learningCctCounter: v })} />
            <ToggleRow label="Personalized Deja Vu Alert" checked={cfg.learningDejaVuAlert} onChange={(v) => update({ learningDejaVuAlert: v })} />
            <ToggleRow label="Opponent's Eyes Card" checked={cfg.learningOpponentsEyes} onChange={(v) => update({ learningOpponentsEyes: v })} />
            <ToggleRow label="Opponent Rhythm" checked={cfg.learningOpponentRhythm} onChange={(v) => update({ learningOpponentRhythm: v })} />
            <ToggleRow label="Time & Tilt Coach" checked={cfg.learningTimeTiltCoach} onChange={(v) => update({ learningTimeTiltCoach: v })} />
            <ToggleRow label="Resilience Streak" checked={cfg.learningResilienceStreak} onChange={(v) => update({ learningResilienceStreak: v })} />
            <ToggleRow label="Clock Pacing & Complexity" checked={cfg.learningClockPacingComplexity} onChange={(v) => update({ learningClockPacingComplexity: v })} />
            <ToggleRow label="Opening Tempo" checked={cfg.learningOpeningTempo} onChange={(v) => update({ learningOpeningTempo: v })} />
            <ToggleRow label="Material Compensation" checked={cfg.learningMaterialCompensation} onChange={(v) => update({ learningMaterialCompensation: v })} />
            <ToggleRow label="3-Fold & 50-Move Tracker" checked={cfg.learningRepetitionFiftyMove} onChange={(v) => update({ learningRepetitionFiftyMove: v })} />
            <ToggleRow label="Tunnel-Vision Breaker" checked={cfg.learningTunnelVision} onChange={(v) => update({ learningTunnelVision: v })} />
            <ToggleRow label="Live Coordinate Fluency" checked={cfg.learningCoordinateTrainer} onChange={(v) => update({ learningCoordinateTrainer: v })} />
        </Drawer>
      </div>

      {/* 20-Game Session Trend Card */}
      <div class="cm-group">
        <div class="cm-row">
          <div class="cm-group-title">20-Game Session Trend</div>
          <button
            type="button"
            class="cm-btn subtle danger-text"
            onClick={() => onCommand({ type: 'CLEAR_LEARNING_DATA', scope: 'history' })}
          >
            Clear History
          </button>
        </div>
        <div class="cm-trend-grid">
          <div class="cm-trend-stat">
            <span class="cm-trend-label">Games</span>
            <span class="cm-trend-value">{sessionSummary?.totalGames ?? learning.sessionHistory.length}</span>
          </div>
          <div class="cm-trend-stat">
            <span class="cm-trend-label">Avg Est. Acc.</span>
            <span class="cm-trend-value">
              {sessionSummary?.avgAccuracyPct !== null && sessionSummary?.avgAccuracyPct !== undefined
                ? `${sessionSummary.avgAccuracyPct.toFixed(1)}%`
                : '—'}
            </span>
          </div>
          <div class="cm-trend-stat">
            <span class="cm-trend-label">Delta</span>
            <span class="cm-trend-value">
              {sessionSummary?.recentDeltaPct !== null && sessionSummary?.recentDeltaPct !== undefined
                ? `${sessionSummary.recentDeltaPct >= 0 ? '+' : ''}${sessionSummary.recentDeltaPct.toFixed(1)}%`
                : '—'}
            </span>
          </div>
          <div class="cm-trend-stat">
            <span class="cm-trend-label">Top Motif</span>
            <span class="cm-trend-value">
              {sessionSummary?.topMotif
                ? `${sessionSummary.topMotif} (${sessionSummary.topMotifPct ?? 0}%)`
                : '—'}
            </span>
          </div>
        </div>
      </div>
    </>
  );
}
