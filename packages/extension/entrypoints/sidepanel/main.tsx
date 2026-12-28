import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { DEFAULT_CONFIG } from '@cratemate/shared';
import { App } from '../../src/ui/App';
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

  return (
    <div class="cm-root" style={{ height: '100%' }}>
      <App state={state} variant="sidepanel" onCommand={(cmd) => sendCommand.current?.(cmd)} />
    </div>
  );
}

render(<SidePanelApp />, document.getElementById('app')!);
