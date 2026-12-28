//! Allowlisted fetch/XHR puzzle interceptor.
//! Only clones & parses JSON for known Chess.com puzzle endpoints (fixes original chesshook noise).

import { decodeTCN, squareEnumToAlgebraic, type DecodedMove } from '@cratemate/shared';

export interface InterceptedPuzzle {
  id?: string;
  fen: string;
  moves: DecodedMove[];
  rawMoves?: unknown[];
  apiOrigin?: string;
}

const PUZZLE_ALLOWLIST = [
  /^\/rpc\/chesscom\.puzzles\.v1\.PuzzleService\/GetNextRated$/,
  /^\/service\/battle\/games\/.*\/puzzles$/,
  /^\/callback\/tactics\/rated\/next$/,
  /^\/callback\/tactics\/challenge\/puzzles$/,
];

function isAllowlistedPath(pathname: string): boolean {
  return PUZZLE_ALLOWLIST.some((re) => re.test(pathname));
}

export function parsePuzzlePayload(
  pathname: string,
  body: any,
  apiOrigin?: string,
): InterceptedPuzzle[] {
  const results: InterceptedPuzzle[] = [];

  if (pathname === '/rpc/chesscom.puzzles.v1.PuzzleService/GetNextRated') {
    const puzzle = body?.userPuzzle?.puzzle;
    if (!puzzle) return results;
    const fenMatch = typeof puzzle.pgn === 'string' ? puzzle.pgn.match(/\[FEN "(.+?)"\]/) : null;
    const fallbackFen =
      typeof puzzle.fen4 === 'string' && puzzle.fen4.trim().length > 0
        ? puzzle.fen4.trim().split(/\s+/).length === 4
          ? `${puzzle.fen4.trim()} 0 1`
          : puzzle.fen4.trim()
        : null;
    const fen = fenMatch?.[1] ?? fallbackFen;
    if (!fen) return results;

    const moves: DecodedMove[] = [];
    const rawMoves: unknown[] = [];
    const promoMap: Record<string, string> = {
      PROMOTION_PIECE_TYPE_QUEEN: 'q',
      PROMOTION_PIECE_TYPE_ROOK: 'r',
      PROMOTION_PIECE_TYPE_BISHOP: 'b',
      PROMOTION_PIECE_TYPE_KNIGHT: 'n',
    };

    if (Array.isArray(puzzle.moves)) {
      for (const item of puzzle.moves) {
        if (!item?.move) continue;
        rawMoves.push(item.move);
        const from = squareEnumToAlgebraic(item.move.from);
        const to = squareEnumToAlgebraic(item.move.to);
        if (!to) continue;
        moves.push({
          from,
          to,
          promotion: item.move.promotionPieceType ? promoMap[item.move.promotionPieceType] ?? null : null,
          drop: null,
        });
      }
    }

    results.push({ id: String(puzzle.legacyPuzzleId ?? ''), fen, moves, rawMoves, apiOrigin });
    return results;
  }

  if (/^\/service\/battle\/games\/.*\/puzzles$/.test(pathname) && Array.isArray(body?.puzzles)) {
    for (const puzzle of body.puzzles) {
      if (!puzzle?.initialFen) continue;
      const moves: DecodedMove[] = [];
      if (puzzle.firstMove) moves.push(...decodeTCN(puzzle.firstMove));
      if (Array.isArray(puzzle.secureMoves)) {
        for (const sm of puzzle.secureMoves) {
          if (sm?.move) moves.push(...decodeTCN(sm.move));
          if (sm?.counter) moves.push(...decodeTCN(sm.counter));
        }
      }
      results.push({ fen: puzzle.initialFen, moves, apiOrigin });
    }
    return results;
  }

  if (pathname === '/callback/tactics/rated/next' && body?.initialFen && body?.tcnMoveList) {
    results.push({ fen: body.initialFen, moves: decodeTCN(body.tcnMoveList), apiOrigin });
    return results;
  }

  if (pathname === '/callback/tactics/challenge/puzzles' && Array.isArray(body?.puzzles)) {
    for (const puzzle of body.puzzles) {
      if (puzzle?.initialFen && puzzle?.tcnMoveList) {
        results.push({ fen: puzzle.initialFen, moves: decodeTCN(puzzle.tcnMoveList), apiOrigin });
      }
    }
  }

  return results;
}

export function installNetworkHook(onPuzzles: (puzzles: InterceptedPuzzle[]) => void): void {
  const safeHandle = (rawUrl: string, body: unknown) => {
    try {
      const parsedUrl = new URL(rawUrl, window.location.origin);
      if (!isAllowlistedPath(parsedUrl.pathname)) return;
      const parsed = parsePuzzlePayload(parsedUrl.pathname, body, parsedUrl.origin);
      if (parsed.length > 0) onPuzzles(parsed);
    } catch {
      // Ignore malformed URLs or unrelated payloads silently.
    }
  };

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...args: Parameters<typeof fetch>) => {
    const response = await originalFetch(...args);
    try {
      const input = args[0];
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(urlStr, window.location.origin).pathname;
      if (isAllowlistedPath(pathname)) {
        response
          .clone()
          .json()
          .then((body) => safeHandle(urlStr, body))
          .catch(() => {});
      }
    } catch {
      // Ignore URL parse issues on non-standard fetch inputs.
    }
    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method: string, url: string | URL, ...rest: any[]) {
    try {
      (this as any).__cratemateUrl = new URL(String(url), window.location.origin).href;
    } catch {
      (this as any).__cratemateUrl = null;
    }
    return (originalOpen as any).call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const urlStr: string | null = (this as any).__cratemateUrl ?? null;
    if (urlStr) {
      try {
        const pathname = new URL(urlStr, window.location.origin).pathname;
        if (isAllowlistedPath(pathname)) {
          this.addEventListener('load', () => {
            if (this.readyState === 4 && this.status >= 200 && this.status < 300) {
              try {
                safeHandle(urlStr, JSON.parse(this.responseText));
              } catch {
                // Ignore non-JSON response bodies.
              }
            }
          });
        }
      } catch {
        // Ignore URL parse issues.
      }
    }
    return originalSend.call(this, body);
  };
}
