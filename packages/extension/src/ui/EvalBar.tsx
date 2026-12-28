import { formatScore, scoreToEvalBarPercent, type Score } from '@cratemate/shared';

interface Props {
  score: Score | null;
  turn: 'w' | 'b';
  orientation?: 'vertical' | 'horizontal';
}

export function EvalBar({ score, turn, orientation = 'vertical' }: Props) {
  const whitePct = scoreToEvalBarPercent(score ?? undefined, turn);
  const label = score ? formatScore(turn === 'w' ? score : { type: score.type, value: -score.value }) : '0.00';
  const whiteLeading = whitePct >= 50;

  return (
    <div class={`cm-eval-wrap ${orientation}`} title={`Eval: ${label}`} role="img" aria-label={`Evaluation ${label}`}>
      {orientation === 'horizontal' ? (
        <>
          <span class="cm-eval-label-inline">{label}</span>
          <div class="cm-eval-track">
            <div class="cm-eval-white" style={{ width: `${whitePct.toFixed(1)}%` }} />
          </div>
          <span class="cm-eval-turn">{turn === 'w' ? 'White' : 'Black'} to move</span>
        </>
      ) : (
        <>
          <div class="cm-eval-white" style={{ height: `${whitePct.toFixed(1)}%` }} />
          <span class={`cm-eval-label ${whiteLeading ? 'bottom' : 'top'}`}>{label}</span>
        </>
      )}
    </div>
  );
}
