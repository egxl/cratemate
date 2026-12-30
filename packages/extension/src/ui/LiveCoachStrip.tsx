import type {
  CratemateConfig,
  ExerciseKind,
  HintStepResult,
  MissedMoveDisplay,
  PositionRef,
  QualityClass,
} from '@cratemate/shared';
import type { SharedState, UiCommand } from './messages';

export const QUALITY_BADGES: Record<QualityClass, string> = {
  brilliant: '!!',
  great: '!',
  best: '★',
  excellent: '✓',
  good: '○',
  inaccuracy: '?!',
  mistake: '?',
  blunder: '??',
};

export interface ReviewPreviewBehavior {
  showBestText: boolean;
  allowHoverArrow: boolean;
  allowGhostArrow: boolean;
}

export function getReviewPreviewBehavior(displayMode: MissedMoveDisplay): ReviewPreviewBehavior {
  if (displayMode === 'text_only') {
    return { showBestText: true, allowHoverArrow: false, allowGhostArrow: false };
  }
  if (displayMode === 'ghost_arrow') {
    return { showBestText: true, allowHoverArrow: true, allowGhostArrow: true };
  }
  return { showBestText: true, allowHoverArrow: true, allowGhostArrow: false };
}

/** Strictly gate hint text to fields unlocked by the current step (0..3). */
export function formatHintReadout(hintData: HintStepResult, hintStep: 0 | 1 | 2 | 3): string | null {
  if (hintStep === 0 || !hintData) return null;
  if (hintStep === 1 || hintData.step === 1) {
    return `Piece: ${hintData.pieceName} (${hintData.fromSq})`;
  }
  if (hintStep === 2 || hintData.step === 2) {
    return `Piece: ${hintData.pieceName} (${hintData.fromSq}) • Reason: ${hintData.reasonTag}`;
  }
  return `Piece: ${hintData.pieceName} (${hintData.fromSq}) • Reason: ${hintData.reasonTag} • Best: ${hintData.bestSan}`;
}

export interface DrillLaunchRequest {
  kind: ExerciseKind;
  root?: PositionRef;
  reviewId?: string;
  cardId?: string;
}

