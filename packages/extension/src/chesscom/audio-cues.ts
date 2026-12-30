export type LearningCueKind = 'critical' | 'blunder' | 'brilliant';

export class LearningAudioCues {
  private context: AudioContext | null = null;
  private unlocked = false;
  private seen = new Set<string>();
  private active = new Set<OscillatorNode>();

  constructor() {
    if (typeof document === 'undefined') return;
    const unlock = () => {
      try {
        const Audio = globalThis.AudioContext;
        if (!Audio) return;
        this.context ??= new Audio();
        void this.context.resume().catch(() => {});
        this.unlocked = true;
      } catch { /* Audio is optional. */ }
    };
    document.addEventListener('pointerdown', unlock, { once: true });
    document.addEventListener('keydown', unlock, { once: true });
  }

  play(kind: LearningCueKind, dedupeKey: string, enabled: boolean, volume: number): void {
    if (!enabled || !this.unlocked || !this.context || this.seen.has(dedupeKey)) return;
    this.seen.add(dedupeKey);
    try {
      const oscillator = this.context.createOscillator();
      const gain = this.context.createGain();
      oscillator.frequency.value = kind === 'critical' ? 660 : kind === 'blunder' ? 220 : 880;
      gain.gain.value = Math.max(0, Math.min(1, volume)) * 0.15;
      oscillator.connect(gain);
      gain.connect(this.context.destination);
      this.active.add(oscillator);
      oscillator.onended = () => { this.active.delete(oscillator); oscillator.disconnect(); gain.disconnect(); };
      oscillator.start();
      oscillator.stop(this.context.currentTime + 0.18);
    } catch { /* Audio is optional. */ }
  }

  silence(): void {
    for (const node of this.active) {
      try { node.stop(); node.disconnect(); } catch { /* Already stopped. */ }
    }
    this.active.clear();
  }
}
