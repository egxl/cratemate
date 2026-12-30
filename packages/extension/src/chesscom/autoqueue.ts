import { getMoveGeneration } from './pointer-driver';

const NEW_TIME_CONTROL_LABEL =
  /^new\s+(?:\d+(?:\/\d+)?\s*(?:sec|secs|second|seconds|min|mins|minute|minutes)\b|\d+(?:\/\d+)?\s*\|\s*\d+\b)/i;
const MODAL_POLL_MS = 200;
const MIN_MODAL_GRACE_MS = 2000;

function isAvailable(element: HTMLElement): boolean {
  const visibility = element.ownerDocument.defaultView?.getComputedStyle(element).visibility;
  return !element.matches(':disabled, [disabled], [aria-disabled="true"]') &&
    element.getClientRects().length > 0 && visibility !== 'hidden' && visibility !== 'collapse';
}

/** Only the game-over modal's time-control button is safe to activate automatically. */
export function findAutoQueueTarget(doc: Document): HTMLElement | null {
  const candidates = [
    ...doc.querySelectorAll<HTMLElement>('[data-cy="game-over-modal-new-game-button"]'),
    ...doc.querySelectorAll<HTMLElement>('[class*="game-over"] button'),
  ];
  return (
    candidates.find((button) => {
      const label = (button.textContent ?? '').trim().replace(/\s+/g, ' ');
      return NEW_TIME_CONTROL_LABEL.test(label) && isAvailable(button);
    }) ?? null
  );
}

export class AutoQueue {
  private generation = 0;
  private timeout: number | null = null;
  private interval: number | null = null;
  private host: HTMLElement | null = null;
  private statusText: HTMLSpanElement | null = null;
  private completedGame = false;
  private hadLiveGame = false;

  private showStatus(message: string): void {
    if (!document.body) return;
    if (!this.host) {
      this.host = document.createElement('div');
      this.host.dataset.cratemateAutoQueue = 'true';
      const shadow = this.host.attachShadow({ mode: 'closed' });
      document.body.append(this.host);
      const style = document.createElement('style');
      style.textContent = ':host{position:fixed;z-index:2147483647;right:18px;bottom:18px;font:13px system-ui;color:#f8fafc}.box{display:flex;gap:12px;align-items:center;padding:10px 12px;border:1px solid #475569;border-radius:10px;background:#0f172a;box-shadow:0 8px 24px #0006}.cancel{border:0;border-radius:6px;padding:5px 8px;background:#334155;color:inherit;cursor:pointer}';
      const box = document.createElement('div');
      box.className = 'box';
      const text = document.createElement('span');
      text.dataset.status = 'true';
      this.statusText = text;
      const cancel = document.createElement('button');
      cancel.className = 'cancel';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => this.cancel());
      box.append(text, cancel);
      shadow.append(style, box);
    }
    if (this.statusText) this.statusText.textContent = message;
  }

  private hideStatus(): void {
    this.host?.remove();
    this.host = null;
    this.statusText = null;
  }

  cancel(): void {
    this.generation++;
    if (this.timeout !== null) window.clearTimeout(this.timeout);
    if (this.interval !== null) window.clearInterval(this.interval);
    this.timeout = null;
    this.interval = null;
    this.hideStatus();
    this.completedGame = true;
  }

  reset(): void {
    this.cancel();
    this.completedGame = false;
    this.hadLiveGame = false;
  }

  update(enabled: boolean, gameOver: boolean, boardMode: string, delaySeconds: number, puzzleMode: boolean, legitMode: boolean): void {
    const routeAllowed = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:game\/|(?:play\/online|live)(?:\/|$))/i.test(window.location.pathname);
    if (!enabled || puzzleMode || legitMode || !routeAllowed) {
      this.reset();
      return;
    }
    if (!gameOver) {
      if (boardMode !== 'playing') {
        this.reset();
        return;
      }
      this.hadLiveGame = true;
      if (this.completedGame) {
        if (this.timeout !== null) window.clearTimeout(this.timeout);
        if (this.interval !== null) window.clearInterval(this.interval);
        this.timeout = null;
        this.interval = null;
        this.completedGame = false;
        this.hideStatus();
      }
      return;
    }
    if (boardMode === 'passive-observing') {
      this.reset();
      return;
    }
    if (!this.hadLiveGame || this.completedGame) return;

    this.completedGame = true;
    const generation = this.generation;
    const moveGeneration = getMoveGeneration();
    const valid = () => generation === this.generation && moveGeneration === getMoveGeneration();
    const gamePath = window.location.pathname;
    const delayMs = Math.max(0, delaySeconds) * 1000;
    const now = Date.now();
    const deadline = now + delayMs;
    const retryUntil = now + Math.max(delayMs, MIN_MODAL_GRACE_MS);
    const render = () => { if (valid()) this.showStatus(`Next game in ${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s`); };
    render();
    this.interval = window.setInterval(render, 250);
    const attemptClick = () => {
      if (!valid()) return;
      if (this.interval !== null) window.clearInterval(this.interval);
      this.interval = null;
      this.timeout = null;
      if (window.location.pathname !== gamePath) return this.reset();
      const target = findAutoQueueTarget(document);
      if (target) {
        this.hideStatus();
        target.click();
        return;
      }
      if (Date.now() < retryUntil) {
        this.timeout = window.setTimeout(attemptClick, MODAL_POLL_MS);
        return;
      }
      this.showStatus('Auto Next stopped. New game button unavailable.');
    };
    this.timeout = window.setTimeout(attemptClick, delayMs);
  }
}
