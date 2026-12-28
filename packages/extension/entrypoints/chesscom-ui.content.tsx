import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { DEFAULT_CONFIG } from '@cratemate/shared';
import { App } from '../src/ui/App';
import { EvalBar } from '../src/ui/EvalBar';
import {
  decodeBridgeDetail,
  encodeBridgeDetail,
  ISO_TO_MAIN_EVENT,
  MAIN_TO_ISO_EVENT,
  shouldShowHud,
  type SharedState,
  type UiCommand,
} from '../src/ui/messages';
import styles from '../src/ui/styles.css?inline';

const INITIAL_STATE: SharedState = {
  config: DEFAULT_CONFIG,
  backend: 'offline',
  bridgeConnected: false,
  engines: [],
  hasBook: false,
  hasSyzygy: false,
  activeTabId: null,
  pinnedTabId: null,
  connectedTabs: [],
  fen: null,
  turn: 'w',
  timeControl: 'rapid',
  primaryPvs: [],
  primaryMove: null,
  primaryScore: null,
  arenaMove: null,
  arenaScore: null,
  ponderReply: null,
  premoveApproved: false,
  premoveReason: null,
  bookCandidates: [],
  lastQuality: null,
  logs: [],
};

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
    let latestState: SharedState = INITIAL_STATE;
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

    function disconnect() {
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
          scheduleReconnect();
        });
        connected.onMessage.addListener((msg: any) => {
          if (port !== connected) return;
          if (msg?.type === 'STATE_UPDATE') {
            delayMs = 300;
            latestState = msg.state as SharedState;
            for (const fn of listeners) fn(latestState);
          }
          relayToMain(msg);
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
      const detail = decodeBridgeDetail(ev);
      if (detail) postMessage(detail);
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
        if (matchesHotkey(e, hk.panic)) {
          e.preventDefault();
          relayToMain({ type: 'PANIC_CLEAR' });
          sendCommand({ type: 'PANIC' });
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
          relayToMain({ type: 'REFRESH_BOARD' });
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
        rootEl.style.zIndex = '2147483640';
        rootEl.style.display = 'flex';
        rootEl.style.alignItems = 'flex-start';
        rootEl.style.gap = '8px';
        container.appendChild(rootEl);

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
              <App state={s} variant="hud" onCommand={sendCommand} />
            </>
          );
        }

        render(<HudContainer />, rootEl);
        return rootEl;
      },
      onRemove(el) {
        if (el) render(null, el);
      },
    });

    ui.mount();
  },
});
