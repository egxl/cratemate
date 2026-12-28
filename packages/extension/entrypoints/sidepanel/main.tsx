import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { DEFAULT_CONFIG, type CratemateConfig } from '@cratemate/shared';
import { App, CratemateBrand } from '../../src/ui/App';
import type { SharedState, UiCommand } from '../../src/ui/messages';
import '../../src/ui/styles.css';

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

type RuntimePort = ReturnType<typeof browser.runtime.connect>;

function SidePanelApp() {
  const [state, setState] = useState<SharedState>(INITIAL_STATE);
  const [loaded, setLoaded] = useState(false);
  const sendCommand = useRef<(cmd: UiCommand) => void>();

  useEffect(() => {
    let port: RuntimePort | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delayMs = 300;
    let mounted = true;

    function scheduleReconnect() {
      if (!mounted || retry !== undefined) return;
      retry = setTimeout(() => {
        retry = undefined;
        connect();
      }, delayMs);
      delayMs = Math.min(delayMs * 2, 3000);
    }

    function postCommand(cmd: UiCommand) {
      try {
        port?.postMessage(cmd);
      } catch {
        const stalePort = port;
        port = null;
        stalePort?.disconnect();
        scheduleReconnect();
      }
    }

    function connect() {
      try {
        const connectedPort = browser.runtime.connect({ name: 'cratemate-sidepanel' });
        port = connectedPort;
        connectedPort.onMessage.addListener((msg: any) => {
          if (port === connectedPort && msg?.type === 'STATE_UPDATE') {
            delayMs = 300;
            setState(msg.state as SharedState);
            setLoaded(true);
          }
        });
        connectedPort.onDisconnect.addListener(() => {
          if (port !== connectedPort) return;
          port = null;
          scheduleReconnect();
        });
        postCommand({ type: 'GET_STATE' });
      } catch {
        scheduleReconnect();
      }
    }

    sendCommand.current = postCommand;
    connect();
    return () => {
      mounted = false;
      sendCommand.current = undefined;
      clearTimeout(retry);
      const connectedPort = port;
      port = null;
      connectedPort?.disconnect();
    };
  }, []);

  if (!loaded) return null;

  const { uiMode, legitMode, hudVisible, hudCollapsed } = state.config;
  const onCommand = (cmd: UiCommand) => sendCommand.current?.(cmd);
  const update = (patch: Partial<CratemateConfig>) => onCommand({ type: 'UPDATE_CONFIG', patch });

  return (
    <div class="cm-root" style={{ height: '100%' }}>
      {uiMode === 'sidepanel' ? (
        <App state={state} variant="sidepanel" onCommand={onCommand} />
      ) : (
        <div class="cm-panel sidepanel">
          <div class="cm-header">
            <CratemateBrand backend={state.backend} />
          </div>
          <div class="cm-body">
            <div class="cm-group">
              <div class="cm-group-title">Floating HUD</div>
              <div class="cm-hint">
                {legitMode
                  ? 'Legit Mode is hiding the Floating HUD.'
                  : 'Floating HUD mode is active on Chess.com.'}
              </div>
              <button type="button" class="cm-btn primary" onClick={() => update({ uiMode: 'sidepanel' })}>
                Switch to Side Panel
              </button>
              {legitMode ? (
                <button
                  type="button"
                  class="cm-btn"
                  onClick={() => update({ legitMode: false, hudVisible: true, hudCollapsed: false })}
                >
                  Exit Legit &amp; Show HUD
                </button>
              ) : (
                (!hudVisible || hudCollapsed) && (
                  <button type="button" class="cm-btn" onClick={() => update({ hudVisible: true, hudCollapsed: false })}>
                    Show Floating HUD
                  </button>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

render(<SidePanelApp />, document.getElementById('app')!);
