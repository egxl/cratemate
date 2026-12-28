//! Fixed autoqueue state machine (resolves original Chesshook's NaN retry bug).

function isAvailable(element: HTMLElement): boolean {
  const visibility = element.ownerDocument.defaultView?.getComputedStyle(element).visibility;
  return (
    !element.matches(':disabled, [disabled], [aria-disabled="true"]') &&
    element.getClientRects().length > 0 &&
    visibility !== 'hidden' &&
    visibility !== 'collapse'
  );
}

export function findAutoQueueTarget(doc: Document): HTMLElement | null {
  const modalButton = Array.from(
    doc.querySelectorAll<HTMLElement>('[data-cy="game-over-modal-new-game-button"]'),
  ).find(isAvailable);
  if (modalButton) return modalButton;

  const modalPrimary = Array.from(
    doc.querySelectorAll<HTMLButtonElement>('[class*="game-over"] button[class*="cc-button-primary"]'),
  ).find((button) => /new\b|play again/i.test(button.textContent ?? '') && isAvailable(button));
  if (modalPrimary) return modalPrimary;

  const tab = Array.from(doc.querySelectorAll<HTMLElement>('[data-tab="newGame"]')).find(isAvailable);
  if (tab && !tab.classList.contains('tabs-active')) return tab;

  const startButtons = Array.from(
    doc.querySelectorAll<HTMLButtonElement>(
      '.new-game-primary button[class*="cc-button-primary"], .create-game-component button[class*="cc-button-primary"]',
    ),
  ).filter(isAvailable);

  return startButtons.find((button) => /start game|play|new/i.test(button.textContent ?? '')) ?? startButtons[0] ?? null;
}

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
    const path = window.location.pathname;
    if (!enabled || !gameOver || !/^\/(?:game\/|(?:play\/online|live)(?:\/|$))/.test(path)) {
      this.reset();
      return;
    }

    const now = Date.now();
    if (now - this.lastAttemptMs < 1200) return;

    if (this.lastGamePath !== path) {
      this.lastGamePath = path;
      this.attempts = 0;
    }

    if (this.attempts >= this.maxAttempts) return;
    this.lastAttemptMs = now;
    this.attempts += 1;

    findAutoQueueTarget(document)?.click();
  }
}
