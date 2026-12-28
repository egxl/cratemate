//! SVG board overlay anchored to `<wc-chess-board>` via ResizeObserver.
//! Renders opacity-weighted Multi-PV arrows, Arena dual-color arrows, dashed Ponder/Premove
//! arrows, Book arrows, Render Threats, and Live Move Quality badges.
//!
//! Visual design informed by Psyyke/A.C.A.S (GPL-3.0).

import type { BookCandidate, PvSummary, QualityClass } from '@cratemate/shared';
import type { ChesscomBoardElement } from './board-adapter';

export interface ThreatOverlay {
  pins: string[];
  undefended: string[];
  underdefended: string[];
  mates: string[];
}

export interface OverlayState {
  flipped: boolean;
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
    this.attachedBoard = null;
  }

  clear(): void {
    if (this.svg) this.svg.innerHTML = '';
  }

  hide(): void {
    if (this.svg) {
      this.svg.innerHTML = '';
      this.svg.style.display = 'none';
    }
  }

  show(): void {
    if (this.svg) this.svg.style.display = 'block';
  }

  render(state: OverlayState): void {
    if (!this.svg) return;
    this.svg.style.display = 'block';
    this.svg.innerHTML = '';

    const defs = el('defs', {});
    this.svg.appendChild(defs);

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

      this.svg!.appendChild(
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
        this.svg.appendChild(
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

    // 6. Move quality badge on destination square corner
    if (state.qualityBadge && state.qualityBadge.uci.length >= 4) {
      const dest = sqToCoords(state.qualityBadge.uci.slice(2, 4), state.flipped);
      if (dest) {
        const meta = QUALITY_BADGE_META[state.qualityBadge.classification];
        const cx = dest.x + 31;
        const cy = dest.y - 31;
        this.svg.appendChild(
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
        this.svg.appendChild(text);
      }
    }
  }
}
