import type { Color } from '../board';
import type { Score, EndgameTbInfo } from '../../protocol';
import { negateScore, scoreWinPercent } from '../quality';
import type { CalibrationBucket, ExerciseEvidence } from './types';
export type EvalBand = 'worse' | 'equal' | 'better';
export function classifyEvalBand(input: { score?: Score; tb?: EndgameTbInfo; stm: Color }, viewerSide: Color): EvalBand | null {
  const wdl = input.tb?.wdl;
  if (wdl === 'draw') return 'equal';
  if (wdl === 'win' || wdl === 'loss') return (wdl === 'win') === (input.stm === viewerSide) ? 'better' : 'worse';
  if (!input.score) return null;
  const pct = scoreWinPercent(input.stm === viewerSide ? input.score : negateScore(input.score));
  return pct < 45 ? 'worse' : pct > 55 ? 'better' : 'equal';
}
export function gradeConfidencePrediction(input: { score?: Score; tb?: EndgameTbInfo; stm: Color }, viewerSide: Color, prediction: EvalBand) {
  const actual = classifyEvalBand(input, viewerSide);
  return { actual, correct: actual === null ? null : actual === prediction };
}
export function updateCalibrationBuckets(buckets: CalibrationBucket[], confidence: 50 | 75 | 95, correct: boolean, assisted: boolean, source: ExerciseEvidence['source']): CalibrationBucket[] {
  const index = buckets.findIndex(b => b.confidence === confidence && b.assisted === assisted && b.source === source);
  const old = index < 0 ? undefined : buckets[index];
  const sampleCount = (old?.sampleCount ?? 0) + 1, correctCount = (old?.correctCount ?? 0) + Number(correct);
  const observedRate = correctCount / sampleCount * 100;
  const next = { confidence, assisted, source, sampleCount, correctCount, observedRate, calibrationGap: observedRate - confidence };
  if (index < 0) return [...buckets, next];
  return buckets.map((b, i) => i === index ? next : b);
}
