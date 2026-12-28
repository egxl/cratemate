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
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
    permissions: ['storage', 'tabs', ...(browser === 'firefox' ? [] : ['sidePanel', 'offscreen'])],
    host_permissions: [
      'https://www.chess.com/*',
      'http://127.0.0.1/*',
      'ws://127.0.0.1/*',
    ],
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: 'cratemate@egxl.github.io',
              strict_min_version: '128.0',
            },
          },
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
