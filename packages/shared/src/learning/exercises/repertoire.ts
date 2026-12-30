import { parseFen, applyUciMove, canonicalPositionKey } from '../board';
import type { Color } from '../board';
import type { RepertoireLine } from './types';
export interface RepertoireEdge { uci: string; nextKey: string; lineIds: string[] }
export interface RepertoireGraph { repertoireId: string; side: Color; nodes: Record<string, RepertoireEdge[]> }
export function compileRepertoireGraph(lines: RepertoireLine[], repertoireId: string, side: Color): RepertoireGraph {
  const nodes: Record<string, RepertoireEdge[]> = Object.create(null) as Record<string, RepertoireEdge[]>;
  for (const line of lines.filter(l => l.repertoireId === repertoireId && l.side === side)) {
    let board = parseFen(line.originFen); if (!board) continue;
    for (const uci of line.moves) {
      const key = canonicalPositionKey(board), result = applyUciMove(board, uci); if (!result) break;
      const nextKey = canonicalPositionKey(result.board), edges = nodes[key] ?? (nodes[key] = []);
      const edge = edges.find(e => e.uci === result.move.uci && e.nextKey === nextKey);
      if (edge) { if (!edge.lineIds.includes(line.id)) edge.lineIds.push(line.id); } else edges.push({ uci: result.move.uci, nextKey, lineIds: [line.id] });
      board = result.board;
    }
  }
  return { repertoireId, side, nodes };
}
export function stepOpeningRecall(graph: RepertoireGraph, currentFen: string, playedUci: string, isLearnerTurn: boolean, visitedKeys: readonly string[]) {
  const board = parseFen(currentFen); if (!board) return { status: 'invalid' as const };
  const key = canonicalPositionKey(board), result = applyUciMove(board, playedUci);
  if (!result) return { status: 'illegal' as const, replayFrom: key };
  const edge = graph.nodes[key]?.find(e => e.uci === result.move.uci);
  if (!edge) return { status: isLearnerTurn ? 'miss' as const : 'outside_repertoire' as const, replayFrom: key };
  if (visitedKeys.includes(edge.nextKey) || visitedKeys.length >= 256) return { status: 'cycle' as const, nextKey: edge.nextKey, replayFrom: key };
  return { status: 'continue' as const, nextKey: edge.nextKey, visitedKeys: [...visitedKeys, key] };
}
