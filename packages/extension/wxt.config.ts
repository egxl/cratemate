import { defineConfig } from 'wxt';
import preact from '@preact/preset-vite';

export default defineConfig({
  vite: () => ({
    plugins: [preact()],
  }),
  manifest: ({ browser }) => ({
    name: 'Cratemate',
    short_name: 'Cratemate',
    description:
      'Multi-engine Chess.com toolkit powered by a local Rust UCI bridge (Stockfish, Drawfish, WorstFish, Arena, Safe Premove, Move Quality) with WASM fallback.',
    permissions: ['storage', 'tabs', ...(browser === 'firefox' ? [] : ['sidePanel'])],
    host_permissions: [
      'https://www.chess.com/*',
      'http://127.0.0.1/*',
      'ws://127.0.0.1/*',
    ],
    ...(browser === 'firefox'
      ? {
          sidebar_action: {
            default_panel: 'sidepanel.html',
            default_title: 'Cratemate',
          },
        }
      : {
          side_panel: {
            default_path: 'sidepanel.html',
          },
        }),
    action: {
      default_title: 'Cratemate',
    },
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
    },
    web_accessible_resources: [
      {
        resources: ['wasm/*'],
        matches: ['https://www.chess.com/*'],
      },
    ],
  }),
});
