//! SVG board overlay anchored to `<wc-chess-board>` via ResizeObserver.
//! Renders opacity-weighted Multi-PV arrows, Arena dual-color arrows, dashed Ponder/Premove
//! arrows, Book arrows, Render Threats, and Live Move Quality badges.
//!
//! Visual design informed by Psyyke/A.C.A.S (GPL-3.0).

import type { BookCandidate, PvSummary, QualityClass } from '@cratemate/shared';
import type { ChesscomBoardElement } from './board-adapter';

import type { MainRenderPayload } from '../ui/messages';
import type { BoardInspection } from './board-inspector';

const layers = ['bg', 'pos', 'tactics', 'intent', 'inspector', 'arrows', 'hint', 'badge'] as const;
type Layer = typeof layers[number];

export interface ThreatOverlay {
  pins: string[];
  undefended: string[];
  underdefended: string[];
  mates: string[];
}

export interface OverlayState {
  flipped: boolean;
  allowSolutionArrows: boolean;
  currentFen?: string;
  learningOverlay?: MainRenderPayload['learningOverlay'];
  learningConfig?: MainRenderPayload['config'];
  inspection?: BoardInspection | null;
  coordinateFlash?: string | null;
  primaryColor: string;
  arenaColor: string;
  ponderColor: string;
  bookColor: string;
  multiPvArrows: number;
  primaryPvs: PvSummary[];
  primaryMove: string | null;
  arenaMove: string | null;
  ponderReply: string | null;
  premoveApproved: boolean;
  bookCandidates: BookCandidate[];
  threats: ThreatOverlay | null;
  threatColors: { pin: string; undefended: string; underdefended: string; mate: string };
  qualityBadge: { uci: string; classification: QualityClass } | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

const QUALITY_BADGE_META: Record<QualityClass, { label: string; bg: string }> = {
  brilliant: { label: '!!', bg: '#1baca6' },
  great: { label: '!', bg: '#5c8bb0' },
  best: { label: '★', bg: '#81b64c' },
  excellent: { label: '✓', bg: '#96bc4b' },
  good: { label: '○', bg: '#95b776' },
  inaccuracy: { label: '?!', bg: '#f7c631' },
  mistake: { label: '?', bg: '#e58f2a' },
  blunder: { label: '??', bg: '#ca3431' },
};

function sqToCoords(sq: string, flipped: boolean): { x: number; y: number } | null {
  if (sq.length < 2) return null;
  const file = 'abcdefgh'.indexOf(sq[0].toLowerCase());
  const rank = parseInt(sq[1], 10);
  if (file < 0 || Number.isNaN(rank) || rank < 1 || rank > 8) return null;
  const col = flipped ? 7 - file : file;
  const row = flipped ? rank - 1 : 8 - rank;
  // ViewBox is 0..800 (100 units per square).
  return { x: col * 100 + 50, y: row * 100 + 50 };
}

function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

export class BoardOverlay {
  private groups = new Map<Layer, SVGGElement>();
  private defs: SVGDefsElement | null = null;
  private svg: SVGSVGElement | null = null;
  private resizeObs: ResizeObserver | null = null;
  private attachedBoard: ChesscomBoardElement | null = null;

  attach(board: ChesscomBoardElement): void {
    if (this.attachedBoard === board && this.svg?.isConnected) return;
    this.detach();
    this.attachedBoard = board;

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('data-cratemate-overlay', 'true');
    svg.setAttribute('viewBox', '0 0 800 800');
    svg.style.position = 'absolute';
    svg.style.inset = '0';
    svg.style.width = '100%';
    svg.style.height = '100%';
    svg.style.pointerEvents = 'none';
    svg.style.zIndex = '40';

    const style = window.getComputedStyle(board);
    if (style.position === 'static') {
      board.style.position = 'relative';
    }
    board.appendChild(svg);
    this.svg = svg;
    this.defs = el('defs', {});
    svg.appendChild(this.defs);
    for (const layer of layers) {
      const group = el('g', { class: `cm-layer-${layer}`, 'pointer-events': 'none' });
      this.groups.set(layer, group);
      svg.appendChild(group);
    }

    this.resizeObs = new ResizeObserver(() => {
      if (!this.svg) return;
      const rect = board.getBoundingClientRect();
      this.svg.style.width = `${rect.width}px`;
      this.svg.style.height = `${rect.height}px`;
    });
    this.resizeObs.observe(board);
  }

