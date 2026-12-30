import {
  advanceReviewCard, applyUciMove, canonicalPositionKey, compileRepertoireGraph, determineEndgameTarget,
  evaluateEndgameTurn, evaluateRematchTurn, extractVerifiedBoardChanges, getCandidateEvalTargets, getDueReviewCards,
  gradeCalculationAttempt, gradeCandidateComparison, gradeConfidencePrediction, gradeWhatChanged,
  isCheckmate, isTerminal, parseFen, stepOpeningRecall, toFen, updateCalibrationBuckets, validateCalculationLine,
  type CalibrationBucket, type ExerciseAttempt, type ExerciseDraft, type ExerciseEvidence, type ExerciseFeedback,
  type PositionRef, type ReviewCard,
} from '@cratemate/shared';
import type { LearningRuntimeState, UiCommand } from '../ui/messages';
import type { EngineScheduler } from './scheduler';
import type { LearningStorage } from './storage';

export interface ExerciseContext {
  tabId: number;
  root?: PositionRef;
  beforeFen?: string;
  lastMove?: string;
  clues: string[];
}

type Grade = Pick<ExerciseFeedback, 'outcome' | 'message' | 'evidence' | 'replay'> & {
  calibration?: (buckets: CalibrationBucket[], assisted: boolean) => CalibrationBucket[];
  continuation?: string[];
};

export class ExerciseController {
  private active: ExerciseAttempt | null = null;
  private feedback: ExerciseFeedback | null = null;
  private cardId: string | undefined;

  constructor(
    private storage: LearningStorage,
    private scheduler: EngineScheduler,
    private onChange: () => void = () => {},
    private now: () => number = Date.now,
    private id: () => string = () => crypto.randomUUID(),
  ) {}

  project(state: LearningRuntimeState): LearningRuntimeState {
    const practice = this.storage.practice;
    const cards = Object.values(practice.reviewCards);
    const due = getDueReviewCards(cards, this.now()).sort((a, b) => a.dueAt - b.dueAt);
    return {
      ...state,
      activeAttempt: this.active, activeFeedback: this.feedback,
      checkpoints: Object.values(practice.attempts).filter(attempt => attempt.phase === 'paused'),
      dueCards: due, allReviewCards: cards, calibration: practice.calibration,
      repertoireLines: Object.values(this.storage.repertoire.lines),
      sessionHistory: this.storage.history, storageError: this.storage.storageError,
      coachPrompt: due.length ? {
        label: `${due.length} review${due.length === 1 ? '' : 's'} due`,
        dueCount: due.length, cardId: due[0].id, exerciseKind: due[0].kind,
      } : state.coachPrompt,
    };
  }

  expose(clues: readonly string[]): void {
    const active = this.active;
    if (!active || active.phase === 'graded' || active.phase === 'skipped') return;
    const combined = [...new Set([...active.clues, ...clues])];
    if (combined.length === active.clues.length) return;
    this.active = { ...active, clues: combined, assisted: true };
    this.onChange();
  }

  async onLiveMove(): Promise<void> {
    const active = this.active;
    if (!active) return;
    this.active = this.feedback = null;
    this.cardId = undefined;
    this.onChange();
    if (active.phase === 'draft' || active.phase === 'queued' || active.phase === 'running') {
      await this.saveAttempt({
        ...active, phase: 'paused', revision: active.revision + 1, updatedAt: this.now(),
      });
    }
  }

