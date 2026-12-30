import { useState } from 'preact/hooks';
import {
  applyUciMove,
  parseFen,
  toFen,
  type BoardChange,
  type ExerciseAttempt,
  type ExerciseDraft,
  type ExerciseKind,
  type LegalMove,
  type Square,
} from '@cratemate/shared';
import type { SharedState, UiCommand } from './messages';
import { PracticeBoard } from './PracticeBoard';

interface Props {
  state: SharedState;
  variant: 'hud' | 'sidepanel';
  onCommand: (cmd: UiCommand) => void;
}

const EXERCISE_CARDS: Array<{ kind: ExerciseKind; title: string; subtitle: string }> = [
  { kind: 'candidates', title: 'Candidate Comparison', subtitle: '2 moves + reply' },
  { kind: 'changes', title: 'What Changed?', subtitle: 'Spot threat / line' },
  { kind: 'rematch', title: 'Mistake Rematches', subtitle: '3-move replay' },
  { kind: 'endgame', title: 'Endgame Rescue', subtitle: '5-move hold/win' },
  { kind: 'recall', title: 'Opening Recall', subtitle: 'Repertoire drill' },
  { kind: 'confidence', title: 'Confidence Calibration', subtitle: 'Eval + % bucket' },
  { kind: 'calculation', title: 'Calculation Memory', subtitle: 'Frozen board line' },
];

const STAGE_LABELS = ['10m', '1d', '3d', '7d', '14d'] as const;

function advanceFenByUcis(startFen: string, ucis: string[]): string {
  let board = parseFen(startFen);
  if (!board) return startFen;
  for (const uci of ucis) {
    const next = applyUciMove(board, uci);
    if (!next) break;
    board = next.board;
  }
  return toFen(board);
}

