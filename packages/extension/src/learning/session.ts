import {
  applyUciMove, boardsMatchNormalized, STARTING_FEN, buildHintStep, canonicalPositionKey, computeGameAccuracy,
  computeLiveLearningSnapshot, negateScore, parseFen, resolveEffectiveMode, scoreWinPercent, uciToSan,
  type CratemateConfig, type EndgameTbInfo, type LearningGameSummary, type MoveQualityEvaluation,
  type PvCandidate, type QualityClass, type Score,
} from '@cratemate/shared';
import {
  createEmptyQualityCounts, createInitialLearningState, type BoardStatePayload, type LearningRuntimeState,
  type MistakeEntry, type SharedState,
} from '../ui/messages';

export interface LearningPly {
  key: string;
  ply: number;
  prevFen: string;
  fen: string;
  uci: string;
  san: string;
  side: 'w' | 'b';
  elapsedMs: number | null;
  ts: number;
  grade?: MoveQualityEvaluation;
}
interface SessionEngineUpdate {
  pvs?: PvCandidate[];
  score?: Score | null;
  tb?: EndgameTbInfo;
  bookStatus?: 'hit' | 'miss' | 'unknown';
}

export class LearningSession {
  readonly ledger = new Map<string, LearningPly>();
  private positionByPly = new Map<number, string>();
  private evalByPly = new Map<number, Score>();
  private hints = new Map<string, Set<number>>();
  private board: BoardStatePayload | null = null;
  private current: LearningPly | undefined;
  private branch = 0;
  private branchedAt: number | null = null;
  private activePlies = new Map<number, LearningPly>();
  private frozenHint: { best: string; score: Score | null; second: Score | null } | null = null;
  private turnStarted = 0;
  private engine: SessionEngineUpdate = {};
  private finalizedAt: number | undefined;
  private history: LearningGameSummary[] = [];
  private leftBookPly: number | null = null;
  private hintFen: string | null = null;
  state: LearningRuntimeState;

  constructor(
    private config: CratemateConfig,
    private save: (summary: LearningGameSummary) => void = () => {},
    private monotonic: () => number = () => performance.now(),
    private now: () => number = Date.now,
  ) {
    this.state = createInitialLearningState(config);
  }

  get currentQuality(): SharedState['lastQuality'] {
    const grade = this.current?.grade;
    return this.current && grade
      ? { uci: this.current.uci, classification: grade.classification, winProbLoss: grade.winProbLoss }
      : null;
  }

  get currentPly(): LearningPly | undefined { return this.current; }

  configure(config: CratemateConfig, history = this.history): void {
    this.config = config;
    this.history = history;
    this.recompute();
  }

