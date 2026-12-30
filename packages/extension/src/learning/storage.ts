import type { LearningGameSummary, PracticeStoreState, RepertoireStoreState } from '@cratemate/shared';

export const LEARNING_KEYS = {
  history: 'cratemate_learning_history_v1',
  practice: 'cratemate_practice_v1',
  repertoire: 'cratemate_repertoire_v1',
} as const;
export type LearningScope = keyof typeof LEARNING_KEYS;

interface StorageArea {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
}

const emptyPractice = (): PracticeStoreState => ({
  version: 1, attempts: {}, results: {}, reviewCards: {}, calibration: [],
});
const emptyRepertoire = (): RepertoireStoreState => ({ version: 1, lines: {} });

export class LearningStorage {
  history: LearningGameSummary[] = [];
  practice = emptyPractice();
  repertoire = emptyRepertoire();
  storageError: string | null = null;
  private tail = Promise.resolve();
  private errors = new Map<LearningScope | 'load', string>();

  constructor(private area: StorageArea, private onChange: () => void = () => {}) {}

  load(): Promise<void> {
    return this.enqueue(async () => {
      try {
        const values = await this.area.get(Object.values(LEARNING_KEYS));
        const history = values[LEARNING_KEYS.history];
        const practice = values[LEARNING_KEYS.practice] as PracticeStoreState | undefined;
        const repertoire = values[LEARNING_KEYS.repertoire] as RepertoireStoreState | undefined;
        if (Array.isArray(history)) this.history = history.slice(-20);
        if (practice?.version === 1) this.practice = { ...emptyPractice(), ...practice };
        if (repertoire?.version === 1) this.repertoire = { ...emptyRepertoire(), ...repertoire };
        this.errors.delete('load');
      } catch (error) {
        this.errors.set('load', `Could not load learning data: ${String(error)}`);
      }
      this.publish();
    });
  }

  updatePractice(update: (state: PracticeStoreState) => PracticeStoreState): Promise<void> {
    return this.write('practice', () => { this.practice = update(this.practice); });
  }

  updateRepertoire(update: (state: RepertoireStoreState) => RepertoireStoreState): Promise<void> {
    return this.write('repertoire', () => { this.repertoire = update(this.repertoire); });
  }

  saveGame(summary: LearningGameSummary): Promise<void> {
    return this.write('history', () => {
      const index = this.history.findIndex(game => game.gameId === summary.gameId);
      this.history = [...this.history];
      if (index >= 0) this.history[index] = summary;
      else this.history = [...this.history, summary].slice(-20);
    });
  }

  clear(scope: LearningScope): Promise<void> {
    return this.write(scope, () => {
      switch (scope) {
        case 'history': this.history = []; break;
        case 'practice': this.practice = emptyPractice(); break;
        case 'repertoire': this.repertoire = emptyRepertoire(); break;
      }
    });
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const pending = this.tail.then(operation);
    this.tail = pending.catch(() => {});
    return pending;
  }

  private write(scope: LearningScope, mutate: () => void): Promise<void> {
    return this.enqueue(async () => {
      mutate();
      try {
        // A failed read must never cause a later write to replace unseen saved data.
        if (this.errors.has('load')) throw new Error('saved data could not be loaded');
        await this.area.set({ [LEARNING_KEYS[scope]]: this[scope] });
        this.errors.delete(scope);
      } catch (error) {
        this.errors.set(scope, `Could not save learning ${scope}: ${String(error)}`);
      }
      this.publish();
    });
  }

  private publish(): void {
    this.storageError = [...this.errors.values()].join(' ') || null;
    this.onChange();
  }
}