  async handle(command: UiCommand, context: ExerciseContext): Promise<void> {
    switch (command.type) {
      case 'START_EXERCISE': {
        if (this.active) await this.onLiveMove();
        const selected = command.cardId ? this.storage.practice.reviewCards[command.cardId] : undefined;
        const repertoireId = command.repertoireId ?? selected?.root.branch ?? context.root?.side ?? 'w';
        const lines = Object.values(this.storage.repertoire.lines);
        const line = lines.find(entry => entry.repertoireId === repertoireId)
          ?? (!command.repertoireId && !selected ? lines.find(entry => entry.side === context.root?.side) ?? lines[0] : undefined);
        const fallback = command.kind === 'recall' && line ? {
          gameId: `repertoire:${line.repertoireId}`, branch: line.repertoireId, ply: 0, fen: line.originFen,
          historyUci: [], side: line.side,
        } : context.root;
        const root = selected?.root ?? command.root ?? fallback;
        if (!root || !parseFen(root.fen)) throw new Error('Choose a valid exercise position.');
        const draft = this.createDraft(command, root, context, selected);
        if (draft.kind === 'recall') draft.repertoireId = line?.repertoireId ?? repertoireId;
        const now = this.now();
        this.active = {
          id: this.id(), revision: 0, root: structuredClone(root), draft, phase: 'draft',
          clues: [...new Set(context.clues)], assisted: context.clues.length > 0, createdAt: now, updatedAt: now,
        };
        this.cardId = selected?.id;
        this.feedback = null;
        this.onChange();
        break;
      }
      case 'UPDATE_EXERCISE_DRAFT': {
        const active = this.match(command.attemptId, command.revision);
        if (!active || active.phase !== 'draft' || active.draft.kind !== command.draft.kind) break;
        let draft = structuredClone(command.draft);
        if (draft.kind === 'changes' && active.draft.kind === 'changes') {
          draft = { ...active.draft, answer: draft.answer };
        }
        if (draft.kind === 'recall' && active.draft.kind === 'recall') {
          draft = { ...active.draft, line: draft.line };
        }
        if ((draft.kind === 'rematch' || draft.kind === 'endgame') && draft.kind === active.draft.kind) {
          draft = { ...active.draft, line: draft.line };
        }
        this.active = { ...active, draft, revision: active.revision + 1, updatedAt: this.now() };
        this.onChange();
        break;
      }
      case 'COMMIT_EXERCISE':
      case 'REVEAL_EXERCISE': {
        const active = this.match(command.attemptId, command.revision);
        if (!active || active.phase !== 'draft') break;
        this.expose(command.type === 'REVEAL_EXERCISE' ? [...context.clues, 'reveal'] : context.clues);
        await this.commit(this.active!, context.tabId, command.type === 'REVEAL_EXERCISE');
        break;
      }
      case 'RESUME_CHECKPOINT': {
        const checkpoint = this.storage.practice.attempts[command.attemptId];
        if (checkpoint?.phase !== 'paused' || this.active?.id === checkpoint.id) break;
        if (this.active) await this.onLiveMove();
        this.active = {
          ...structuredClone(checkpoint), phase: 'draft', revision: checkpoint.revision + 1, updatedAt: this.now(),
        };
        this.cardId = 'cardId' in checkpoint.draft ? checkpoint.draft.cardId : undefined;
        this.feedback = null;
        this.onChange();
        break;
      }
      case 'DISCARD_CHECKPOINT':
        await this.storage.updatePractice(practice => {
          const attempts = { ...practice.attempts };
          if (attempts[command.attemptId]?.phase === 'paused') delete attempts[command.attemptId];
          return { ...practice, attempts };
        });
        break;
      case 'SKIP_EXERCISE': {
        const active = this.match(command.attemptId, command.revision);
        if (active?.phase === 'draft') await this.finish(active, { outcome: 'skipped', message: 'Exercise skipped.' });
        break;
      }
      case 'CLOSE_EXERCISE':
        await this.onLiveMove();
        break;
      case 'SAVE_REPERTOIRE_LINE': {
        let board = parseFen(command.originFen);
        if (!board || !command.moves.length || command.moves.length > 256) throw new Error('Enter a legal opening line.');
        const moves: string[] = [];
        for (const uci of command.moves) {
          const next = applyUciMove(board, uci);
          if (!next) throw new Error(`Illegal repertoire move: ${uci}`);
          moves.push(next.move.uci);
          board = next.board;
        }
        const id = this.id();
        await this.storage.updateRepertoire(state => ({
          ...state,
          lines: { ...state.lines, [id]: {
            id, repertoireId: command.repertoireId || command.side, side: command.side,
            originFen: command.originFen, moves, createdAt: this.now(),
          } },
        }));
        break;
      }
      case 'DELETE_REPERTOIRE_LINE':
        await this.storage.updateRepertoire(state => {
          const lines = { ...state.lines };
          delete lines[command.lineId];
          return { ...state, lines };
        });
        break;
    }
  }

