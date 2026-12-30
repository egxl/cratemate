import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { App } from '../src/ui/App';
import { EvalBar } from '../src/ui/EvalBar';
import { clampHudPosition, HUD_POSITION_STORAGE_KEY, parseHudPosition, type HudPosition } from '../src/ui/hud-position';
import {
  createInitialSharedState,
  decodeBridgeDetail,
  encodeBridgeDetail,
  ISO_TO_MAIN_EVENT,
  MAIN_TO_ISO_EVENT,
  shouldShowHud,
  type MainRenderPayload,
  type SharedState,
  type UiCommand,
} from '../src/ui/messages';
import styles from '../src/ui/styles.css?inline';

const MAIN_ACTIONS = new Set([
  'MAIN_STATE_UPDATE', 'CLEAR_OVERLAY', 'PANIC_CLEAR', 'REFRESH_BOARD',
  'RECOMMENDATION', 'LOCAL_STRATEGY', 'PREMOVE_VERDICT', 'EXPLOIT',
]);

function matchesHotkey(e: KeyboardEvent, combo: string): boolean {
  const parts = combo
    .toLowerCase()
    .split('+')
    .map((p) => p.trim());
  const wantAlt = parts.includes('alt');
  const wantShift = parts.includes('shift');
  const wantCtrl = parts.includes('ctrl') || parts.includes('control');
  const key = parts.find((p) => !['alt', 'shift', 'ctrl', 'control'].includes(p));
  if (!key) return false;
  return (
    e.altKey === wantAlt &&
    e.shiftKey === wantShift &&
    e.ctrlKey === wantCtrl &&
    e.key.toLowerCase() === key
  );
}

