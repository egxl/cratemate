import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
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
  const [port, setPort] = useState<RuntimePort | null>(null);

  useEffect(() => {
    const p = browser.runtime.connect({ name: 'cratemate-sidepanel' });
    setPort(p);
    p.onMessage.addListener((msg: any) => {
      if (msg?.type === 'STATE_UPDATE') setState(msg.state as SharedState);
    });
    p.postMessage({ type: 'GET_STATE' } satisfies UiCommand);
    return () => p.disconnect();
  }, []);

  const onCommand = (cmd: UiCommand) => {
    port?.postMessage(cmd);
  };

  return (
    <div class="cm-root" style={{ height: '100%' }}>
      <App state={state} variant="sidepanel" onCommand={onCommand} />
    </div>
  );
}

render(<SidePanelApp />, document.getElementById('app')!);