  private createDraft(
    command: Extract<UiCommand, { type: 'START_EXERCISE' }>,
    root: PositionRef, context: ExerciseContext, selected?: ReviewCard,
  ): ExerciseDraft {
    switch (command.kind) {
      case 'candidates': return { kind: 'candidates', pairs: [] };
      case 'changes': return { kind: 'changes', beforeFen: context.beforeFen ?? '', last: context.lastMove ?? '' };
      case 'confidence': return { kind: 'confidence' };
      case 'calculation': return { kind: 'calculation', tokens: [] };
      case 'rematch':
      case 'endgame': return { kind: command.kind, line: [], cardId: selected?.id };
      case 'recall': return {
        kind: 'recall', repertoireId: command.repertoireId ?? root.side, line: [], cardId: selected?.id,
        node: selected?.node ?? canonicalPositionKey(parseFen(root.fen)!),
      };
    }
  }

  private match(id: string, revision: number): ExerciseAttempt | null {
    return this.active?.id === id && this.active.revision === revision ? this.active : null;
  }

  private async commit(attempt: ExerciseAttempt, tabId: number, reveal: boolean): Promise<void> {
    const running = { ...attempt, phase: 'running' as const, updatedAt: this.now() };
    this.active = running;
    this.onChange();
    let grade: Grade;
    try {
      grade = await (reveal ? this.reveal(running, tabId) : this.grade(running, tabId));
    } catch (error) {
      grade = { outcome: 'inconclusive', message: error instanceof Error ? error.message : String(error) };
    }
    const current = this.match(running.id, running.revision);
    if (current?.phase !== 'running') return;
    if (grade.continuation && 'line' in current.draft) {
      this.active = {
        ...current, phase: 'draft', revision: current.revision + 1, updatedAt: this.now(),
        draft: { ...current.draft, line: grade.continuation },
      };
      this.onChange();
      return;
    }
    await this.finish(current, grade);
  }

  private async finish(attempt: ExerciseAttempt, grade: Grade): Promise<void> {
    const now = this.now();
    const done: ExerciseAttempt = {
      ...attempt, phase: grade.outcome === 'skipped' ? 'skipped' : 'graded',
      revision: attempt.revision + 1, updatedAt: now,
    };
    const result = {
      outcome: grade.outcome, message: grade.message, evidence: grade.evidence, replay: grade.replay,
    };
    const feedback: ExerciseFeedback = {
      ...result, attemptId: attempt.id, revision: done.revision, kind: attempt.draft.kind, assisted: attempt.assisted,
    };
    const kind = attempt.draft.kind;
    const cardId = this.cardId;
    this.active = done;
    this.feedback = feedback;
    this.onChange();
    await this.storage.updatePractice(state => {
      const reviewCards = { ...state.reviewCards };
      if (kind === 'recall' || kind === 'rematch') {
        const id = cardId || JSON.stringify([kind, attempt.root.fen, attempt.root.side,
          attempt.draft.kind === 'recall' ? attempt.draft.repertoireId : null]);
        const card = reviewCards[id] ?? {
          id, kind, root: attempt.root, node: attempt.draft.kind === 'recall' ? attempt.draft.node : undefined,
          stage: 0, dueAt: now,
        };
        if (result.outcome !== 'inconclusive') {
          reviewCards[id] = advanceReviewCard(card, result.outcome === 'skipped' ? 'skip' : result.outcome,
            attempt.id, now, attempt.assisted);
        }
      }
      return {
        ...state, reviewCards,
        attempts: { ...state.attempts, [attempt.id]: done },
        results: { ...state.results, [attempt.id]: feedback },
        calibration: grade.calibration?.(state.calibration, attempt.assisted) ?? state.calibration,
      };
    });
  }