  updateBoard(next: BoardStatePayload): LearningPly | undefined {
    const parsed = parseFen(next.fen);
    if (!parsed) return undefined;
    let previous = this.board;
    const freshGame = !previous || next.eventKind === 'reset' ||
      (next.gameId && this.state.gameId !== next.gameId) ||
      (next.boardInstanceId && previous.boardInstanceId && next.boardInstanceId !== previous.boardInstanceId);
    if (freshGame) {
      this.ledger.clear();
      this.activePlies.clear();
      this.branchedAt = null;
      this.positionByPly.clear();
      this.evalByPly.clear();
      this.hints.clear();
      this.branch = 0;
      this.current = undefined;
      this.finalizedAt = undefined;
      this.leftBookPly = null;
      this.hintFen = null;
      this.state = createInitialLearningState(this.config);
      this.state.gameId = next.gameId || `board-${this.now()}`;
      previous = null;
    }

    const changed = !previous || previous.fen !== next.fen || previous.plyCount !== next.plyCount;
    const now = this.monotonic();
    let added: LearningPly | undefined;
    if (changed) {
      const before = previous && parseFen(previous.fen);
      const applied = before && next.lastMoveUci && applyUciMove(before, next.lastMoveUci);
      const verified = previous && before && applied && next.lastMoveUci &&
        next.plyCount === previous.plyCount + 1 && next.prevFen === previous.fen &&
        boardsMatchNormalized(applied.board, parsed) &&
        (next.eventKind === 'move' || next.eventKind === undefined ||
          (next.eventKind === 'sync' && next.historyUci.length === previous.historyUci.length + 1 &&
            next.historyUci.at(-1) === next.lastMoveUci &&
            previous.historyUci.every((uci, index) => next.historyUci[index] === uci)));
      if (!verified && previous && next.plyCount <= previous.plyCount && next.eventKind !== 'flip') {
        this.branchedAt = Math.min(this.branchedAt ?? next.plyCount, next.plyCount);
      }
      if (verified && this.branchedAt !== null) {
        for (const ply of this.positionByPly.keys()) if (ply > this.branchedAt) this.positionByPly.delete(ply);
        for (const ply of this.activePlies.keys()) if (ply > this.branchedAt) this.activePlies.delete(ply);
        for (const ply of this.evalByPly.keys()) if (ply > this.branchedAt) this.evalByPly.delete(ply);
        this.branchedAt = null;
        this.branch++;
      }
      this.current = undefined;
      if (verified && previous) {
        const key = JSON.stringify([this.state.gameId, this.branch, next.plyCount, next.fen]);
        const existing = this.ledger.get(key);
        if (existing) this.current = existing;
        else {
          const side = before.turn;
          const elapsed = previous.eventKind === 'navigation' ? NaN : now - this.turnStarted;
          added = {
            key, ply: next.plyCount, prevFen: previous.fen, fen: next.fen, uci: next.lastMoveUci!,
            san: uciToSan(before, next.lastMoveUci!) ?? next.lastMoveUci!,
            side, ts: this.now(),
            elapsedMs: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : this.clockDelta(previous, next, side),
          };
          this.ledger.set(key, added);
          this.activePlies.set(added.ply, added);
          this.current = added;
        }
      }
      if (!verified && (freshGame || next.eventKind === 'load' || next.eventKind === 'navigation')) {
        this.seedHistory(next, parsed);
      }
      this.positionByPly.set(next.plyCount, canonicalPositionKey(parsed));
      this.turnStarted = now;
      this.engine = {};
      this.state.hintStep = 0;
      this.state.hintData = null;
      this.state.previewReviewId = null;
      this.hintFen = null;
      this.frozenHint = null;
    }
    this.board = { ...next, playingAs: next.playingAs ?? previous?.playingAs ?? null };
    this.recompute();
    if (next.gameOver) this.finalize();
    return added;
  }

  updateEngine(update: SessionEngineUpdate): void {
    this.engine = { ...this.engine, ...update };
    if (this.board && update.bookStatus === 'miss' && this.leftBookPly === null) {
      this.leftBookPly = this.board.plyCount;
    }
    const score = update.score ?? update.pvs?.[0]?.score;
    if (score && this.board) this.recordScore(this.board.plyCount, this.board.turn, score);
    this.recompute();
  }

  grade(key: string, evaluation: MoveQualityEvaluation, evalAfter?: Score): boolean {
    const ply = this.ledger.get(key);
    if (!ply) return false;
    ply.grade = evaluation;
    if (evalAfter && this.activePlies.get(ply.ply) === ply) this.recordScore(ply.ply, ply.side === 'w' ? 'b' : 'w', evalAfter);
    this.recompute();
    if (this.board?.gameOver || this.finalizedAt !== undefined) this.finalize(true);
    return true;
  }