  detach(): void {
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.svg?.remove();
    this.svg = null;
    this.defs = null;
    this.groups.clear();
    this.attachedBoard = null;
  }

  clear(): void {
    this.defs?.replaceChildren();
    for (const group of this.groups.values()) group.replaceChildren();
  }

  hide(): void {
    if (this.svg) {
      this.clear();
      this.svg.style.display = 'none';
    }
  }

  show(): void {
    if (this.svg) this.svg.style.display = 'block';
  }

  render(state: OverlayState): void {
    if (!this.svg) return;
    this.svg.style.display = 'block';
    this.clear();
    const defs = this.defs!;
    const group = (layer: Layer) => this.groups.get(layer)!;
    let arrowLayer: Layer = 'tactics';

    const addMarker = (id: string, color: string) => {
      const marker = el('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: '5.5',
        refY: '5',
        markerWidth: '3.2',
        markerHeight: '3.2',
        orient: 'auto-start-reverse',
      });
      marker.appendChild(el('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: color }));
      defs.appendChild(marker);
    };

    addMarker('cm-primary', state.primaryColor);
    addMarker('cm-arena', state.arenaColor);
    addMarker('cm-ponder', state.ponderColor);
    addMarker('cm-book', state.bookColor);
    addMarker('cm-threat-u', state.threatColors.undefended);
    addMarker('cm-threat-ud', state.threatColors.underdefended);
    addMarker('cm-threat-m', state.threatColors.mate);

    const drawArrow = (
      fromSq: string,
      toSq: string,
      markerId: string,
      color: string,
      width: number,
      opacity: number,
      dashed = false,
    ) => {
      const a = sqToCoords(fromSq, state.flipped);
      const b = sqToCoords(toSq, state.flipped);
      if (!a || !b) return;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) return;
      const endOffset = 24;
      const startOffset = 12;
      const x1 = a.x + (dx / dist) * startOffset;
      const y1 = a.y + (dy / dist) * startOffset;
      const x2 = b.x - (dx / dist) * endOffset;
      const y2 = b.y - (dy / dist) * endOffset;

      group(arrowLayer).appendChild(
        el('line', {
          x1,
          y1,
          x2,
          y2,
          stroke: color,
          'stroke-width': width,
          'stroke-linecap': 'round',
          'stroke-opacity': opacity,
          'marker-end': `url(#${markerId})`,
          ...(dashed ? { 'stroke-dasharray': '14 10' } : {}),
        }),
      );
    };

    // 1. Threats
    if (state.threats) {
      for (const pin of state.threats.pins) {
        const pt = sqToCoords(pin, state.flipped);
        if (!pt) continue;
        group('tactics').appendChild(
          el('rect', {
            x: pt.x - 50,
            y: pt.y - 50,
            width: 100,
            height: 100,
            fill: state.threatColors.pin,
            'fill-opacity': 0.25,
          }),
        );
      }
      for (const u of state.threats.undefended) {
        if (u.length >= 4) drawArrow(u.slice(0, 2), u.slice(2, 4), 'cm-threat-u', state.threatColors.undefended, 9, 0.55);
      }
      for (const ud of state.threats.underdefended) {
        if (ud.length >= 4) drawArrow(ud.slice(0, 2), ud.slice(2, 4), 'cm-threat-ud', state.threatColors.underdefended, 10, 0.65);
      }
      for (const m of state.threats.mates) {
        if (m.length >= 4) drawArrow(m.slice(0, 2), m.slice(2, 4), 'cm-threat-m', state.threatColors.mate, 13, 0.85);
      }
    }

    this.renderLearning(state, group);
    arrowLayer = 'arrows';
    if (state.allowSolutionArrows && state.multiPvArrows > 0) {
      // 2. Opening book candidates
      for (let i = 0; i < Math.min(state.bookCandidates.length, 3); i++) {
        const cand = state.bookCandidates[i];
        if (cand.uci.length >= 4) {
          drawArrow(
            cand.uci.slice(0, 2),
            cand.uci.slice(2, 4),
            'cm-book',
            state.bookColor,
            14 - i * 2.5,
            0.7 - i * 0.18,
          );
        }
      }

      // 3. Multi-PV arrows (rank 1 bold -> rank N translucent)
      const shown = state.primaryPvs.slice(0, Math.max(0, state.multiPvArrows));
      if (shown.length > 0) {
        for (let i = shown.length - 1; i >= 0; i--) {
          const mv = shown[i].pv[0];
          if (!mv || mv.length < 4) continue;
          const opacity = i === 0 ? 0.88 : Math.max(0.28, 0.65 - i * 0.18);
          const width = i === 0 ? 17 : Math.max(8, 13 - i * 2);
          drawArrow(mv.slice(0, 2), mv.slice(2, 4), 'cm-primary', state.primaryColor, width, opacity);
        }
      } else if (state.primaryMove && state.primaryMove.length >= 4) {
        drawArrow(state.primaryMove.slice(0, 2), state.primaryMove.slice(2, 4), 'cm-primary', state.primaryColor, 17, 0.88);
      }

      // 4. Arena secondary engine arrow
      if (state.arenaMove && state.arenaMove.length >= 4) {
        drawArrow(state.arenaMove.slice(0, 2), state.arenaMove.slice(2, 4), 'cm-arena', state.arenaColor, 14, 0.78);
      }

      // 5. Ponder / Premove preview dashed arrow
      if (state.ponderReply && state.ponderReply.length >= 4) {
        drawArrow(
          state.ponderReply.slice(0, 2),
          state.ponderReply.slice(2, 4),
          'cm-ponder',
          state.ponderColor,
          state.premoveApproved ? 15 : 11,
          state.premoveApproved ? 0.88 : 0.55,
          !state.premoveApproved,
        );
      }

    }
    const learning = state.learningOverlay;
    const hint = learning?.hintData;
    arrowLayer = 'hint';
    if (hint?.step === 3) {
      drawArrow(hint.bestUci.slice(0, 2), hint.bestUci.slice(2, 4), 'cm-primary', state.primaryColor, 17, 0.9);
    }
    if (learning?.missedMoveGhostUci && state.currentFen && learning.missedMoveGhostFen === state.currentFen) {
      const move = learning.missedMoveGhostUci;
      drawArrow(move.slice(0, 2), move.slice(2, 4), 'cm-primary', state.primaryColor, 12, 0.48, true);
    }

    // 6. Move quality badge on destination square corner
    if (state.qualityBadge && state.qualityBadge.uci.length >= 4) {
      const dest = sqToCoords(state.qualityBadge.uci.slice(2, 4), state.flipped);
      if (dest) {
        const meta = QUALITY_BADGE_META[state.qualityBadge.classification];
        if (!meta) return;
        const cx = dest.x + 31;
        const cy = dest.y - 31;
        group('badge').appendChild(
          el('circle', {
            cx,
            cy,
            r: 18,
            fill: meta.bg,
            stroke: '#ffffff',
            'stroke-width': 2.5,
          }),
        );
        const text = el('text', {
          x: cx,
          y: cy + 6,
          fill: '#ffffff',
          'font-size': meta.label.length > 1 ? 16 : 19,
          'font-weight': 'bold',
          'font-family': 'system-ui, sans-serif',
          'text-anchor': 'middle',
        });
        text.textContent = meta.label;
        group('badge').appendChild(text);
      }
    }
  }

