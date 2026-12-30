import extensionPackage from '../../package.json';
import { EngineResources } from './EngineResources';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  TIME_CONTROL_PROFILES,
  formatScore,
  type BackendPreference,
  type CratemateConfig,
  type PlayingAs,
  type PremoveModeKind,
  type PuzzleTimeMode,
  type StrategyKind,
  type UiMode,
} from '@cratemate/shared';
import type { EngineBackend, SharedState, UiCommand } from './messages';
import { EvalBar } from './EvalBar';
import { LiveCoachStrip, type DrillLaunchRequest } from './LiveCoachStrip';
import { LearnTab } from './LearnTab';
import { DrillsTab } from './DrillsTab';

export type TabId = 'learn' | 'drills' | 'engines' | 'play' | 'visuals' | 'puzzles' | 'arena';

const LEARNING_TABS: TabId[] = ['learn', 'drills', 'engines', 'visuals'];
const NORMAL_TABS: TabId[] = ['engines', 'play', 'visuals', 'puzzles', 'arena'];

const TAB_LABELS: Record<TabId, string> = {
  learn: 'Learn',
  drills: 'Drills',
  engines: 'Engines',
  play: 'Play',
  visuals: 'Visuals',
  puzzles: 'Puzzles',
  arena: 'Arena',
};

export function getVisibleTabs(learningMode: boolean): TabId[] {
  return learningMode ? [...LEARNING_TABS] : [...NORMAL_TABS];
}

export function resolveActiveTab(currentTab: TabId, learningMode: boolean): TabId {
  const visible = getVisibleTabs(learningMode);
  if (visible.includes(currentTab)) return currentTab;
  return learningMode ? 'learn' : 'engines';
}

export function shouldMaskLiveLines(state: Pick<SharedState, 'learning'>): boolean {
  return state.learning.effectiveMode.maskSolutions && state.learning.hintStep < 3;
}

interface Props {
  state: SharedState;
  variant: 'hud' | 'sidepanel';
  onCommand: (cmd: UiCommand) => void;
  onHudDragStart?: (event: PointerEvent) => void;
  onResetHudPosition?: () => void;
}

const DRAWFISH_LABEL = 'Drawfish (Stalemate=Win)';
const isMaia3 = (id: string) => id.startsWith('maia3-');
const FALLBACK_ENGINES = [
  { id: 'stockfish', name: 'Stockfish', exists: true },
  { id: 'drawfish', name: 'Drawfish', exists: true },
  { id: 'maia3-5m', name: 'Maia-3 (5M)', exists: true },
  { id: 'maia3-23m', name: 'Maia-3 (23M)', exists: true },
  { id: 'maia3-79m', name: 'Maia-3 (79M)', exists: true },
];

const STRATEGY_OPTIONS: Array<{ value: StrategyKind; label: string }> = [
  { value: 'best', label: 'Best (Full Strength)' },
  { value: 'elo_capped', label: 'Elo-Capped (UCI_Elo / Maia-3)' },
  { value: 'worstfish', label: 'WorstFish (MultiPV Worst)' },
  { value: 'equalizer', label: 'Equalizer (~0.00)' },
  { value: 'humanized_top_n', label: 'Humanized Top-N' },
  { value: 'cccp', label: 'CCCP (Tom7)' },
  { value: 'random', label: 'Random Legal' },
];

export function formatPremoveStatus(state: SharedState): string {
  switch (state.premoveReason) {
    case 'forced_single_reply':
      return 'approved — forced reply';
    case 'safe_unique_legality':
      return 'approved — unique legal reply';
    case 'safe_unique_or_mate':
      return 'approved — unique or checkmate';
    case 'aggressive_gap_met':
    case 'aggressive_always':
      return 'approved — ponder gap met';
    case 'bullet_shared_reply':
      return 'approved — same reply in both predicted lines';
    case 'ambiguous_premove_branch':
      return 'denied — multiple opponent replies keep move legal';
    case 'aggressive_gap_too_small':
      return 'denied — PV gap below threshold';
    case 'bridge_required':
      return 'inactive — requires Rust bridge';
    case 'playing_as_both':
      return 'inactive — set Playing As ≠ Both';
    case 'live_board_only':
      return 'inactive — live playing board only';
    case 'legit_mode':
      return 'inactive — legit mode active';
    case 'waiting_opponent_turn':
      return 'ready — waiting for opponent turn';
    case 'pondering':
      return 'pondering opponent reply...';
    case 'pondering_untimed_safe':
      return 'pondering (untimed: Low-Time stays Safe)';
    case 'preview':
      return 'preview (evaluating safety...)';
    default:
      if (state.premoveReason) return state.premoveReason;
      if (state.premoveApproved) return 'approved';
      if (state.ponderReply) return 'preview (evaluating safety...)';
      return 'waiting for game';
  }
}

