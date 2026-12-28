import { formatScore, scoreToEvalBarPercent, type Score } from '@cratemate/shared';

interface Props {
  score: Score | null;
  turn: 'w' | 'b';
}

export function EvalBar({ score, turn }: Props) {
  const whitePct = scoreToEvalBarPercent(score ?? undefined, turn);
  const label = score ? formatScore(turn === 'w' ? score : { type: score.type, value: -score.value }) : '0.00';
  const whiteLeading = whitePct >= 50;

  return (
    <div class="cm-eval-wrap" title={`Eval: ${label}`}>
      <div class="cm-eval-white" style={{ height: `${whitePct.toFixed(1)}%` }} />
      <span class={`cm-eval-label ${whiteLeading ? 'bottom' : 'top'}`}>{label}</span>
    </div>
  );
}
