import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const outDir = path.join(repoRoot, 'packages', 'extension', 'public', 'wasm');

const RELEASE_API = 'https://api.github.com/repos/nmrugg/stockfish.js/releases/latest';
const USER_AGENT = 'cratemate-fetch-wasm/0.1';

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

async function downloadFile(url, dest) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: ${res.status} ${res.statusText}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(dest, buf);
  return buf;
}

async function main() {
  const release = await fetchJson(RELEASE_API);
  const assets = Array.isArray(release.assets) ? release.assets : [];

  const jsAsset = assets.find((a) => /^stockfish-.*-lite-single\.js$/.test(a.name));
  const wasmAsset = assets.find((a) => /^stockfish-.*-lite-single\.wasm$/.test(a.name));

  if (!jsAsset || !wasmAsset) {
    throw new Error(
      `Could not find lite-single JS/WASM assets in ${release.tag_name}. Found: ${assets
        .map((a) => a.name)
        .join(', ')}`,
    );
  }

  await fs.mkdir(outDir, { recursive: true });
  const jsDest = path.join(outDir, 'stockfish.js');
  const wasmDest = path.join(outDir, 'stockfish.wasm');

  console.log(`Downloading ${release.tag_name}: ${jsAsset.name} and ${wasmAsset.name}...`);
  const [jsBuf, wasmBuf] = await Promise.all([
    downloadFile(jsAsset.browser_download_url, jsDest),
    downloadFile(wasmAsset.browser_download_url, wasmDest),
  ]);

  // If the JS loader hardcodes the original versioned .wasm filename, rewrite it to stockfish.wasm.
  let jsText = jsBuf.toString('utf8');
  if (jsText.includes(wasmAsset.name)) {
    jsText = jsText.replaceAll(wasmAsset.name, 'stockfish.wasm');
    await fs.writeFile(jsDest, jsText, 'utf8');
    console.log(`Patched wasm reference in stockfish.js (${wasmAsset.name} -> stockfish.wasm)`);
  }

  if (jsText.includes('stockfish.wasm') || jsText.includes('.wasm')) {
    console.log(
      `[ok] Wrote ${path.relative(repoRoot, jsDest)} (${jsText.length} bytes) and ${path.relative(
        repoRoot,
        wasmDest,
      )} (${wasmBuf.length} bytes)`,
    );
  } else {
    throw new Error('Downloaded stockfish.js does not appear to reference a .wasm binary.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
