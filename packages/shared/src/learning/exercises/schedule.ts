import type { ReviewCard } from './types';
export function advanceReviewCard(card: ReviewCard, outcome: 'pass' | 'miss' | 'skip', attemptId: string, nowMs: number, assisted: boolean): ReviewCard {
  if (card.lastAttemptId === attemptId) return card;
  if (outcome === 'miss') return { ...card, stage: 0, dueAt: nowMs + 600_000, lastAttemptId: attemptId };
  if (outcome === 'pass' && !assisted) {
    const stage = Math.min(4, card.stage + 1) as ReviewCard['stage'];
    return { ...card, stage, dueAt: nowMs + [1, 3, 7, 14][stage - 1]! * 86_400_000, lastAttemptId: attemptId };
  }
  return { ...card, lastAttemptId: attemptId };
}
export function getDueReviewCards(cards: ReviewCard[], nowMs: number): ReviewCard[] { return cards.filter(card => card.dueAt <= nowMs); }