export default defineContentScript({
  matches: ['https://www.chess.com/*'],
  runAt: 'document_idle',
  async main(ctx) {
    let port: ReturnType<typeof browser.runtime.connect> | null = null;
    let retry: number | null = null;
    let delayMs = 300;
    let pendingPanic = false;
    let lastRender: MainRenderPayload | null = null;
    let latestState: SharedState = createInitialSharedState();
    const listeners = new Set<(s: SharedState) => void>();

    const relayToMain = (detail: Record<string, unknown>) => {
      window.dispatchEvent(new CustomEvent(ISO_TO_MAIN_EVENT, { detail: encodeBridgeDetail(detail) }));
    };

    function scheduleReconnect() {
      if (ctx.isInvalid || retry !== null) return;
      retry = ctx.setTimeout(() => {
        retry = null;
        connect();
      }, delayMs);
      delayMs = Math.min(delayMs * 2, 3000);
    }

    function disableMain() {
      if (lastRender) relayToMain({
        type: 'MAIN_STATE_UPDATE',
        payload: { ...lastRender, isOwner: false, fen: null, primaryMove: null, primaryPvs: [],
          arenaMove: null, ponderReply: null, bookCandidates: [], lastQuality: null,
          learningOverlay: { snapshot: null, hintData: null, missedMoveGhostUci: null, missedMoveGhostFen: null, audioCueEvent: null } },
      });
      lastRender = null;
    }

    function disconnect() {
      disableMain();
      const stale = port;
      port = null;
      try {
        stale?.disconnect();
      } catch {
        // The extension context may already have been invalidated.
      }
    }

    function postMessage(message: unknown): boolean {
      if (!port) return false;
      try {
        port.postMessage(message);
        return true;
      } catch {
        disconnect();
        scheduleReconnect();
        return false;
      }
    }

    const sendCommand = (cmd: UiCommand) => {
      if (!postMessage(cmd) && cmd.type === 'PANIC') pendingPanic = true;
    };

    function connect() {
      if (ctx.isInvalid) return;
      try {
        const connected = browser.runtime.connect({ name: 'cratemate-tab' });
        port = connected;
        connected.onDisconnect.addListener(() => {
          if (port !== connected) return;
          port = null;
          disableMain();
          scheduleReconnect();
        });
        connected.onMessage.addListener((msg: any) => {
          if (port !== connected) return;
          if (msg?.type === 'STATE_UPDATE') {
            delayMs = 300;
            latestState = msg.state as SharedState;
            for (const fn of listeners) fn(latestState);
          }
          if (msg?.type === 'MAIN_STATE_UPDATE') lastRender = msg.payload;
          if (MAIN_ACTIONS.has(msg?.type)) relayToMain(msg);
        });
      } catch {
        disconnect();
        scheduleReconnect();
        return;
      }
      if (pendingPanic) pendingPanic = !postMessage({ type: 'PANIC' });
      relayToMain({ type: 'UI_READY' });
    }

    ctx.addEventListener(window, MAIN_TO_ISO_EVENT, (ev: Event) => {
      const detail = decodeBridgeDetail<{ type?: string }>(ev);
      if (detail?.type === 'BOARD_STATE' || detail?.type === 'LOG') {
        postMessage({ type: 'MAIN_EVENT', detail });
      }
    });
    ctx.onInvalidated(disconnect);
    connect();

    // Global hotkeys (zero collisions; Panic works even inside inputs).
    ctx.addEventListener(
      window,
      'keydown',
      (e) => {
        if (!(e instanceof KeyboardEvent)) return;
        const hk = latestState.config.hotkeys;
        if (e.repeat || e.isComposing) return;
        if (matchesHotkey(e, 'Alt+Shift+P') || matchesHotkey(e, hk.panic)) {
          e.preventDefault();
          relayToMain({ type: 'PANIC_CLEAR' });
          sendCommand({ type: 'PANIC' });
          return;
        }
        const editable = e.composedPath().some(target => target instanceof HTMLElement &&
          (target.isContentEditable || target.matches('input, textarea, select')));
        if (editable) return;
        if (matchesHotkey(e, hk.toggleLearning ?? 'Alt+L')) {
          e.preventDefault();
          sendCommand({ type: 'TOGGLE_LEARNING' });
          return;
        }
        if (matchesHotkey(e, hk.requestHint ?? 'Alt+H')) {
          e.preventDefault();
          sendCommand({ type: 'REQUEST_HINT' });
          return;
        }
        if (matchesHotkey(e, hk.toggleHud)) {
          if (latestState.config.uiMode !== 'hud') return;
          e.preventDefault();
          sendCommand({
            type: 'UPDATE_CONFIG',
            patch: {
              hudVisible: true,
              hudCollapsed: !latestState.config.hudCollapsed,
            },
          });
          return;
        }
        if (matchesHotkey(e, hk.clearArrows)) {
          e.preventDefault();
          relayToMain({ type: 'CLEAR_OVERLAY' });
          return;
        }
        if (matchesHotkey(e, hk.refresh)) {
          e.preventDefault();
          sendCommand({ type: 'REFRESH_BOARD' });
        }
      },
      true,
    );

    const ui = await createShadowRootUi(ctx, {
      name: 'cratemate-hud',
      position: 'overlay',
      anchor: 'body',
      onMount(container) {
        const styleEl = document.createElement('style');
        styleEl.textContent = styles;
        container.appendChild(styleEl);

        const rootEl = document.createElement('div');
        rootEl.className = 'cm-root';
        rootEl.style.position = 'fixed';
        rootEl.style.top = '16px';
        rootEl.style.right = '16px';
        rootEl.style.width = 'max-content';
        rootEl.style.maxWidth = 'calc(100vw - 24px)';
        rootEl.style.zIndex = '2147483640';
        rootEl.style.display = 'flex';
        rootEl.style.alignItems = 'flex-start';
        rootEl.style.gap = '8px';
        container.appendChild(rootEl);

        let hudPosition: HudPosition | null = null;
        let drag: { pointerId: number; x: number; y: number; left: number; top: number } | null = null;
        const saveHudPosition = () => {
          void browser.storage.local.set({ [HUD_POSITION_STORAGE_KEY]: hudPosition });
        };
        const applyHudPosition = (position: HudPosition | null) => {
          if (!position) {
            hudPosition = null;
            rootEl.style.left = 'auto';
            rootEl.style.right = '16px';
            rootEl.style.top = '16px';
            return;
          }
          rootEl.style.right = 'auto';
          hudPosition = clampHudPosition(position, rootEl.getBoundingClientRect(), {
            width: window.innerWidth,
            height: window.innerHeight,
          });
          rootEl.style.left = `${hudPosition.left}px`;
          rootEl.style.top = `${hudPosition.top}px`;
        };
        void browser.storage.local.get(HUD_POSITION_STORAGE_KEY).then((stored) => {
          const saved = parseHudPosition(stored[HUD_POSITION_STORAGE_KEY]);
          if (saved && !drag && !hudPosition) applyHudPosition(saved);
        });
        const onPointerMove = (event: PointerEvent) => {
          if (!drag || event.pointerId !== drag.pointerId) return;
          applyHudPosition({ left: drag.left + event.clientX - drag.x, top: drag.top + event.clientY - drag.y });
        };
        const onPointerUp = (event: PointerEvent) => {
          if (!drag || event.pointerId !== drag.pointerId) return;
          drag = null;
          saveHudPosition();
        };
        const onResize = () => applyHudPosition(hudPosition);
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerUp);
        window.addEventListener('resize', onResize);
        const resizeObserver = new ResizeObserver(() => applyHudPosition(hudPosition));
        resizeObserver.observe(rootEl);

        function HudContainer() {
          const [s, setS] = useState<SharedState>(latestState);
          useEffect(() => {
            listeners.add(setS);
            return () => {
              listeners.delete(setS);
            };
          }, []);

          if (!shouldShowHud(s.config)) {
            return null;
          }

          return (
            <>
              {s.config.evalBarEnabled && !s.config.hudCollapsed && (
                <EvalBar score={s.primaryScore} turn={s.turn} />
              )}
              <App
                state={s}
                variant="hud"
                onCommand={sendCommand}
                onHudDragStart={(event) => {
                  const target = event.target as HTMLElement;
                  if (target.closest('button, input, select, textarea, a')) return;
                  if (event.button !== 0 || !event.isPrimary) return;
                  event.preventDefault();
                  rootEl.setPointerCapture(event.pointerId);
                  const rect = rootEl.getBoundingClientRect();
                  drag = {
                    pointerId: event.pointerId,
                    x: event.clientX,
                    y: event.clientY,
                    left: rect.left,
                    top: rect.top,
                  };
                }}
                onResetHudPosition={() => {
                  applyHudPosition(null);
                  void browser.storage.local.remove(HUD_POSITION_STORAGE_KEY);
                }}
              />
            </>
          );
        }

        render(<HudContainer />, rootEl);
        ctx.onInvalidated(() => {
          window.removeEventListener('pointermove', onPointerMove);
          window.removeEventListener('pointerup', onPointerUp);
          window.removeEventListener('pointercancel', onPointerUp);
          window.removeEventListener('resize', onResize);
          resizeObserver.disconnect();
        });
        return rootEl;
      },
      onRemove(el) {
        if (el) render(null, el);
      },
    });

    ui.mount();
  },
});