  private saveAttempt(attempt: ExerciseAttempt): Promise<void> {
    return this.storage.updatePractice(state => ({
      ...state, attempts: { ...state.attempts, [attempt.id]: attempt },
    }));
  }

  private async evaluate(attempt: ExerciseAttempt, tabId: number, fen: string, multipv = 1, verify = false) {
    if (this.match(attempt.id, attempt.revision)?.phase !== 'running') throw new Error('Exercise paused.');
    const board = parseFen(fen)!;
    if (isTerminal(board)) {
      const evidence: ExerciseEvidence = {
        fen, pov: board.turn, version: 1, source: 'stockfish_native',
        score: isCheckmate(board) ? { type: 'mate', value: 0 } : { type: 'cp', value: 0 },
      };
      return { evidence, reply: null };
    }
    const movetimeMs = verify ? 850 : 300;
    const result = await this.scheduler.schedule({
      key: `practice:${fen}:${multipv}:${movetimeMs}`, fen, tabId, kind: 'practice_eval',
      priority: 'committed_exercise', movetimeMs, multipv,
    });
    const evaluation = result?.evaluation;
    const wdl = evaluation?.tb?.wdl;
    const verified = wdl === 'win' || wdl === 'draw' || wdl === 'loss';
    const evidence: ExerciseEvidence | undefined = evaluation && {
      fen, pov: board.turn, version: 1, source: verified ? 'syzygy' : evaluation.source,
      score: evaluation.pv1?.score, depth: evaluation.depth, wdl,
    };
    return { evidence, reply: evaluation?.bestUci ?? null, tb: evaluation?.tb };
  }

  private async reveal(attempt: ExerciseAttempt, tabId: number): Promise<Grade> {
    const { root, draft } = attempt;
    if (draft.kind === 'changes') {
      const changes = extractVerifiedBoardChanges(draft.beforeFen, root.fen, draft.last, root.side);
      const labels = { attack: 'New attack', lost_defender: 'Lost defender', opened_line: 'Opened line' };
      return { outcome: 'inconclusive', message: changes.slice(0, 4)
        .map(change => `${labels[change.kind]} on ${change.square}.`).join(' ') || 'No verified changes found.' };
    }
    if (draft.kind === 'calculation') {
      const result = validateCalculationLine(root.fen, draft.tokens);
      return {
        outcome: 'inconclusive', replay: result.legalPrefixMoves.map(move => move.uci),
        message: result.fullyLegal
          ? `${result.probeSquare}: ${result.expectedOccupant ? result.expectedOccupant.color + result.expectedOccupant.role : 'empty'}.`
          : `The line first becomes illegal at move ${result.firstErrorIndex + 1}.`,
      };
    }
    if (draft.kind === 'recall') {
      const graph = compileRepertoireGraph(Object.values(this.storage.repertoire.lines), draft.repertoireId, root.side);
      const moves = graph.nodes[canonicalPositionKey(parseFen(root.fen)!)]?.map(edge => edge.uci) ?? [];
      return { outcome: 'inconclusive', message: moves.length ? `Saved moves: ${moves.join(', ')}.` : 'No saved move found.' };
    }
    const { evidence, reply, tb } = await this.evaluate(attempt, tabId, root.fen, 2);
    const message = draft.kind === 'confidence' && evidence
      ? `Evaluation: ${gradeConfidencePrediction({ score: evidence.score, tb, stm: evidence.pov }, root.side, 'equal').actual ?? 'unavailable'}.`
      : reply ? `Engine move: ${reply}.` : 'Evaluation unavailable.';
    return { outcome: 'inconclusive', evidence: evidence ? [evidence] : undefined, replay: reply ? [reply] : undefined, message };
  }