  requestHint(bestUci: string | null, step?: 1 | 2 | 3): boolean {
    if (!this.board || !bestUci || this.board.gameOver || !this.state.effectiveMode.learningFeaturesActive) return false;
    const nextStep = step ?? Math.min(3, this.state.hintStep + 1) as 1 | 2 | 3;
    if (nextStep < this.state.hintStep || nextStep > this.state.hintStep + 1) return false;
    const seen = this.hints.get(this.board.fen) ?? new Set<number>();
    if (!seen.has(nextStep) && this.state.hintLimit > 0 && this.state.hintsUsedThisGame >= this.state.hintLimit) {
      return false;
    }
    const basis = this.frozenHint ?? { best: bestUci, score: this.engine.score ?? null, second: this.engine.pvs?.[1]?.score ?? null };
    const hint = buildHintStep(this.board.fen, basis.best, basis.score, basis.second, nextStep);
    if (!hint) return false;
    if (!seen.has(nextStep)) this.state.hintsUsedThisGame++;
    seen.add(nextStep);
    this.hints.set(this.board.fen, seen);
    this.frozenHint = basis;
    this.hintFen = this.board.fen;
    this.state.hintStep = nextStep;
    this.state.hintData = hint;
    return true;
  }

  preview(reviewId: string | null): void {
    this.state.previewReviewId = this.state.mistakes.some(mistake => mistake.reviewId === reviewId) ? reviewId : null;
  }

  private seedHistory(next: BoardStatePayload, current: NonNullable<ReturnType<typeof parseFen>>): void {
    if (next.historyUci.length !== next.plyCount) return;
    let board = parseFen(STARTING_FEN)!;
    const positions = [canonicalPositionKey(board)];
    for (const uci of next.historyUci) {
      const applied = applyUciMove(board, uci);
      if (!applied) return;
      board = applied.board;
      positions.push(canonicalPositionKey(board));
    }
    if (!boardsMatchNormalized(board, current)) return;
    this.positionByPly = new Map(positions.map((key, ply) => [ply, key]));
  }

  private recordScore(ply: number, turn: 'w' | 'b', score: Score): void {
    this.evalByPly.set(ply, turn === 'w' ? score : negateScore(score));
  }

  private clockDelta(before: BoardStatePayload, after: BoardStatePayload, side: 'w' | 'b'): number | null {
    if (!before.clocks || !after.clocks) return null;
    const clock = side === 'w' ? 'wtime_ms' : 'btime_ms';
    const increment = side === 'w' ? 'winc_ms' : 'binc_ms';
    const delta = before.clocks[clock] + (before.clocks[increment] ?? 0) - after.clocks[clock];
    return Number.isFinite(delta) && delta >= 0 && before.clocks[clock] >= 0 && after.clocks[clock] >= 0 ? delta : null;
  }

