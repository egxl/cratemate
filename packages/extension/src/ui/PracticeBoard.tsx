import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  fileOf,
  generateLegalMoves,
  idxToSq,
  parseFen,
  rankOf,
  type Color,
  type LegalMove,
  type PieceRole,
  type Square,
} from '@cratemate/shared';

export interface PracticeArrow {
  from: Square;
  to: Square;
  color?: string;
}

export interface PracticeBoardProps {
  fen: string;
  orientation?: 'white' | 'black';
  onOrientationChange?: (next: 'white' | 'black') => void;
  interactive?: boolean;
  frozen?: boolean;
  selectedSquare?: Square | null;
  highlightSquares?: Array<{ sq: Square; color: string; label?: string }>;
  arrows?: PracticeArrow[];
  onMove?: (move: LegalMove) => void;
  onSquareClick?: (sq: Square) => void;
  variant?: 'hud' | 'sidepanel';
  expandedForDrills?: boolean;
  onToggleExpand?: () => void;
  size?: number;
}

const FILES = 'abcdefgh';
const PROMO_ROLES: Array<Exclude<PieceRole, 'p' | 'k'>> = ['q', 'r', 'b', 'n'];

const PIECE_UNICODE: Record<Color, Record<PieceRole, string>> = {
  w: { k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' },
  b: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' },
};

const SQ_SIZE = 250 / 8;

/** Convert algebraic square (e.g. "e4") to board grid coordinates and SVG pixel origin. */
export function squareToCoords(
  sq: Square,
  orientation: 'white' | 'black' = 'white',
): { col: number; row: number; x: number; y: number } {
  const f = fileOf(sq);
  const r = rankOf(sq);
  if (f < 0 || r < 0) return { col: -1, row: -1, x: -SQ_SIZE, y: -SQ_SIZE };
  const col = orientation === 'white' ? f : 7 - f;
  const row = orientation === 'white' ? 7 - r : r;
  return { col, row, x: col * SQ_SIZE, y: row * SQ_SIZE };
}

/** Convert board grid coordinates (0..7) back to algebraic square. */
export function coordsToSquare(
  col: number,
  row: number,
  orientation: 'white' | 'black' = 'white',
): Square {
  if (col < 0 || col > 7 || row < 0 || row > 7) return '';
  const f = orientation === 'white' ? col : 7 - col;
  const r = orientation === 'white' ? 7 - row : row;
  return idxToSq(r * 8 + f);
}

/** Filter legal moves originating from a specific square using @cratemate/shared. */
export function getLegalTargetsFrom(fen: string, fromSq: Square | null | undefined): LegalMove[] {
  if (!fromSq) return [];
  const board = parseFen(fen);
  if (!board) return [];
  return generateLegalMoves(board).filter((m) => m.from === fromSq);
}

export function PracticeBoard({
  fen,
  orientation: controlledOrientation,
  onOrientationChange,
  interactive = true,
  frozen = false,
  selectedSquare: externalSelected,
  highlightSquares = [],
  arrows = [],
  onMove,
  onSquareClick,
  variant = 'sidepanel',
  expandedForDrills = false,
  onToggleExpand,
  size = 250,
}: PracticeBoardProps) {
  const [localOrientation, setLocalOrientation] = useState<'white' | 'black'>(controlledOrientation ?? 'white');
  const [selected, setSelected] = useState<Square | null>(null);
  const [pendingPromo, setPendingPromo] = useState<LegalMove[] | null>(null);
  const [copied, setCopied] = useState(false);

  const orientation = controlledOrientation ?? localOrientation;
  const board = useMemo(() => parseFen(fen), [fen]);
  const allLegalMoves = useMemo(() => (board ? generateLegalMoves(board) : []), [board]);

  useEffect(() => {
    setSelected(null);
    setPendingPromo(null);
  }, [fen]);

  const activeSelected = externalSelected !== undefined ? externalSelected : selected;
  const legalFromSelected = useMemo(() => {
    if (!interactive || frozen || !activeSelected || !onMove) return [];
    return allLegalMoves.filter((m) => m.from === activeSelected);
  }, [interactive, frozen, activeSelected, onMove, allLegalMoves]);

  const targetSqMap = useMemo(() => {
    const map = new Map<Square, LegalMove[]>();
    for (const m of legalFromSelected) {
      const list = map.get(m.to) ?? [];
      list.push(m);
      map.set(m.to, list);
    }
    return map;
  }, [legalFromSelected]);

  const highlightMap = useMemo(() => {
    const map = new Map<Square, { color: string; label?: string }>();
    for (const h of highlightSquares) {
      map.set(h.sq, { color: h.color, label: h.label });
    }
    return map;
  }, [highlightSquares]);

  const handleFlip = () => {
    const next = orientation === 'white' ? 'black' : 'white';
    if (onOrientationChange) onOrientationChange(next);
    else setLocalOrientation(next);
  };

  const handleCopyFen = () => {
    try {
      void navigator.clipboard?.writeText(fen);
    } catch {
      // Clipboard may be blocked in restricted contexts.
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const handleSquarePress = (sq: Square) => {
    if (!sq) return;
    if (onSquareClick) onSquareClick(sq);
    if (!interactive || frozen || !onMove || !board) return;

    if (activeSelected) {
      const matching = targetSqMap.get(sq);
      if (matching && matching.length > 0) {
        if (matching.length > 1 && matching.some((m) => m.promotion)) {
          setPendingPromo(matching);
          return;
        }
        setSelected(null);
        setPendingPromo(null);
        onMove(matching[0]);
        return;
      }
      if (activeSelected === sq) {
        setSelected(null);
        setPendingPromo(null);
        return;
      }
    }

    const piece = board.squares[rankOf(sq) * 8 + fileOf(sq)];
    if (piece && piece.color === board.turn) {
      setSelected(sq);
      setPendingPromo(null);
    } else {
      setSelected(null);
      setPendingPromo(null);
    }
  };

  const pickPromotion = (role: Exclude<PieceRole, 'p' | 'k'>) => {
    if (!pendingPromo || !onMove) return;
    const match = pendingPromo.find((m) => m.promotion === role) ?? pendingPromo[0];
    setPendingPromo(null);
    setSelected(null);
    onMove(match);
  };

  return (
    <div class="cm-practice-board">
      <div class="cm-practice-toolbar">
        <button type="button" class="cm-btn subtle" onClick={handleFlip} title="Flip board orientation">
          ⇅ Flip
        </button>
        <button type="button" class="cm-btn subtle" onClick={handleCopyFen} title="Copy FEN to clipboard">
          {copied ? '✓ Copied' : 'Copy FEN'}
        </button>
        {variant === 'hud' && onToggleExpand && (
          <button
            type="button"
            class="cm-btn subtle"
            onClick={onToggleExpand}
            title="Toggle wider HUD for drills"
          >
            {expandedForDrills ? 'Compact' : 'Expand'}
          </button>
        )}
        {frozen && <span class="cm-chip warn">Frozen</span>}
      </div>

      <div class="cm-practice-svg-wrap" style={{ width: `${size}px`, height: `${size}px` }}>
        <svg
          viewBox="0 0 250 250"
          width={size}
          height={size}
          role="img"
          aria-label="Isolated practice chessboard"
          class="cm-practice-svg"
        >
          <defs>
            <marker
              id="cm-pb-arrow-green"
              markerWidth="4"
              markerHeight="4"
              refX="2.8"
              refY="2"
              orient="auto"
            >
              <polygon points="0 0, 4 2, 0 4" fill="rgba(34,197,94,0.88)" />
            </marker>
            <marker
              id="cm-pb-arrow-amber"
              markerWidth="4"
              markerHeight="4"
              refX="2.8"
              refY="2"
              orient="auto"
            >
              <polygon points="0 0, 4 2, 0 4" fill="rgba(245,158,11,0.9)" />
            </marker>
          </defs>

          {Array.from({ length: 64 }, (_, i) => {
            const row = Math.floor(i / 8);
            const col = i % 8;
            const sq = coordsToSquare(col, row, orientation);
            const isLight = (col + row) % 2 === 0;
            const x = col * SQ_SIZE;
            const y = row * SQ_SIZE;
            const hl = highlightMap.get(sq);
            const isSelected = activeSelected === sq;
            const targets = targetSqMap.get(sq);
            const hasPiece = board ? board.squares[rankOf(sq) * 8 + fileOf(sq)] !== null : false;
            const piece = board ? board.squares[rankOf(sq) * 8 + fileOf(sq)] : null;

            return (
              <g
                key={sq}
                data-square={sq}
                onClick={() => handleSquarePress(sq)}
                style={{ cursor: interactive ? 'pointer' : 'default' }}
              >
                <rect
                  x={x}
                  y={y}
                  width={SQ_SIZE}
                  height={SQ_SIZE}
                  fill={isLight ? '#384152' : '#232936'}
                />
                {hl && (
                  <rect
                    x={x}
                    y={y}
                    width={SQ_SIZE}
                    height={SQ_SIZE}
                    fill={hl.color}
                  />
                )}
                {isSelected && (
                  <rect
                    x={x + 1}
                    y={y + 1}
                    width={SQ_SIZE - 2}
                    height={SQ_SIZE - 2}
                    fill="rgba(34, 197, 94, 0.25)"
                    stroke="#22c55e"
                    stroke-width="1.6"
                  />
                )}

                {piece && (
                  <text
                    x={x + SQ_SIZE / 2}
                    y={y + SQ_SIZE / 2 + 7.5}
                    text-anchor="middle"
                    font-size="22"
                    font-family="Segoe UI Symbol, Apple Symbols, Noto Sans Symbols 2, serif"
                    fill={piece.color === 'w' ? '#f8fafc' : '#0f172a'}
                    stroke={piece.color === 'w' ? '#1e293b' : '#cbd5e1'}
                    stroke-width={piece.color === 'w' ? '0.6' : '0.45'}
                    style={{ userSelect: 'none', pointerEvents: 'none' }}
                  >
                    {PIECE_UNICODE[piece.color][piece.role]}
                  </text>
                )}

                {targets && targets.length > 0 && (
                  hasPiece ? (
                    <circle
                      cx={x + SQ_SIZE / 2}
                      cy={y + SQ_SIZE / 2}
                      r={SQ_SIZE * 0.42}
                      fill="none"
                      stroke="rgba(34, 197, 94, 0.72)"
                      stroke-width="2.6"
                      style={{ pointerEvents: 'none' }}
                    />
                  ) : (
                    <circle
                      cx={x + SQ_SIZE / 2}
                      cy={y + SQ_SIZE / 2}
                      r={4.2}
                      fill="rgba(34, 197, 94, 0.72)"
                      style={{ pointerEvents: 'none' }}
                    />
                  )
                )}

                {col === 0 && (
                  <text
                    x={x + 2}
                    y={y + 7.5}
                    font-size="6.8"
                    font-weight="600"
                    fill="rgba(226, 232, 240, 0.72)"
                    style={{ userSelect: 'none', pointerEvents: 'none' }}
                  >
                    {orientation === 'white' ? 8 - row : row + 1}
                  </text>
                )}
                {row === 7 && (
                  <text
                    x={x + SQ_SIZE - 5.5}
                    y={y + SQ_SIZE - 2.2}
                    font-size="6.8"
                    font-weight="600"
                    fill="rgba(226, 232, 240, 0.72)"
                    style={{ userSelect: 'none', pointerEvents: 'none' }}
                  >
                    {orientation === 'white' ? FILES[col] : FILES[7 - col]}
                  </text>
                )}
              </g>
            );
          })}

          {arrows.map((arrow, idx) => {
            const from = squareToCoords(arrow.from, orientation);
            const to = squareToCoords(arrow.to, orientation);
            if (from.col < 0 || to.col < 0) return null;
            const color = arrow.color ?? 'rgba(34,197,94,0.88)';
            const isAmber = color.includes('245') || color.includes('f59e0b') || color.includes('amber');
            return (
              <line
                key={`${arrow.from}-${arrow.to}-${idx}`}
                x1={from.x + SQ_SIZE / 2}
                y1={from.y + SQ_SIZE / 2}
                x2={to.x + SQ_SIZE / 2}
                y2={to.y + SQ_SIZE / 2}
                stroke={color}
                stroke-width="3.6"
                stroke-linecap="round"
                marker-end={isAmber ? 'url(#cm-pb-arrow-amber)' : 'url(#cm-pb-arrow-green)'}
                style={{ pointerEvents: 'none' }}
              />
            );
          })}
        </svg>

        {pendingPromo && (
          <div class="cm-promo-picker" role="dialog" aria-label="Choose promotion piece">
            {PROMO_ROLES.map((role) => (
              <button
                key={role}
                type="button"
                class="cm-promo-btn"
                onClick={() => pickPromotion(role)}
                title={`Promote to ${role.toUpperCase()}`}
              >
                {PIECE_UNICODE[board?.turn ?? 'w'][role]}
              </button>
            ))}
            <button
              type="button"
              class="cm-promo-btn cancel"
              onClick={() => setPendingPromo(null)}
              title="Cancel promotion"
            >
              ×
            </button>
          </div>
        )}
      </div>

      {!board && <div class="cm-hint">Invalid position FEN</div>}
    </div>
  );
}