  private async grade(attempt: ExerciseAttempt, tabId: number): Promise<Grade> {
    const { root, draft } = attempt;
    switch (draft.kind) {
      case 'candidates': {
        const evidence: Record<string, ExerciseEvidence> = {};
        for (const fen of getCandidateEvalTargets(root.fen, draft.pairs)) {
          const scored = await this.evaluate(attempt, tabId, fen);
          if (scored.evidence) evidence[fen] = scored.evidence;
        }
        const result = gradeCandidateComparison(root.fen, draft, evidence);
        const checks = result.candidates.flatMap(candidate =>
          candidate.reply ? [candidate.pass, candidate.replyPass] : [candidate.pass]);
        const outcome = result.preferredPass === null || checks.includes(null) ? 'inconclusive'
          : result.preferredPass && checks.every(Boolean) ? 'pass' : 'miss';
        return { outcome, evidence: Object.values(evidence), replay: result.candidates[draft.pick!]?.replay,
          message: outcome === 'pass' ? 'Both branches held up.' : 'Review the candidate moves and replies.' };
      }
      case 'changes': {
        if (!draft.answer) throw new Error('Choose a change and square first.');
        const result = gradeWhatChanged(draft.beforeFen, root.fen, draft.last, root.side, draft.answer);
        return { outcome: result.correct ? 'pass' : result.changes.length ? 'miss' : 'inconclusive',
          message: result.correct ? 'You identified a verified change.' : 'Compare attacks and defenders before and after the move.' };
      }
      case 'confidence': {
        const { confidence, band } = draft;
        if (!confidence || !band) throw new Error('Choose an evaluation and confidence level.');
        const { evidence, tb } = await this.evaluate(attempt, tabId, root.fen);
        if (!evidence) throw new Error('Evaluation unavailable.');
        const result = gradeConfidencePrediction({ score: evidence.score, tb, stm: evidence.pov }, root.side, band);
        if (result.correct === null) throw new Error('Evaluation unavailable.');
        return {
          outcome: result.correct ? 'pass' : 'miss', evidence: [evidence],
          message: result.correct ? 'Your evaluation matched the evidence.' : 'The evaluation differed from your prediction.',
          calibration: (buckets, assisted) => updateCalibrationBuckets(buckets, confidence, result.correct!,
            assisted, evidence.source),
        };
      }
      case 'calculation': {
        if (draft.answer === undefined) throw new Error('Enter the expected piece or empty square.');
        const result = gradeCalculationAttempt(root.fen, draft.tokens, draft.answer);
        return {
          outcome: result.fullyLegal && result.recallCorrect ? 'pass' : 'miss',
          message: result.fullyLegal ? (result.recallCorrect ? 'Legal line and correct recall.' : `Review ${result.probeSquare}.`)
            : `The line first becomes illegal at move ${result.firstErrorIndex + 1}.`,
          replay: result.legalPrefixMoves.map(move => move.uci),
        };
      }
      case 'recall': return this.gradeRecall(root, draft);
      case 'rematch':
      case 'endgame': return this.gradeEngineLine(attempt, tabId, draft);
    }
  }

  private gradeRecall(root: PositionRef, draft: Extract<ExerciseDraft, { kind: 'recall' }>): Grade {
    const graph = compileRepertoireGraph(Object.values(this.storage.repertoire.lines), draft.repertoireId, root.side);
    let board = parseFen(root.fen)!;
    let visited: readonly string[] = [];
    const replay: string[] = [];
    let learnerMoves = 0;
    let cursor = 0;
    for (let index = 0; index < 256; index++) {
      const edges = graph.nodes[canonicalPositionKey(board)] ?? [];
      const learnersTurn = board.turn === root.side;
      if (!edges.length) return { outcome: learnerMoves ? 'pass' : 'inconclusive', message: 'End of saved line.', replay };
      const uci = learnersTurn ? draft.line[cursor++] : edges[0].uci;
      if (!uci) break;
      if (learnersTurn) learnerMoves++;
      else if (draft.line[cursor] === uci) cursor++;
      const result = stepOpeningRecall(graph, toFen(board), uci, learnersTurn, visited);
      if (result.status === 'cycle') return { outcome: 'pass', message: 'Reached a repeated position.', replay };
      if (result.status !== 'continue') return { outcome: 'miss', message: 'This move leaves the saved repertoire.', replay };
      visited = result.visitedKeys;
      board = applyUciMove(board, uci)!.board;
      replay.push(uci);
    }
    return { outcome: 'inconclusive', message: 'Continue the saved line.', continuation: replay };
  }

