import type { EndgameTbInfo, PvSummary, ServerMessage } from '@cratemate/shared';

export type JobPriority = 'current_board' | 'interrupted_grade' | 'committed_exercise' | 'optional_probe';
export type EngineRoute = 'learning_analyze' | 'analyze' | 'grade_move' | 'practice_eval' | 'wasm';
export interface FenEvaluation {
  bestUci: string | null;
  pv1?: PvSummary;
  pv2?: PvSummary;
  depth: number;
  source: 'stockfish_native' | 'stockfish_wasm' | 'syzygy';
  tb?: EndgameTbInfo;
}
export interface EngineResult {
  evaluation?: FenEvaluation;
  quality?: Extract<ServerMessage, { type: 'move_quality' }>;
  bookStatus?: 'hit' | 'miss' | 'unknown';
}
export interface EngineJob {
  key: string;
  fen: string;
  tabId: number;
  priority: JobPriority;
  kind: 'analyze' | 'grade_move' | 'practice_eval';
  generation?: number;
  prevFen?: string;
  playedUci?: string;
  multipv?: number;
  movetimeMs?: number;
  onUpdate?: (evaluation: FenEvaluation, bookStatus?: EngineResult['bookStatus']) => void;
}

const priority: Record<JobPriority, number> = {
  current_board: 0, interrupted_grade: 1, committed_exercise: 2, optional_probe: 3,
};

interface PendingJob {
  job: EngineJob;
  route: EngineRoute;
  epoch: number;
  abort: AbortController;
  promise: Promise<EngineResult | undefined>;
  resolve: (result: EngineResult | undefined) => void;
  reject: (error: unknown) => void;
}

export class EngineScheduler {
  private cache = new Map<string, FenEvaluation>();
  private queue: PendingJob[] = [];
  private active = new Set<PendingJob>();
  private epoch = 0;
  private generation = 0;
  private backend: 'rust' | 'wasm' | 'offline' = 'offline';
  private capabilities = new Set<string>();
  private pumpScheduled = false;

  constructor(
    private execute: (job: EngineJob, route: EngineRoute, signal: AbortSignal, scopedStop: boolean) => Promise<EngineResult>,
    private cacheSize = 128,
  ) {}

  configure(backend: typeof this.backend, capabilities: readonly string[], epoch: number): void {
    if (this.backend !== backend || this.epoch !== epoch) {
      this.cancelAll();
      this.cache.clear();
    }
    this.backend = backend;
    this.capabilities = new Set(capabilities);
    this.epoch = epoch;
  }

  nextGeneration(): number {
    this.generation++;
    this.cancelWhere(item => item.job.generation !== undefined && item.job.generation !== this.generation);
    return this.generation;
  }

  cancelAll(): void {
    this.cancelWhere(() => true);
  }

  getCached(fen: string): FenEvaluation | undefined {
    const entry = this.cache.get(fen);
    if (entry) {
      this.cache.delete(fen);
      this.cache.set(fen, entry);
    }
    return entry;
  }

  schedule(job: EngineJob): Promise<EngineResult | undefined> {
    if (this.backend === 'offline' || (job.generation !== undefined && job.generation !== this.generation)) {
      return Promise.resolve(undefined);
    }
    const duplicate = [...this.active, ...this.queue].find(item =>
      !item.abort.signal.aborted && item.job.tabId === job.tabId && item.job.key === job.key &&
      item.job.kind === job.kind && item.job.fen === job.fen && item.job.generation === job.generation);
    if (duplicate) return duplicate.promise;
    let resolve!: PendingJob['resolve'];
    let reject!: PendingJob['reject'];
    const promise = new Promise<EngineResult | undefined>((yes, no) => { resolve = yes; reject = no; });
    this.queue.push({ job, route: this.route(job), epoch: this.epoch, abort: new AbortController(), promise, resolve, reject });
    this.queue.sort((a, b) => priority[a.job.priority] - priority[b.job.priority]);
    this.pump();
    return promise;
  }

  private route(job: EngineJob): EngineRoute {
    if (this.backend === 'wasm') return 'wasm';
    if (job.kind === 'analyze') return this.capabilities.has('learning_v1') ? 'learning_analyze' : 'analyze';
    if (job.kind === 'grade_move' && this.capabilities.has('grade_v1')) return 'grade_move';
    if (job.kind === 'practice_eval' && this.capabilities.has('practice_eval_v1')) return 'practice_eval';
    return 'analyze';
  }

  private cancelWhere(predicate: (item: PendingJob) => boolean): void {
    this.queue = this.queue.filter(item => {
      if (!predicate(item)) return true;
      item.resolve(undefined);
      return false;
    });
    for (const item of this.active) {
      if (!predicate(item)) continue;
      item.abort.abort();
      item.resolve(undefined);
    }
  }

  private canRun(item: PendingJob): boolean {
    if (item.route === 'wasm' || [...this.active].some(active => active.route === 'wasm')) {
      return this.active.size === 0;
    }
    // Legacy analysis uses the same Rust slot for every FEN search.
    const isSearch = (route: EngineRoute) => route === 'analyze' || route === 'learning_analyze';
    return ![...this.active].some(active => isSearch(active.route) === isSearch(item.route));
  }

  private pump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      for (let index = 0; index < this.queue.length;) {
        const item = this.queue[index];
        if (!this.canRun(item)) {
          index++;
          continue;
        }
        this.queue.splice(index, 1);
        this.active.add(item);
        void this.run(item);
      }
    });
  }

  private async run(item: PendingJob): Promise<void> {
    try {
      const result = await this.execute(item.job, item.route, item.abort.signal, this.capabilities.has('scoped_stop_v1'));
      if (item.abort.signal.aborted || item.epoch !== this.epoch) {
        item.resolve(undefined);
        return;
      }
      const evaluation = result.evaluation;
      if (evaluation && evaluation.depth >= (this.cache.get(item.job.fen)?.depth ?? 0)) {
        this.cache.delete(item.job.fen);
        this.cache.set(item.job.fen, evaluation);
        if (this.cache.size > this.cacheSize) this.cache.delete(this.cache.keys().next().value!);
      }
      item.resolve(result);
    } catch (error) {
      if (item.abort.signal.aborted) item.resolve(undefined);
      else item.reject(error);
    } finally {
      this.active.delete(item);
      this.pump();
    }
  }
}