  private renderLearning(state: OverlayState, group: (layer: Layer) => SVGGElement): void {
    const overlay = state.learningOverlay;
    const snapshot = overlay?.snapshot;
    const config = state.learningConfig;
    if (!config || !snapshot || snapshot.fen !== state.currentFen) return;
    const { tactics, positional } = snapshot;
    const box = (layer: Layer, square: string, color: string, opacity: number, outline = false) => {
      const point = sqToCoords(square, state.flipped);
      if (!point) return;
      group(layer).appendChild(el('rect', {
        x: point.x - 47, y: point.y - 47, width: 94, height: 94, rx: 7,
        fill: outline ? 'none' : color, 'fill-opacity': opacity,
        stroke: outline ? color : 'none', 'stroke-opacity': opacity, 'stroke-width': 5,
      }));
    };
    const dot = (layer: Layer, square: string, color: string, radius = 11, ring = false) => {
      const point = sqToCoords(square, state.flipped);
      if (!point) return;
      return group(layer).appendChild(el('circle', {
        cx: point.x, cy: point.y, r: radius, fill: ring ? 'none' : color, 'fill-opacity': 0.82,
        stroke: ring ? color : 'none', 'stroke-width': 5, 'stroke-opacity': 0.85,
      }));
    };
    const line = (layer: Layer, from: string, to: string, color: string, width = 5) => {
      const a = sqToCoords(from, state.flipped);
      const b = sqToCoords(to, state.flipped);
      if (!a || !b) return;
      group(layer).appendChild(el('line', {
        x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: color, 'stroke-width': width,
        'stroke-opacity': 0.72, 'stroke-linecap': 'round',
      }));
    };

    if (config.learningControlHeatmap) {
      for (const cell of tactics.squareControlHeatmap) {
        if (cell.balance) box('bg', cell.sq, cell.balance > 0 ? '#32a887' : '#e17055', 0.08 * Math.abs(cell.balance));
      }
    }
    if (config.learningTabooSquares) {
      tactics.tabooSquares.kingTaboo.forEach(sq => box('bg', sq, '#e45755', 0.34, true));
      tactics.tabooSquares.queenTaboo.forEach(sq => box('bg', sq, '#ed9a39', 0.24, true));
    }
    if (config.learningColorComplexHoles) {
      Object.values(positional.colorComplexHoles.holes).flat().forEach(sq => dot('bg', sq, '#a17ac8', 8));
    }
    if (config.learningEndgameGeometry) {
      for (const geometry of positional.endgameGeometry.ruleOfSquareBoxes) {
        geometry.boxSquares.forEach(sq => box('pos', sq, geometry.canCatch ? '#6aa4d4' : '#e7b559', 0.19));
      }
      positional.endgameGeometry.keySquares.forEach(sq => dot('pos', sq, '#ffd26a', 14));
    }
    if (config.learningOpenHighways) {
      for (const { file } of tactics.openHighways.openFiles) line('pos', file + '1', file + '8', '#68b6dd', 7);
      for (const { name } of tactics.openHighways.longDiagonals) line('pos', name.slice(0, 2), name.slice(3), '#68b6dd');
      tactics.openHighways.seventhRank.forEach(({ sq }) => dot('pos', sq, '#68b6dd', 32, true));
    }
    if (config.learningCenterTugOfWar) positional.centerControl.contestedCenter.forEach(sq => box('pos', sq, '#eac167', 0.4, true));
    if (config.learningPositionalRadar) {
      Object.values(positional.positionalRadar.passedPawns).flat().forEach(sq => dot('pos', sq, '#53b7a0', 34, true));
      Object.values(positional.positionalRadar.outposts).flat().forEach(sq => dot('pos', sq, '#72c4f3'));
      Object.values(tactics.lpdoAndHarmony.pawnChainBases).flat().forEach(sq => box('pos', sq, '#a7bc74', 0.43, true));
    }
    if (config.learningTarraschBlockade) {
      positional.tarraschBlockade.blockadeSquares.forEach(sq => box('pos', sq, '#75c7c9', 0.48, true));
    }
    const weakest = positional.weakestTarget?.square;
    if (config.learningWeakestTarget && weakest) {
      const point = sqToCoords(weakest, state.flipped);
      dot('pos', weakest, '#f6aa5e', 32, true);
      if (point) group('pos').appendChild(el('path', {
        d: `M ${point.x - 40} ${point.y} h 16 m 48 0 h 16 M ${point.x} ${point.y - 40} v 16 m 0 48 v 16`,
        stroke: '#f6aa5e', 'stroke-width': 5,
      }));
    }
    if (config.learningPawnStormHooks) positional.pawnStormHooks.hooks.forEach(({ sq }) => dot('pos', sq, '#f9a56c', 25, true));
    if (config.learningPawnBreaks) positional.pawnBreaks.forEach(({ to }) => dot('pos', to, '#ebc846', 10));
    if (config.learningBoardVision) {
      const motifs = tactics.tacticalMotifs;
      motifs.hanging.forEach(({ sq }) => dot('tactics', sq, '#ee675f', 34, true));
      motifs.forks.forEach(({ attacker, targets }) => targets.forEach(sq => line('tactics', attacker, sq, '#edbd55')));
      motifs.skewers.forEach(({ attacker, back }) => line('tactics', attacker, back, '#edbd55'));
    }
    if (config.learningLpdoHarmony) Object.values(tactics.lpdoAndHarmony.lpdoByColor).flat().forEach(sq => dot('tactics', sq, '#ffc369', 27, true));
    if (config.learningOverloadAlignment) {
      const { overloaded, alignments } = tactics.overloadedAndAlignments;
      overloaded.forEach(({ sq, defendedTargets }) => {
        dot('tactics', sq, '#e6ac5e', 35, true);
        defendedTargets.forEach(target => line('tactics', sq, target, '#e6ac5e', 3));
      });
      alignments.forEach(({ squares }) => line('tactics', squares[0], squares[squares.length - 1], '#f5a67a'));
    }
    if (config.learningKnightForkMagnets) tactics.knightForkMagnets.forEach(({ forkSq }) => dot('tactics', forkSq, '#ad90ee', 13));
    if (config.learningPieceTrapRadar) tactics.trappedAndSleeping.trapped.forEach(({ sq }) => dot('tactics', sq, '#e45755', 40, true));
    if (config.learningSleepingPieces) tactics.trappedAndSleeping.sleeping.forEach(({ sq }) => dot('tactics', sq, '#879aaf', 39, true));
    if (config.learningBatteryDiscovery) {
      tactics.batteriesAndDiscoveries.batteries.forEach(({ pieces }) => line('tactics', pieces[0], pieces[pieces.length - 1], '#5cbecd'));
      tactics.batteriesAndDiscoveries.discoveryTriggers.forEach(({ blocker }) => box('tactics', blocker, '#5cbecd', 0.52, true));
    }
    if (config.learningCheckmatePatterns) tactics.checkmatePatterns.forEach(({ kingSq }) => box('tactics', kingSq, '#ee6868', 0.68, true));
    if (config.learningOpponentIntent) {
      const { newlyAttacked, lostDefenders, openedLines } = tactics.opponentIntent;
      [...newlyAttacked, ...lostDefenders, ...openedLines].forEach(({ square }) => box('intent', square, '#ff8d65', 0.63, true));
    }
    const evaluation = state.inspection?.evaluation;
    if (evaluation) {
      if (config.learningDestinationSee) {
        const colors = { safe: '#43bb87', risky: '#e9b950', blunder: '#ea6262' };
        evaluation.destinations.forEach(({ to, safety }) => dot('inspector', to, colors[safety], 14, safety !== 'safe'));
      }
      if (config.learningHoverInspector) {
        evaluation.inspector.attackers.forEach(sq => line('inspector', sq, evaluation.fromSq, '#ef776b', 4));
        evaluation.inspector.defenders.forEach(sq => line('inspector', sq, evaluation.fromSq, '#71c3ef', 4));
      }
      if (config.learningSoleDefenderWarning) {
        evaluation.soleDefenderOf.forEach(({ sq }) => {
          const ring = dot('inspector', sq, '#ffb34d', 39, true);
          if (ring && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            ring.appendChild(el('animate', { attributeName: 'stroke-opacity', values: '0.35;0.9;0.35', dur: '1.2s', repeatCount: 'indefinite' }));
          }
        });
      }
    }
    if (config.learningCoordinateTrainer && state.coordinateFlash) {
      const point = sqToCoords(state.coordinateFlash, state.flipped);
      if (point) {
        const label = el('text', {
          x: point.x, y: point.y + 31, 'text-anchor': 'middle', 'font-size': 24,
          fill: 'white', stroke: '#272929', 'paint-order': 'stroke', 'stroke-width': 4,
        });
        label.textContent = state.coordinateFlash;
        group('inspector').appendChild(label);
      }
    }
    const hint = overlay?.hintData;
    if (hint) {
      dot('hint', hint.fromSq, '#ffd067', 44, true);
      if (hint.step !== 1) hint.targetZoneSquares.forEach(sq => box('hint', sq, '#ffd067', 0.52, true));
    }
  }
}