export function CratemateBrand({ backend }: { backend: EngineBackend }) {
  const backendLabel =
    backend === 'rust' ? 'Rust Bridge' : backend === 'wasm' ? 'WASM Fallback' : 'Offline';

  return (
    <div class="cm-brand">
      <span class={`cm-dot ${backend}`} />
      <span>cratemate</span>
      <span class={`cm-badge ${backend}`}>{backendLabel}</span>
    </div>
  );
}

export function App({ state, variant, onCommand, onHudDragStart, onResetHudPosition }: Props) {
  const cfg = state.config;
  const [tab, setTab] = useState<TabId>(() => (cfg.learningMode ? 'learn' : 'engines'));
  const prevLearningMode = useRef(cfg.learningMode);
  const update = (patch: Partial<CratemateConfig>) => onCommand({ type: 'UPDATE_CONFIG', patch });

  useEffect(() => {
    const wasLearning = prevLearningMode.current;
    prevLearningMode.current = cfg.learningMode;
    if (!wasLearning && cfg.learningMode) {
      setTab('learn');
    } else if (wasLearning && !cfg.learningMode) {
      setTab((cur) => resolveActiveTab(cur, false));
    }
  }, [cfg.learningMode]);

  const handleLaunchDrill = (req: DrillLaunchRequest) => {
    onCommand({ type: 'START_EXERCISE', ...req });
    setTab('drills');
  };

  if (variant === 'hud' && cfg.hudCollapsed) {
    return (
      <button
        class="cm-pill-btn"
        onClick={() => update({ hudCollapsed: false })}
        title="Expand Cratemate (Alt+K)"
      >
        <span class={`cm-dot ${state.backend}`} />
        <span>cratemate</span>
        <span style={{ color: '#86efac' }}>{formatScore(state.primaryScore ?? undefined)}</span>
      </button>
    );
  }

  const visibleTabs = getVisibleTabs(cfg.learningMode);
  const activeTab = resolveActiveTab(tab, cfg.learningMode);
  const maskLiveLines = shouldMaskLiveLines(state);
  const hudExpandedClass =
    variant === 'hud' && cfg.learningHudExpandedForDrills && activeTab === 'drills'
      ? ' expanded-drill'
      : '';

  const recommendedProfile = TIME_CONTROL_PROFILES[state.timeControl];
  const isRecommendedDelay =
    cfg.autoMoveMinMs === recommendedProfile.autoMoveMinMs &&
    cfg.autoMoveMaxMs === recommendedProfile.autoMoveMaxMs;
  const premoveStatus = formatPremoveStatus(state);
  const premoveStatusColor = state.premoveApproved
    ? '#86efac'
    : state.premoveReason === null ||
        state.premoveReason === 'waiting_opponent_turn' ||
        state.premoveReason === 'pondering' ||
        state.premoveReason === 'pondering_untimed_safe' ||
        state.premoveReason === 'preview'
      ? '#98a2b3'
      : '#fcd34d';

  return (
    <div class={`cm-panel ${variant}${hudExpandedClass}`}>
      <div class={`cm-header ${variant === 'hud' ? 'cm-hud-drag-handle' : ''}`} onPointerDown={variant === 'hud' ? onHudDragStart : undefined}>
        <CratemateBrand backend={state.backend} />
        <div style={{ display: 'flex', gap: '4px' }}>
          <button
            class={`cm-icon-btn ${cfg.learningMode ? 'active' : ''}`}
            onClick={() => onCommand({ type: 'TOGGLE_LEARNING' })}
            title="Toggle Learning Mode (Alt+L)"
          >
            Learn
          </button>
          <button
            class={`cm-icon-btn ${cfg.legitMode ? 'active' : 'danger'}`}
            onClick={() => onCommand({ type: cfg.legitMode ? 'EXIT_LEGIT' : 'PANIC' })}
            title="Panic / Legit Mode (Alt+Shift+P)"
          >
            {cfg.legitMode ? 'Legit' : 'Panic'}
          </button>
          {variant === 'hud' && (
            <>
              <button class="cm-icon-btn" onClick={onResetHudPosition} title="Reset HUD position">↺</button>
            <button
              class="cm-icon-btn"
              onClick={() => update({ hudCollapsed: true })}
              title="Collapse HUD (Alt+K)"
            >
              –
            </button>
            </>
          )}
        </div>
      </div>

      {variant === 'sidepanel' && cfg.evalBarEnabled && (
        <div class="cm-sidepanel-eval-sticky">
          <EvalBar score={state.primaryScore} turn={state.turn} orientation="horizontal" />
        </div>
      )}

      {cfg.learningMode && !cfg.legitMode && (
        <LiveCoachStrip state={state} onCommand={onCommand} onLaunchDrill={handleLaunchDrill} />
      )}

      {state.connectedTabs.length > 1 && (
        <div
          class="cm-row"
          style={{ padding: '5px 10px', background: '#151921', borderBottom: '1px solid #2e3543' }}
        >
          <span style={{ fontSize: '10.5px', color: '#98a2b3' }}>Active Tab</span>
          <select
            class="cm-select"
            value={state.pinnedTabId ?? 'auto'}
            onChange={(e) => {
              const v = (e.target as HTMLSelectElement).value;
              onCommand({ type: 'PIN_TAB', tabId: v === 'auto' ? null : Number(v) });
            }}
          >
            <option value="auto">Auto (Focused)</option>
            {state.connectedTabs.map((t) => (
              <option key={t.tabId} value={t.tabId}>
                Pin #{t.tabId}: {t.title.slice(0, 18)}
              </option>
            ))}
          </select>
        </div>
      )}

      <div class="cm-tabs">
        {visibleTabs.map((id) => (
          <button
            key={id}
            class={`cm-tab ${activeTab === id ? 'active' : ''}`}
            onClick={() => setTab(id)}
          >
            {TAB_LABELS[id]}
          </button>
        ))}
      </div>

      <div class="cm-body">
        {activeTab === 'learn' && (
          <LearnTab state={state} onCommand={onCommand} onLaunchDrill={handleLaunchDrill} />
        )}

        {activeTab === 'drills' && (
          <DrillsTab state={state} variant={variant} onCommand={onCommand} />
        )}

        {activeTab === 'engines' && (
          <>
            <div class="cm-group">
              <div class="cm-group-title">Primary Engine & Strategy</div>
              <div class="cm-row">
                <label>Backend</label>
                <select
                  class="cm-select"
                  value={cfg.backendPreference ?? 'auto'}
                  onChange={(e) =>
                    update({
                      backendPreference: (e.target as HTMLSelectElement).value as BackendPreference,
                    })
                  }
                >
                  <option value="auto">Auto (Rust → WASM)</option>
                  <option value="rust">Rust Bridge Only</option>
                  <option value="wasm">WASM Fallback (Forced)</option>
                </select>
              </div>
              <div class="cm-row">
                <label>Engine</label>
                <select
                  class="cm-select"
                  value={cfg.primaryEngineId}
                  onChange={(e) => update({ primaryEngineId: (e.target as HTMLSelectElement).value })}
                >
                  {(state.engines.length > 0 ? state.engines : FALLBACK_ENGINES                  ).map((eng) => (
                    <option key={eng.id} value={eng.id}>
                      {eng.id === 'drawfish' ? DRAWFISH_LABEL : eng.name}
                      {eng.exists ? '' : ' (missing)'}
                    </option>
                  ))}
                </select>
              </div>
              <div class="cm-row">
                <label>Strategy</label>
                <select
                  class="cm-select"
                  value={cfg.strategy}
                  onChange={(e) =>
                    update({ strategy: (e.target as HTMLSelectElement).value as StrategyKind })
                  }
                >
                  {STRATEGY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div class="cm-row">
                <label>Playing As</label>
                <select
                  class="cm-select"
                  value={cfg.playingAs}
                  onChange={(e) =>
                    update({ playingAs: (e.target as HTMLSelectElement).value as PlayingAs })
                  }
                >
                  <option value="auto">Auto</option>
                  <option value="white">White</option>
                  <option value="black">Black</option>
                  <option value="both">Both</option>
                </select>
              </div>

              {cfg.strategy === 'elo_capped' && (
                <div class="cm-row">
                  <label>{isMaia3(cfg.primaryEngineId) ? 'Target Elo (Maia-3)' : 'Target Elo'}</label>
                  <input
                    class="cm-input"
                    type="number"
                    min={isMaia3(cfg.primaryEngineId) ? 600 : 1320}
                    max={isMaia3(cfg.primaryEngineId) ? 2600 : 3190}
                    step={50}
                    value={cfg.eloCap}
                    onChange={(e) => update({ eloCap: Number((e.target as HTMLInputElement).value) })}
                  />
                </div>
              )}

              {cfg.strategy === 'humanized_top_n' && (
                <>
                  <div class="cm-row">
                    <label>Top N</label>
                    <input
                      class="cm-input"
                      type="number"
                      min={2}
                      max={10}
                      value={cfg.humanizedTopN}
                      onChange={(e) =>
                        update({ humanizedTopN: Number((e.target as HTMLInputElement).value) })
                      }
                    />
                  </div>
                  <div class="cm-row">
                    <label>Max Loss (cp)</label>
                    <input
                      class="cm-input"
                      type="number"
                      min={10}
                      max={500}
                      step={10}
                      value={cfg.humanizedThresholdCp}
                      onChange={(e) =>
                        update({ humanizedThresholdCp: Number((e.target as HTMLInputElement).value) })
                      }
                    />
                  </div>
                </>
              )}

              {cfg.strategy === 'worstfish' && (
                <div class="cm-row">
                  <label>ms / legal move</label>
                  <input
                    class="cm-input"
                    type="number"
                    min={20}
                    max={500}
                    step={10}
                    value={cfg.worstfishPerMoveMs}
                    onChange={(e) =>
                      update({ worstfishPerMoveMs: Number((e.target as HTMLInputElement).value) })
                    }
                  />
                </div>
              )}

              <div class="cm-row">
                <label>Continuous Analysis</label>
                <input
                  type="checkbox"
                  checked={cfg.continuousAnalysis}
                  onChange={(e) =>
                    update({ continuousAnalysis: (e.target as HTMLInputElement).checked })
                  }
                />
              </div>
              <div
                class="cm-row"
                title="Query local Polyglot (.bin) opening book via Rust bridge before searching."
              >
                <label>Polyglot Book {state.hasBook ? '(loaded)' : '(none)'}</label>
                <input
                  type="checkbox"
                  checked={cfg.useBook}
                  onChange={(e) => update({ useBook: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div
                class="cm-row"
                title="Probe local Syzygy endgame tablebases (WDL/DTZ) via Rust bridge for exact endgame moves."
              >
                <label>Syzygy TB {state.hasSyzygy ? '(loaded)' : '(none)'}</label>
                <input
                  type="checkbox"
                  checked={cfg.useSyzygy}
                  onChange={(e) => update({ useSyzygy: (e.target as HTMLInputElement).checked })}
                />
              </div>
              {(!state.hasBook || !state.hasSyzygy) && (
                <div class="cm-hint">
                  {state.backend !== 'rust'
                    ? 'Book & Syzygy require Rust Bridge (unavailable in WASM).'
                    : 'Run "cratemate setup --if-missing" and restart bridge, or set paths in engines.toml.'}
                </div>
              )}
              <div class="cm-row">
                <label>WASM Fallback</label>
                <input
                  type="checkbox"
                  checked={cfg.wasmFallbackEnabled}
                  onChange={(e) =>
                    update({ wasmFallbackEnabled: (e.target as HTMLInputElement).checked })
                  }
                />
              </div>
            </div>

            <EngineResources state={state} update={update} />

            <div class="cm-group">
              <div class="cm-group-title">
                Live Lines ({state.timeControl.toUpperCase()})
              </div>
              <div class="cm-pv">
                {maskLiveLines ? (
                  <div class="cm-hint" style={{ marginTop: 0 }}>
                    Move lines hidden in Learning Mode — press Alt+H for a progressive hint
                  </div>
                ) : state.primaryPvs.length === 0 ? (
                  <div style={{ color: '#98a2b3' }}>
                    {state.primaryMove ? `Best move: ${state.primaryMove}` : 'Waiting for position...'}
                  </div>
                ) : (
                  state.primaryPvs.slice(0, 4).map((line) => (
                    <div key={line.multipv} class="cm-pv-row">
                      <span class="cm-pv-score">{formatScore(line.score)}</span>
                      <span style={{ color: '#98a2b3' }}>d{line.depth}</span>
                      <span class="cm-pv-line">{line.pv.slice(0, 6).join(' ')}</span>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div class="cm-group">
              <div class="cm-group-title">Bridge Connection</div>
              <div class="cm-row">
                <label>WS URL</label>
                <input
                  class="cm-input"
                  type="text"
                  value={cfg.bridgeUrl}
                  onChange={(e) => update({ bridgeUrl: (e.target as HTMLInputElement).value })}
                />
              </div>
              <div class="cm-row">
                <label>Auth Token</label>
                <input
                  class="cm-input"
                  type="password"
                  placeholder="optional"
                  value={cfg.bridgeAuthToken}
                  onChange={(e) => update({ bridgeAuthToken: (e.target as HTMLInputElement).value })}
                />
              </div>
            </div>
          </>
        )}

        {activeTab === 'play' && (
          <>
            <div class="cm-group">
              <div class="cm-group-title">Humanized Automove</div>
              <div class="cm-row">
                <label>Enable Automove</label>
                <input
                  type="checkbox"
                  checked={cfg.autoMove}
                  onChange={(e) => update({ autoMove: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div class="cm-row">
                <label>Min Delay (ms)</label>
                <input
                  class="cm-input"
                  type="number"
                  min={0}
                  max={10000}
                  step={50}
                  value={cfg.autoMoveMinMs}
                  onChange={(e) => update({ autoMoveMinMs: Number((e.target as HTMLInputElement).value) })}
                />
              </div>
              <div class="cm-row">
                <label>Max Delay (ms)</label>
                <input
                  class="cm-input"
                  type="number"
                  min={0}
                  max={20000}
                  step={50}
                  value={cfg.autoMoveMaxMs}
                  onChange={(e) => update({ autoMoveMaxMs: Number((e.target as HTMLInputElement).value) })}
                />
              </div>
              <button
                class="cm-btn subtle"
                disabled={isRecommendedDelay}
                title="Sets balanced human-like Min/Max delay defaults for the active time control."
                onClick={() =>
                  update({
                    autoMoveMinMs: recommendedProfile.autoMoveMinMs,
                    autoMoveMaxMs: recommendedProfile.autoMoveMaxMs,
                  })
                }
              >
                Reset Recommended ({recommendedProfile.label}: {recommendedProfile.autoMoveMinMs}–
                {recommendedProfile.autoMoveMaxMs}ms)
              </button>
              <div
                class="cm-row"
                title="Reduces search movetime and automove delay during the first 12 plies (6 full moves)."
              >
                <label>Opening Speedup</label>
                <input
                  type="checkbox"
                  checked={cfg.autoMoveOpeningSpeedup}
                  onChange={(e) =>
                    update({ autoMoveOpeningSpeedup: (e.target as HTMLInputElement).checked })
                  }
                />
              </div>
              <div class="cm-hint">Faster search &amp; delay for first 12 plies (6 full moves).</div>
              <div
                class="cm-row"
                title="Scales automove delay and search time by legal move count: forced positions move faster, complex positions take slightly longer."
              >
                <label>Complexity Scaling</label>
                <input
                  type="checkbox"
                  checked={cfg.autoMoveComplexityScaling}
                  onChange={(e) =>
                    update({ autoMoveComplexityScaling: (e.target as HTMLInputElement).checked })
                  }
                />
              </div>
              <div class="cm-hint">≤3 legal moves: 0.45× faster; &gt;35 moves: 1.2× slower.</div>
            </div>

            <div class="cm-group">
              <div class="cm-group-title">Automatic Premove & Ponder</div>
              <div class="cm-row">
                <label>Ponder Preview Arrow</label>
                <input
                  type="checkbox"
                  checked={cfg.ponderPreview}
                  onChange={(e) => update({ ponderPreview: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div class="cm-row">
                <label>Premove Mode</label>
                <select
                  class="cm-select"
                  value={cfg.premoveMode}
                  onChange={(e) =>
                    update({ premoveMode: (e.target as HTMLSelectElement).value as PremoveModeKind })
                  }
                >
                  <option value="off">Off</option>
                  <option value="safe">Safe (Strict Unique)</option>
                  <option value="aggressive">Aggressive (Ponder)</option>
                  <option value="low_time">Low-Time Auto</option>
                </select>
              </div>
              {(cfg.premoveMode === 'aggressive' || cfg.premoveMode === 'low_time') && (
                <div class="cm-row">
                  <label>Min PV Gap (cp)</label>
                  <input
                    class="cm-input"
                    type="number"
                    min={0}
                    max={500}
                    step={20}
                    value={cfg.premoveMinGapCp}
                    onChange={(e) =>
                      update({ premoveMinGapCp: Number((e.target as HTMLInputElement).value) })
                    }
                  />
                </div>
              )}
              {cfg.premoveMode === 'low_time' && (
                <div class="cm-row">
                  <label>Clock Threshold (ms)</label>
                  <input
                    class="cm-input"
                    type="number"
                    min={1000}
                    max={60000}
                    step={1000}
                    value={cfg.premoveLowTimeMs}
                    onChange={(e) =>
                      update({ premoveLowTimeMs: Number((e.target as HTMLInputElement).value) })
                    }
                  />
                </div>
              )}
              {cfg.premoveMode === 'low_time' && cfg.primaryEngineId === 'drawfish' && cfg.strategy === 'best' && (
                <div class="cm-hint">
                  In bullet, can queue a reply earlier if both predicted lines share it, you have under 20 seconds,
                  and you trail on the clock.
                </div>
              )}
              {(cfg.premoveMode !== 'off' || (cfg.ponderPreview && state.ponderReply)) && (
                <div style={{ fontSize: '11px', color: premoveStatusColor }}>
                  {state.ponderReply ? (
                    <>
                      Premove: <b>{state.ponderReply}</b> ({premoveStatus})
                    </>
                  ) : (
                    <>Premove: {premoveStatus}</>
                  )}
                </div>
              )}
              {cfg.premoveMode !== 'off' && (
                <div class="cm-hint">
                  Ensure Chess.com Live Settings → &quot;Enable Premoves&quot; is on.
                </div>
              )}
            </div>

            <div class="cm-group">
              <div class="cm-group-title">Profiles & Queue</div>
              <div class="cm-row">
                <label>Auto Time-Control Profile</label>
                <input
                  type="checkbox"
                  checked={cfg.profileAutoDetect}
                  onChange={(e) =>
                    update({ profileAutoDetect: (e.target as HTMLInputElement).checked })
                  }
                />
              </div>
              <div class="cm-row">
                <label>Auto Next Game</label>
                <input
                  type="checkbox"
                  checked={cfg.autoQueue}
                  onChange={(e) => update({ autoQueue: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div class="cm-row">
                <label for="cm-auto-queue-delay">Queue delay (seconds)</label>
                <input
                  id="cm-auto-queue-delay"
                  class="cm-input"
                  type="number"
                  min={0}
                  max={60}
                  step={1}
                  value={cfg.autoQueueDelaySeconds}
                  onChange={(e) => update({ autoQueueDelaySeconds: Math.max(0, Math.min(60, Number((e.target as HTMLInputElement).value) || 0)) })}
                />
              </div>
            </div>
          </>
        )}

        {activeTab === 'visuals' && (
          <>
            <div class="cm-group">
              <div class="cm-group-title">Interface</div>
              <div class="cm-row">
                <label for="cm-ui-mode">UI Mode</label>
                <select
                  class="cm-select"
                  id="cm-ui-mode"
                  value={cfg.uiMode}
                  onChange={(e) => {
                    const uiMode = e.currentTarget.value as UiMode;
                    if (uiMode === 'hud') {
                      update({ uiMode, hudVisible: true, hudCollapsed: false });
                    } else {
                      update({ uiMode });
                    }
                  }}
                >
                  <option value="hud">Floating HUD (Chess.com)</option>
                  <option value="sidepanel">Side Panel (Sidebar)</option>
                </select>
              </div>
              <div class="cm-hint">
                {cfg.uiMode === 'hud'
                  ? 'Hides controls in the side panel. Open the side panel anytime to switch back.'
                  : 'Hides the floating HUD and eval bar on Chess.com.'}
              </div>
            </div>
            <div class="cm-group">
              <div class="cm-group-title">Board Overlays</div>
              <div class="cm-row">
                <label>Evaluation Bar</label>
                <input
                  type="checkbox"
                  checked={cfg.evalBarEnabled}
                  onChange={(e) => update({ evalBarEnabled: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div class="cm-row">
                <label>Multi-PV Arrows</label>
                <input
                  class="cm-input"
                  type="number"
                  min={0}
                  max={5}
                  value={cfg.multiPvArrows}
                  onChange={(e) => update({ multiPvArrows: Number((e.target as HTMLInputElement).value) })}
                />
              </div>
              <div class="cm-row">
                <label>Move Quality Badges</label>
                <input
                  type="checkbox"
                  checked={cfg.moveQualityBadges}
                  onChange={(e) =>
                    update({ moveQualityBadges: (e.target as HTMLInputElement).checked })
                  }
                />
              </div>
              <div class="cm-row">
                <label>Primary / Arena Color</label>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <input
                    class="cm-input"
                    type="color"
                    value={cfg.primaryArrowColor}
                    onChange={(e) =>
                      update({ primaryArrowColor: (e.target as HTMLInputElement).value })
                    }
                  />
                  <input
                    class="cm-input"
                    type="color"
                    value={cfg.arenaArrowColor}
                    onChange={(e) =>
                      update({ arenaArrowColor: (e.target as HTMLInputElement).value })
                    }
                  />
                </div>
              </div>
              <div class="cm-row">
                <label>Ponder / Book Color</label>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <input
                    class="cm-input"
                    type="color"
                    value={cfg.ponderArrowColor}
                    onChange={(e) =>
                      update({ ponderArrowColor: (e.target as HTMLInputElement).value })
                    }
                  />
                  <input
                    class="cm-input"
                    type="color"
                    value={cfg.bookArrowColor}
                    onChange={(e) =>
                      update({ bookArrowColor: (e.target as HTMLInputElement).value })
                    }
                  />
                </div>
              </div>
              <button class="cm-btn" onClick={() => onCommand({ type: 'CLEAR_OVERLAY' })}>
                Clear Arrows (Alt+X)
              </button>
            </div>

            <div class="cm-group">
              <div class="cm-group-title">Render Threats</div>
              <div class="cm-row">
                <label>Enable Threats</label>
                <input
                  type="checkbox"
                  checked={cfg.renderThreats}
                  onChange={(e) => update({ renderThreats: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div class="cm-row">
                <label>Pin / Mate</label>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <input
                    class="cm-input"
                    type="color"
                    value={cfg.threatPinColor}
                    onChange={(e) => update({ threatPinColor: (e.target as HTMLInputElement).value })}
                  />
                  <input
                    class="cm-input"
                    type="color"
                    value={cfg.threatMateColor}
                    onChange={(e) => update({ threatMateColor: (e.target as HTMLInputElement).value })}
                  />
                </div>
              </div>
              <div class="cm-row">
                <label>Undefended / Underdef.</label>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <input
                    class="cm-input"
                    type="color"
                    value={cfg.threatUndefendedColor}
                    onChange={(e) =>
                      update({ threatUndefendedColor: (e.target as HTMLInputElement).value })
                    }
                  />
                  <input
                    class="cm-input"
                    type="color"
                    value={cfg.threatUnderdefendedColor}
                    onChange={(e) =>
                      update({ threatUnderdefendedColor: (e.target as HTMLInputElement).value })
                    }
                  />
                </div>
              </div>
            </div>
          </>
        )}

        {activeTab === 'puzzles' && (
          <>
            <div class="cm-group">
              <div class="cm-group-title">Puzzle Solver</div>
              <div class="cm-row">
                <label>Auto-Solve Puzzles</label>
                <input
                  type="checkbox"
                  checked={cfg.puzzleMode}
                  onChange={(e) => update({ puzzleMode: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div class="cm-row">
                <label>Use RPC API Mode</label>
                <input
                  type="checkbox"
                  checked={cfg.puzzleApiMode}
                  onChange={(e) => update({ puzzleApiMode: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div class="cm-row">
                <label>API Time Mode</label>
                <select
                  class="cm-select"
                  value={cfg.puzzleTimeMode}
                  onChange={(e) =>
                    update({ puzzleTimeMode: (e.target as HTMLSelectElement).value as PuzzleTimeMode })
                  }
                >
                  <option value="legit">Legit (15–45s)</option>
                  <option value="hour">Hour (60–90m)</option>
                  <option value="zero">Zero (&lt;0.4s)</option>
                </select>
              </div>
            </div>

            <div class="cm-group">
              <div class="cm-group-title">Bot Exploits (/play/computer)</div>
              <button
                class="cm-btn primary"
                onClick={() => onCommand({ type: 'EXPLOIT', action: 'scholars_mate' })}
              >
                Force Bot Scholar&apos;s Mate
              </button>
              <button
                class="cm-btn"
                onClick={() => onCommand({ type: 'EXPLOIT', action: 'force_draw' })}
              >
                Force Draw Against Bot
              </button>
            </div>
          </>
        )}

        {activeTab === 'arena' && (
          <>
            <div class="cm-group">
              <div class="cm-group-title">Multi-Engine Arena Comparison</div>
              <div class="cm-row">
                <label>Enable Arena Engine</label>
                <input
                  type="checkbox"
                  checked={cfg.arenaEnabled}
                  onChange={(e) => update({ arenaEnabled: (e.target as HTMLInputElement).checked })}
                />
              </div>
              <div class="cm-row">
                <label>Arena Engine</label>
                <select
                  class="cm-select"
                  value={cfg.arenaEngineId}
                  onChange={(e) => update({ arenaEngineId: (e.target as HTMLSelectElement).value })}
                >
                  {(state.engines.length > 0 ? state.engines : FALLBACK_ENGINES).map((eng) => (
                    <option key={eng.id} value={eng.id}>
                      {eng.id === 'drawfish' ? DRAWFISH_LABEL : eng.name}
                      {eng.exists ? '' : ' (missing)'}
                    </option>
                  ))}
                </select>
              </div>
              <div class="cm-row">
                <label>Arena Strategy</label>
                <select
                  class="cm-select"
                  value={cfg.arenaStrategy}
                  onChange={(e) =>
                    update({ arenaStrategy: (e.target as HTMLSelectElement).value as StrategyKind })
                  }
                >
                  {STRATEGY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div class="cm-row" style={{ fontSize: '11px' }}>
                <span style={{ color: '#86efac' }}>Primary: {state.primaryMove ?? '—'}</span>
                <span style={{ color: '#d8b4fe' }}>
                  Arena: {state.arenaMove ?? '—'} ({formatScore(state.arenaScore ?? undefined)})
                </span>
              </div>
            </div>

            <div class="cm-group">
              <div class="cm-group-title">Console Logs</div>
              <div class="cm-logs">
                {state.logs.length === 0 ? (
                  <span style={{ color: '#6b7280' }}>No log entries yet.</span>
                ) : (
                  state.logs.slice(-40).map((entry, idx) => (
                    <div
                      key={`${entry.ts}-${idx}`}
                      class={
                        entry.level === 'error'
                          ? 'cm-log-error'
                          : entry.level === 'warn'
                            ? 'cm-log-warn'
                            : ''
                      }
                    >
                      {entry.message}
                    </div>
                  ))
                )}
              </div>
              <button class="cm-btn" onClick={() => onCommand({ type: 'REFRESH_BOARD' })}>
                Force Refresh (Alt+R)
              </button>
            </div>
          </>
        )}
      </div>

      <div class="cm-footer">
        <span>
          {variant === 'sidepanel'
            ? 'Learn: Alt+L • Hint: Alt+H • Panic: Alt+Shift+P'
            : 'HUD: Alt+K • Learn: Alt+L • Hint: Alt+H'}
        </span>
        <span>v{extensionPackage.version}</span>
      </div>
    </div>
  );
}