  private async gradeEngineLine(
    attempt: ExerciseAttempt, tabId: number, draft: Extract<ExerciseDraft, { kind: 'rematch' | 'endgame' }>,
  ): Promise<Grade> {
    const { root } = attempt;
    const endgame = draft.kind === 'endgame';
    let board = parseFen(root.fen)!;
    if (board.turn !== root.side) throw new Error('Start from a position where it is your turn.');
    let evaluation = await this.evaluate(attempt, tabId, root.fen);
    const target = endgame && evaluation.evidence ? determineEndgameTarget(evaluation.evidence, root.side) : null;
    if (endgame && !target) throw new Error('No verified win or hold target is available.');
    let usedEstimate = Boolean(endgame && evaluation.evidence?.source !== 'syzygy');
    const history = [canonicalPositionKey(board)];
    const evidence = evaluation.evidence ? [evaluation.evidence] : [];
    const replay: string[] = [];
    if (!draft.line.length) return { outcome: 'inconclusive', message: 'Play a move on the practice board.' };
    let cursor = 0;
    for (let turnIndex = 0; turnIndex < (endgame ? 5 : 3); turnIndex++) {
      const uci = draft.line[cursor++];
      if (!uci) return { outcome: 'inconclusive', message: 'Continue from the engine reply.', continuation: replay };
      const before = toFen(board);
      const played = applyUciMove(board, uci);
      if (!played) return { outcome: 'miss', message: 'Play a legal move.', replay, evidence };
      board = played.board;
      replay.push(played.move.uci);
      history.push(canonicalPositionKey(board));
      let next = await this.evaluate(attempt, tabId, toFen(board));
      if (endgame && target) {
        const test = () => evaluateEndgameTurn({
          target, turnIndex, boardAfterMove: board, canonicalHistory: history,
          evidence: next.evidence, viewerSide: root.side, usedEstimateSoFar: usedEstimate,
        });
        let result = test();
        if (result.needsReconfirm) {
          next = await this.evaluate(attempt, tabId, toFen(board), 1, true);
          result = test();
        }
        usedEstimate ||= result.source === 'stockfish_estimate';
        if (next.evidence) evidence.push(next.evidence);
        if (result.status !== 'continue') return {
          outcome: result.status, evidence, replay,
          message: `${result.verified ? 'Verified outcome' : 'Stockfish estimate'}: ${result.result ?? 'unavailable'}.`,
        };
      } else {
        const result = evaluateRematchTurn(before, uci, evaluation.evidence, next.evidence, turnIndex);
        if (next.evidence) evidence.push(next.evidence);
        if (result.status !== 'continue') return { outcome: result.status, message: result.nextStepPrompt, evidence, replay };
      }
      const reply = next.reply && applyUciMove(board, next.reply);
      if (!reply) break;
      const submittedReply = draft.line[cursor];
      const matchedReply = submittedReply === reply.move.uci;
      if (matchedReply) cursor++;
      board = reply.board;
      replay.push(reply.move.uci);
      history.push(canonicalPositionKey(board));
      if (!matchedReply && (!submittedReply || applyUciMove(played.board, submittedReply))) {
        return { outcome: 'inconclusive', message: 'Continue from the engine reply.', continuation: replay };
      }
      evaluation = await this.evaluate(attempt, tabId, toFen(board));
    }
    return { outcome: 'inconclusive', message: 'The engine could not grade the entire line.', evidence, replay };
  }
}