  private recompute(): void {
    const board = this.board;
    const state = this.state;
    state.boardMode = board?.boardMode ?? 'playing';
    state.effectiveMode = resolveEffectiveMode(this.config, state.boardMode);
    state.hintLimit = this.config.learningHintLimit;
    if (!board || !state.effectiveMode.learningFeaturesActive) {
      state.snapshot = null;
      state.hintData = null;
      state.hintStep = 0;
      state.audioCueEvent = null;
      return;
    }
    if (this.hintFen !== board.fen) {
      state.hintStep = 0;
      state.hintData = null;
    }
    const side = board.playingAs ?? board.turn;
    const plies = [...this.activePlies.values()].sort((a, b) => a.ply - b.ply);
    const personal = plies.filter(ply => ply.side === side);
    const qualityCounts = createEmptyQualityCounts();
    const losses: number[] = [];
    const mistakes: MistakeEntry[] = [];
    const classes: QualityClass[] = [];
    let lastReview: LearningRuntimeState['lastPlayerMoveReview'] = null;
    for (const ply of personal) {
      const grade = ply.grade;
      if (!grade) continue;
      const bestSan = grade.bestUci ? uciToSan(parseFen(ply.prevFen)!, grade.bestUci) ?? undefined : undefined;
      const review = {
        reviewId: ply.key, ply: ply.ply, prevFen: ply.prevFen, afterFen: ply.fen, uci: ply.uci,
        san: ply.san, bestUci: grade.bestUci, bestSan, classification: grade.classification,
        winProbLoss: grade.winProbLoss, motif: grade.motif,
      };
      lastReview = review;
      classes.push(grade.classification);
      qualityCounts[grade.classification]++;
      losses.push(grade.rawWinProbLoss);
      if (['inaccuracy', 'mistake', 'blunder'].includes(grade.classification)) {
        mistakes.push({ ...review, gameId: state.gameId!, playedUci: ply.uci, playedSan: ply.san,
          side: ply.side, ts: ply.ts, motif: grade.motif ?? 'Positional drift' });
      }
    }
    state.lastPlayerMoveReview = lastReview;
    state.qualityCounts = qualityCounts;
    state.gradedPlies = losses.length;
    state.accuracyPct = computeGameAccuracy(losses);
    state.mistakes = mistakes.reverse();
    state.evalHistory = this.sortedScores().map(([ply, score]) => ({
      ply, whitePct: scoreWinPercent(score),
      scoreLabel: score.type === 'cp' ? (score.value / 100).toFixed(2) : `M${score.value}`,
    }));
    const current = this.current;
    state.snapshot = computeLiveLearningSnapshot({
      fen: board.fen, myColor: side, plyCount: board.plyCount,
      prevFen: current?.prevFen, lastMoveUci: current?.uci, historyUci: board.historyUci,
      canonicalHistory: [...this.positionByPly.entries()].filter(([ply]) => ply <= board.plyCount).sort(([a], [b]) => a - b).map(([, key]) => key),
      pvs: this.engine.pvs, score: this.engine.score, tb: this.engine.tb, clocks: board.clocks,
      criticalGapCp: this.config.learningCriticalGapCp,
      opponentLastClass: current && current.side !== side ? current.grade?.classification : null,
      recentPlayerClasses: classes,
      oppMoveTimesMs: plies.flatMap(ply => ply.side !== side && ply.elapsedMs !== null ? [ply.elapsedMs] : []),
      elapsedMs: current?.side === side ? current.elapsedMs : Math.max(0, this.monotonic() - this.turnStarted),
      isBullet: board.timeControl === 'bullet', isUntimed: !board.clocks, sessionHistory: this.history,
      polyglotBookStatus: this.engine.bookStatus, prevLeftBookPly: this.leftBookPly,
    });
    const kind = current?.grade?.classification;
    state.audioCueEvent = kind === 'blunder' || kind === 'brilliant'
      ? { kind, dedupeKey: `${current!.key}:${kind}` }
      : state.snapshot?.coaching.criticalMoment && this.config.learningCriticalAlert
        ? { kind: 'critical', dedupeKey: `${state.gameId}:${board.plyCount}:critical` } : null;
    state.coachPrompt = current?.side !== side && current ? { label: 'Try: What changed?', exerciseKind: 'changes' } : null;
  }

  private sortedScores(): [number, Score][] {
    return [...this.evalByPly.entries()].sort(([a], [b]) => a - b);
  }

  private finalize(amend = false): void {
    const side = this.board?.playingAs;
    if (!side || !this.state.gameId || !this.state.effectiveMode.learningFeaturesActive) return;
    const moves = [...this.activePlies.values()].filter(ply => ply.side === side).length;
    if (moves < 4 || (this.finalizedAt !== undefined && !amend)) return;
    this.finalizedAt ??= this.now();
    const motifCounts: LearningGameSummary['motifCounts'] = {};
    for (const entry of this.state.mistakes) motifCounts[entry.motif] = (motifCounts[entry.motif] ?? 0) + 1;
    this.save({
      gameId: this.state.gameId, side, finishedAt: this.finalizedAt, accuracyVersion: 1,
      accuracy: this.state.accuracyPct, gradedPlies: this.state.gradedPlies,
      qualityCounts: this.state.qualityCounts, motifCounts,
      whiteEvalSparkline: this.sortedScores().map(([ply, score]) => ({ ply, score })),
    });
  }
}