interface Props {
  state: SharedState;
  onCommand: (cmd: UiCommand) => void;
  onLaunchDrill: (req: DrillLaunchRequest) => void;
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

export function LiveCoachStrip({ state, onCommand, onLaunchDrill }: Props) {
  const cfg: CratemateConfig = state.config;
  const learning = state.learning;
  const snap = learning.snapshot;
  const review = learning.lastPlayerMoveReview;
  const previewBehavior = getReviewPreviewBehavior(cfg.learningMissedMoveDisplay);

  const hintReadout = formatHintReadout(learning.hintData, learning.hintStep);
  const hintsRemaining =
    learning.hintLimit > 0 ? Math.max(0, learning.hintLimit - learning.hintsUsedThisGame) : null;
  const hintExhausted = hintsRemaining !== null && hintsRemaining <= 0 && learning.hintStep === 0;

  const wdl = snap?.positional.positionalRadar.wdlLabel;
  const wdlText =
    wdl?.status
      ? `${wdl.verified ? 'Syzygy' : 'Est'}: ${wdl.status === 'winning' ? 'Win' : wdl.status === 'losing' ? 'Loss' : 'Draw'}`
      : null;

  const handleRematch = () => {
    if (!review) return;
    onLaunchDrill({
      kind: 'rematch',
      reviewId: review.reviewId,
      root: {
        gameId: learning.gameId ?? 'live',
        branch: 'main',
        ply: review.ply,
        fen: review.prevFen,
        historyUci: [],
        side: state.turn === 'w' ? 'b' : 'w',
      },
    });
  };

  const handlePromptClick = () => {
    const prompt = learning.coachPrompt;
    if (!prompt) return;
    onLaunchDrill({
      kind: prompt.exerciseKind ?? 'changes',
      cardId: prompt.cardId,
    });
  };

  const alert = snap?.topAlert ?? null;
  const hasContextPills =
    (cfg.learningOpeningStatus && snap?.openingStatus) ||
    (cfg.learningPositionalRadar && snap?.positional.positionalRadar) ||
    (cfg.learningClockPacingComplexity && snap?.coaching.complexityClock) ||
    (cfg.learningCctCounter && snap?.tactics.cct) ||
    (cfg.learningPositionalRadar && wdlText);

  return (
    <div class="cm-coach-strip" aria-label="Live Learning Coach">
      {/* Row 1: Context Pills */}
      {hasContextPills && (
        <div class="cm-strip-row cm-strip-pills">
          {cfg.learningOpeningStatus && snap?.openingStatus && (
            <span class="cm-chip" title={snap.openingStatus.name ?? 'Opening status'}>
              {snap.openingStatus.eco ? `${snap.openingStatus.eco} ` : ''}
              {snap.openingStatus.name
                ? snap.openingStatus.name.split(':')[0].slice(0, 22)
                : 'Opening'}
              {' · '}
              {snap.openingStatus.inBook
                ? 'In Book'
                : snap.openingStatus.leftBookPly
                  ? `Out ply ${snap.openingStatus.leftBookPly}`
                  : 'Unknown'}
            </span>
          )}
          {cfg.learningPositionalRadar && snap?.positional.positionalRadar && (
            <span class="cm-chip">
              {capitalize(snap.positional.positionalRadar.phase)}
            </span>
          )}
          {cfg.learningClockPacingComplexity && snap?.coaching.complexityClock && (
            <span class="cm-chip">
              {snap.coaching.complexityClock.complexity}
              {snap.coaching.complexityClock.targetSeconds !== null
                ? ` · ~${snap.coaching.complexityClock.targetSeconds}s`
                : ''}
            </span>
          )}
          {cfg.learningCctCounter && snap?.tactics.cct && (
            <span class="cm-chip mono">
              C:{snap.tactics.cct.my.checks} X:{snap.tactics.cct.my.captures} T:{snap.tactics.cct.my.threats}
            </span>
          )}
          {cfg.learningPositionalRadar && wdlText && (
            <span class={`cm-chip ${wdl?.verified ? 'accent' : ''}`}>
              {wdlText}
            </span>
          )}
        </div>
      )}

      {/* Row 2: Priority Alert or Post-Move Review */}
      {(review || alert) && (
        <div class="cm-strip-row">
          {review ? (
            <div
              class={`cm-review-card qc-${review.classification}`}
              onPointerEnter={() => {
                if (previewBehavior.allowHoverArrow && review.bestUci) {
                  onCommand({ type: 'PREVIEW_MISSED_MOVE', reviewId: review.reviewId });
                }
              }}
              onPointerLeave={() => {
                if (previewBehavior.allowHoverArrow) {
                  onCommand({ type: 'PREVIEW_MISSED_MOVE', reviewId: null });
                }
              }}
              onClick={() => {
                if (previewBehavior.allowHoverArrow && review.bestUci) {
                  onCommand({
                    type: 'PREVIEW_MISSED_MOVE',
                    reviewId: learning.previewReviewId === review.reviewId ? null : review.reviewId,
                  });
                }
              }}
            >
              <span class={`cm-qc-badge qc-${review.classification}`}>
                {QUALITY_BADGES[review.classification]}
              </span>
              <div class="cm-review-meta">
                <span>
                  <b>{review.san}</b>
                  {review.winProbLoss > 0 ? ` (−${review.winProbLoss.toFixed(1)}%)` : ''}
                  {review.motif ? ` · ${review.motif}` : ''}
                </span>
                {previewBehavior.showBestText && review.bestSan && (
                  <span class="cm-review-best">Best: {review.bestSan}</span>
                )}
              </div>
              <button
                type="button"
                class="cm-btn subtle"
                onClick={(e) => {
                  e.stopPropagation();
                  handleRematch();
                }}
              >
                Rematch
              </button>
            </div>
          ) : alert ? (
            <div class={`cm-alert cm-alert-${alert.severity}`}>
              {alert.message}
            </div>
          ) : null}
        </div>
      )}

      {/* Row 3: Hint Ladder & 1-Chip Coach Prompt */}
      <div class="cm-strip-row cm-strip-actions">
        <button
          type="button"
          class="cm-btn subtle cm-hint-btn"
          disabled={hintExhausted}
          onClick={() => onCommand({ type: 'REQUEST_HINT' })}
          title="Request next progressive hint (Alt+H)"
        >
          {learning.hintStep === 0
            ? 'Hint (Alt+H)'
            : `Hint ${learning.hintStep}/3`}
          {hintsRemaining !== null ? ` · ${hintsRemaining} left` : ''}
        </button>

        {learning.coachPrompt && (
          <button
            type="button"
            class="cm-chip prompt"
            onClick={handlePromptClick}
            title="Open recommended drill"
          >
            {learning.coachPrompt.label}
          </button>
        )}
      </div>

      {hintReadout && (
        <div class="cm-hint-readout">
          {hintReadout}
        </div>
      )}
    </div>
  );
}