export function DrillsTab({ state, variant, onCommand }: Props) {
  const cfg = state.config;
  const learning = state.learning;
  const attempt = learning.activeAttempt;
  const feedback = learning.activeFeedback;
  const [candStep, setCandStep] = useState<'m1' | 'r1' | 'm2' | 'r2'>('m1');
  const [calcInput, setCalcInput] = useState('');
  const [calcProbeSq, setCalcProbeSq] = useState<Square | null>(null);

  const toggleHudExpand = () =>
    onCommand({
      type: 'UPDATE_CONFIG',
      patch: { learningHudExpandedForDrills: !cfg.learningHudExpandedForDrills },
    });

  const updateDraft = (cur: ExerciseAttempt, draft: ExerciseDraft) => {
    onCommand({
      type: 'UPDATE_EXERCISE_DRAFT',
      attemptId: cur.id,
      revision: cur.revision,
      draft,
    });
  };

  const boardOrientation: 'white' | 'black' =
    attempt?.root.side === 'b' ? 'black' : 'white';

  const handleStartDue = () => {
    const first = learning.dueCards[0];
    if (!first) return;
    onCommand({
      type: 'START_EXERCISE',
      kind: first.kind,
      cardId: first.id,
      root: first.root,
    });
  };

  const handleSaveCurrentGameLine = () => {
    onCommand({
      type: 'SAVE_REPERTOIRE_LINE',
      side: learning.snapshot?.myColor ?? state.turn,
      originFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      moves: [],
    });
  };

  const renderActiveExercise = (cur: ExerciseAttempt) => {
    const draft = cur.draft;
    const isGraded = cur.phase === 'graded' || cur.phase === 'skipped';
    const hasSyzygy = feedback?.evidence?.some((e) => e.source === 'syzygy') ?? false;

    const header = (
      <div class="cm-drill-header">
        <div style={{ display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' }}>
          <span class="cm-group-title" style={{ color: '#eef1f6' }}>
            {EXERCISE_CARDS.find((c) => c.kind === draft.kind)?.title ?? draft.kind}
          </span>
          <span class={`cm-chip ${cur.assisted ? 'warn' : 'accent'}`}>
            {cur.assisted ? 'Assisted' : 'Independent'}
          </span>
        </div>
        {cur.assisted && cur.clues.length > 0 && (
          <div class="cm-hint">Clues exposed: {cur.clues.join(', ')}</div>
        )}
        <div class="cm-drill-actions">
          <button
            type="button"
            class="cm-btn subtle"
            onClick={() => onCommand({ type: 'SKIP_EXERCISE', attemptId: cur.id, revision: cur.revision })}
          >
            Skip
          </button>
          <button
            type="button"
            class="cm-btn subtle"
            onClick={() => onCommand({ type: 'REVEAL_EXERCISE', attemptId: cur.id, revision: cur.revision })}
          >
            Reveal
          </button>
          <button
            type="button"
            class="cm-btn subtle"
            onClick={() => onCommand({ type: 'CLOSE_EXERCISE' })}
          >
            Close
          </button>
        </div>
      </div>
    );

    const feedbackBox = feedback && feedback.attemptId === cur.id && (
      <div class={`cm-alert cm-alert-${feedback.outcome === 'pass' ? 'info' : feedback.outcome === 'miss' ? 'critical' : 'warning'}`}>
        <div><b>{feedback.outcome.toUpperCase()}:</b> {feedback.message}</div>
        {feedback.replay && feedback.replay.length > 0 && (
          <div class="cm-hint mono">Line: {feedback.replay.join(' ')}</div>
        )}
      </div>
    );

    if (draft.kind === 'candidates') {
      const pairs = draft.pairs.length === 2
        ? draft.pairs
        : [draft.pairs[0] ?? { move: '', reply: null }, draft.pairs[1] ?? { move: '', reply: null }];
      const activeFen =
        candStep === 'r1' && pairs[0].move
          ? advanceFenByUcis(cur.root.fen, [pairs[0].move])
          : candStep === 'r2' && pairs[1].move
            ? advanceFenByUcis(cur.root.fen, [pairs[1].move])
            : cur.root.fen;

      const handleMove = (m: LegalMove) => {
        const nextPairs = [{ ...pairs[0] }, { ...pairs[1] }];
        if (candStep === 'm1') { nextPairs[0] = { move: m.uci, reply: null }; setCandStep('r1'); }
        else if (candStep === 'r1') { nextPairs[0].reply = m.uci; setCandStep('m2'); }
        else if (candStep === 'm2') { nextPairs[1] = { move: m.uci, reply: null }; setCandStep('r2'); }
        else { nextPairs[1].reply = m.uci; }
        updateDraft(cur, { ...draft, pairs: nextPairs });
      };

      const canCommit = Boolean(pairs[0].move && pairs[1].move && draft.pick !== undefined);

      return (
        <div class="cm-group">
          {header}
          <PracticeBoard
            fen={activeFen}
            orientation={boardOrientation}
            variant={variant}
            expandedForDrills={cfg.learningHudExpandedForDrills}
            onToggleExpand={toggleHudExpand}
            onMove={handleMove}
            interactive={!isGraded}
          />
          <div class="cm-drill-grid-2">
            {([0, 1] as const).map((idx) => (
              <div key={idx} class={`cm-cand-card ${draft.pick === idx ? 'selected' : ''}`}>
                <div class="cm-row">
                  <b>Cand {idx + 1}</b>
                  <input
                    type="radio"
                    name="cand-pick"
                    checked={draft.pick === idx}
                    onChange={() => updateDraft(cur, { ...draft, pairs, pick: idx })}
                  />
                </div>
                <div class="cm-hint mono">
                  Move: {pairs[idx].move || '—'} · Reply: {pairs[idx].reply || '—'}
                </div>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <button type="button" class="cm-btn subtle" onClick={() => setCandStep(idx === 0 ? 'm1' : 'm2')}>Set Move</button>
                  <button type="button" class="cm-btn subtle" onClick={() => setCandStep(idx === 0 ? 'r1' : 'r2')}>Set Reply</button>
                </div>
              </div>
            ))}
          </div>
          <button
            type="button"
            class="cm-btn primary"
            disabled={!canCommit || isGraded}
            onClick={() => onCommand({ type: 'COMMIT_EXERCISE', attemptId: cur.id, revision: cur.revision })}
          >
            Commit Comparison
          </button>
          {feedbackBox}
        </div>
      );
    }

    if (draft.kind === 'changes') {
      const selectedKind = draft.answer?.kind;
      const selectedSq = draft.answer?.square ?? '';
      const hl = selectedSq ? [{ sq: selectedSq, color: 'rgba(245,158,11,0.45)' }] : [];

      return (
        <div class="cm-group">
          {header}
          <PracticeBoard
            fen={cur.root.fen}
            orientation={boardOrientation}
            variant={variant}
            expandedForDrills={cfg.learningHudExpandedForDrills}
            onToggleExpand={toggleHudExpand}
            interactive={!isGraded}
            highlightSquares={hl}
            onSquareClick={(sq) => {
              if (isGraded) return;
              updateDraft(cur, {
                ...draft,
                answer: { kind: selectedKind ?? 'attack', square: sq },
              });
            }}
          />
          <div class="cm-chip-wrap">
            {([
              ['attack', 'Attack'],
              ['lost_defender', 'Lost Defender'],
              ['opened_line', 'Opened Line'],
            ] as Array<[BoardChange['kind'], string]>).map(([k, label]) => (
              <button
                key={k}
                type="button"
                class={`cm-preset-btn ${selectedKind === k ? 'active' : ''}`}
                onClick={() =>
                  updateDraft(cur, { ...draft, answer: { kind: k, square: selectedSq } })
                }
              >
                {label}
              </button>
            ))}
          </div>
          <div class="cm-hint">Selected square: <b>{selectedSq || 'Click a square on board'}</b></div>
          <button
            type="button"
            class="cm-btn primary"
            disabled={!selectedKind || !selectedSq || isGraded}
            onClick={() => onCommand({ type: 'COMMIT_EXERCISE', attemptId: cur.id, revision: cur.revision })}
          >
            Commit Answer
          </button>
          {feedbackBox}
        </div>
      );
    }

    if (draft.kind === 'rematch' || draft.kind === 'endgame' || draft.kind === 'recall') {
      const displayFen = advanceFenByUcis(cur.root.fen, draft.line);
      const card = draft.cardId ? learning.allReviewCards.find((c) => c.id === draft.cardId) : undefined;
      const maxLearnerTurns = draft.kind === 'rematch' ? 3 : draft.kind === 'endgame' ? 5 : 10;
      const maxPlies = draft.kind === 'rematch' ? 5 : draft.kind === 'endgame' ? 9 : 20;
      const learnerTurnsPlayed = Math.ceil(draft.line.length / 2);

      return (
        <div class="cm-group">
          {header}
          <div class="cm-chip-wrap">
            {draft.kind === 'endgame' && (
              <span class={`cm-chip ${hasSyzygy ? 'accent' : ''}`}>
                {hasSyzygy ? 'Syzygy Verified' : 'Stockfish Estimate'}
              </span>
            )}
            {card && (
              <span class="cm-chip">
                Spaced rep: {STAGE_LABELS[card.stage]} (stage {card.stage}/4)
              </span>
            )}
            <span class="cm-chip mono">
              Turns: {learnerTurnsPlayed}/{maxLearnerTurns}
            </span>
          </div>
          <PracticeBoard
            fen={displayFen}
            orientation={boardOrientation}
            variant={variant}
            expandedForDrills={cfg.learningHudExpandedForDrills}
            onToggleExpand={toggleHudExpand}
            interactive={!isGraded}
            onMove={(m) => {
              if (draft.line.length >= maxPlies) return;
              updateDraft(cur, { ...draft, line: [...draft.line, m.uci] });
            }}
          />
          {draft.line.length > 0 && (
            <div class="cm-hint mono">Played: {draft.line.join(' ')}</div>
          )}
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              type="button"
              class="cm-btn subtle"
              disabled={draft.line.length === 0 || isGraded}
              onClick={() => updateDraft(cur, { ...draft, line: draft.line.slice(0, -1) })}
            >
              Undo
            </button>
            <button
              type="button"
              class="cm-btn primary"
              style={{ flex: 1 }}
              disabled={draft.line.length === 0 || isGraded}
              onClick={() => onCommand({ type: 'COMMIT_EXERCISE', attemptId: cur.id, revision: cur.revision })}
            >
              Submit Line
            </button>
          </div>
          {feedbackBox}
        </div>
      );
    }

    if (draft.kind === 'confidence') {
      return (
        <div class="cm-group">
          {header}
          <PracticeBoard
            fen={cur.root.fen}
            orientation={boardOrientation}
            variant={variant}
            expandedForDrills={cfg.learningHudExpandedForDrills}
            onToggleExpand={toggleHudExpand}
            interactive={false}
          />
          <div class="cm-group-title">Assessment</div>
          <div class="cm-chip-wrap">
            {(['worse', 'equal', 'better'] as const).map((band) => (
              <button
                key={band}
                type="button"
                class={`cm-preset-btn ${draft.band === band ? 'active' : ''}`}
                onClick={() => updateDraft(cur, { ...draft, band })}
              >
                {band.charAt(0).toUpperCase() + band.slice(1)}
              </button>
            ))}
          </div>
          <div class="cm-group-title">Confidence</div>
          <div class="cm-chip-wrap">
            {([50, 75, 95] as const).map((confidence) => (
              <button
                key={confidence}
                type="button"
                class={`cm-preset-btn ${draft.confidence === confidence ? 'active' : ''}`}
                onClick={() => updateDraft(cur, { ...draft, confidence })}
              >
                {confidence}%
              </button>
            ))}
          </div>
          <button
            type="button"
            class="cm-btn primary"
            disabled={!draft.band || !draft.confidence || isGraded}
            onClick={() => onCommand({ type: 'COMMIT_EXERCISE', attemptId: cur.id, revision: cur.revision })}
          >
            Commit Calibration
          </button>
          {feedbackBox}
        </div>
      );
    }

    if (draft.kind !== 'calculation') return null;

    // Calculation from Memory (frozen board!)
    return (
      <div class="cm-group">
        {header}
        <PracticeBoard
          fen={cur.root.fen}
          orientation={boardOrientation}
          variant={variant}
          expandedForDrills={cfg.learningHudExpandedForDrills}
          onToggleExpand={toggleHudExpand}
          interactive={false}
          frozen={true}
          highlightSquares={calcProbeSq ? [{ sq: calcProbeSq, color: 'rgba(56,189,248,0.4)' }] : []}
          onSquareClick={(sq) => {
            setCalcProbeSq(sq);
            updateDraft(cur, { ...draft, probe: sq });
          }}
        />
        <div class="cm-row">
          <label>Moves (2–6 SAN/UCI)</label>
        </div>
        <input
          type="text"
          class="cm-input"
          style={{ maxWidth: '100%', width: '100%' }}
          placeholder="e.g. Nf3 Nc6 Bb5"
          value={calcInput || draft.tokens.join(' ')}
          onInput={(e) => {
            const raw = (e.target as HTMLInputElement).value;
            setCalcInput(raw);
            const tokens = raw.split(/\s+/).filter(Boolean).slice(0, 6);
            updateDraft(cur, { ...draft, tokens });
          }}
        />
        <div class="cm-row">
          <label>Occupant on {draft.probe ?? calcProbeSq ?? '(click sq)'}</label>
          <input
            type="text"
            class="cm-input"
            placeholder="e.g. wn / empty"
            value={draft.answer ?? ''}
            onInput={(e) =>
              updateDraft(cur, { ...draft, answer: (e.target as HTMLInputElement).value })
            }
          />
        </div>
        <button
          type="button"
          class="cm-btn primary"
          disabled={draft.tokens.length < 2 || isGraded}
          onClick={() => onCommand({ type: 'COMMIT_EXERCISE', attemptId: cur.id, revision: cur.revision })}
        >
          Check Calculation
        </button>
        {feedbackBox}
      </div>
    );
  };

  const independentCal = learning.calibration.filter((b) => !b.assisted);
  const assistedCal = learning.calibration.filter((b) => b.assisted);

  return (
    <>
      {learning.storageError && (
        <div class="cm-alert cm-alert-critical">
          Storage error: {learning.storageError}
        </div>
      )}

      {/* Checkpoints & Due Queue */}
      {(learning.checkpoints.length > 0 || learning.dueCards.length > 0) && (
        <div class="cm-group">
          <div class="cm-row">
            <div class="cm-group-title">Queue &amp; Checkpoints</div>
            {learning.dueCards.length > 0 && (
              <button type="button" class="cm-btn primary" style={{ padding: '3px 8px', fontSize: '10.5px' }} onClick={handleStartDue}>
                Start Due ({learning.dueCards.length})
              </button>
            )}
          </div>
          {learning.checkpoints.map((cp) => (
            <div key={cp.id} class="cm-mistake-item">
              <span class="cm-hint" style={{ margin: 0, color: '#eef1f6' }}>
                Paused: {cp.draft.kind}
              </span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  type="button"
                  class="cm-btn subtle"
                  onClick={() => onCommand({ type: 'RESUME_CHECKPOINT', attemptId: cp.id })}
                >
                  Resume
                </button>
                <button
                  type="button"
                  class="cm-btn subtle danger-text"
                  onClick={() => onCommand({ type: 'DISCARD_CHECKPOINT', attemptId: cp.id })}
                >
                  Discard
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Active Exercise */}
      {attempt && renderActiveExercise(attempt)}

      {/* 7-Exercise Picker */}
      <div class="cm-group">
        <div class="cm-group-title">Practice Drills</div>
        <div class="cm-drill-grid">
          {EXERCISE_CARDS.map((card) => (
            <button
              key={card.kind}
              type="button"
              class={`cm-drill-card ${attempt?.draft.kind === card.kind ? 'active' : ''}`}
              onClick={() => onCommand({ type: 'START_EXERCISE', kind: card.kind })}
            >
              <span class="cm-drill-card-title">{card.title}</span>
              <span class="cm-drill-card-sub">{card.subtitle}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Opening Recall Repertoire Manager */}
      <div class="cm-group">
        <div class="cm-row">
          <div class="cm-group-title">Opening Repertoire ({learning.repertoireLines.length})</div>
          <button type="button" class="cm-btn subtle" onClick={handleSaveCurrentGameLine}>
            Save Current Game Line
          </button>
        </div>
        {learning.repertoireLines.length === 0 ? (
          <div class="cm-hint">No saved repertoire lines yet.</div>
        ) : (
          <div class="cm-mistake-list">
            {learning.repertoireLines.map((line) => (
              <div key={line.id} class="cm-mistake-item">
                <span class="cm-hint mono" style={{ margin: 0, color: '#eef1f6' }}>
                  {line.side === 'w' ? 'White' : 'Black'}: {line.moves.slice(0, 6).join(' ') || 'start'}
                </span>
                <button
                  type="button"
                  class="cm-btn subtle danger-text"
                  onClick={() => onCommand({ type: 'DELETE_REPERTOIRE_LINE', lineId: line.id })}
                >
                  Delete
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Calibration Accuracy Table (Independent vs Assisted) */}
      <div class="cm-group">
        <div class="cm-group-title">Calibration Accuracy</div>
        {learning.calibration.length === 0 ? (
          <div class="cm-hint">Complete Confidence Calibration drills to populate buckets.</div>
        ) : (
          <div class="cm-cal-grid">
            <div>
              <div class="cm-tile-label"><span>Independent</span></div>
              {independentCal.map((b) => (
                <div key={`ind-${b.confidence}-${b.source}`} class="cm-hint mono">
                  {b.confidence}%: {b.correctCount}/{b.sampleCount} ({b.observedRate !== null ? `${b.observedRate.toFixed(0)}%` : '—'})
                </div>
              ))}
              {independentCal.length === 0 && <div class="cm-hint">None yet</div>}
            </div>
            <div>
              <div class="cm-tile-label"><span>Assisted</span></div>
              {assistedCal.map((b) => (
                <div key={`ast-${b.confidence}-${b.source}`} class="cm-hint mono">
                  {b.confidence}%: {b.correctCount}/{b.sampleCount} ({b.observedRate !== null ? `${b.observedRate.toFixed(0)}%` : '—'})
                </div>
              ))}
              {assistedCal.length === 0 && <div class="cm-hint">None yet</div>}
            </div>
          </div>
        )}
      </div>

      {/* Scoped Clear Controls */}
      <div class="cm-row" style={{ gap: '6px' }}>
        <button
          type="button"
          class="cm-btn subtle danger-text"
          style={{ flex: 1 }}
          onClick={() => onCommand({ type: 'CLEAR_LEARNING_DATA', scope: 'practice' })}
        >
          Clear Practice
        </button>
        <button
          type="button"
          class="cm-btn subtle danger-text"
          style={{ flex: 1 }}
          onClick={() => onCommand({ type: 'CLEAR_LEARNING_DATA', scope: 'repertoire' })}
        >
          Clear Repertoire
        </button>
      </div>
    </>
  );
}
