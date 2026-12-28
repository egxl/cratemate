//! Fixed autoqueue state machine (resolves original Chesshook's NaN retry bug).

export class AutoQueue {
  private lastGamePath: string | null = null;
  private attempts = 0;
  private lastAttemptMs = 0;
  private readonly maxAttempts = 10;

  reset(): void {
    this.lastGamePath = null;
    this.attempts = 0;
  }

  tryRequeue(enabled: boolean, gameOver: boolean): void {
    if (!enabled || !gameOver) {
      this.reset();
      return;
    }

    const now = Date.now();
    if (now - this.lastAttemptMs < 1200) return;

    const path = window.location.pathname;
    if (this.lastGamePath !== path) {
      this.lastGamePath = path;
      this.attempts = 0;
    }

    if (this.attempts >= this.maxAttempts) return;
    this.lastAttemptMs = now;
    this.attempts += 1;

    // Resilient selector set for "New Game" tab + Play button.
    const directNewBtn = document.querySelector(
      '[data-cy="game-over-modal-new-game-button"], button[data-tab="newGame"]',
    ) as HTMLElement | null;
    if (directNewBtn) {
      directNewBtn.click();
      return;
    }

    const newTab = document.querySelector('div.tabs-tab:nth-child(2)') as HTMLElement | null;
    newTab?.click();
    const startBtn = document.querySelector(
      '.create-game-component > button:nth-child(2), .create-game-component button.cc-button-primary',
    ) as HTMLElement | null;
    startBtn?.click();
  }
}
