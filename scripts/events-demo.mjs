if (!process.argv.includes('--no-build')) await import('./build-analysis.mjs');
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, sep, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.env.PORT || process.env.HEALTH_CODEC_EVENTS_PORT || 4175);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error('PORT must be within 1..65535');
const require = createRequire(import.meta.url);
let ortRoot = process.env.ORT_DIST_DIR ? resolve(process.env.ORT_DIST_DIR) : null;
if (!ortRoot) try { ortRoot = dirname(require.resolve('onnxruntime-web')); } catch { /* Optional runtime. */ }
const ppgRoot = process.env.PPG_DATA_DIR ? resolve(process.env.PPG_DATA_DIR) : resolve(root, 'dist/examples/empirical-ppg-data');
const runtimeFiles = new Set(['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']);
const within = (base, file) => file.startsWith(base + sep);
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/') { response.writeHead(302, { Location: '/dist/examples/pulse-lab.html' }).end();return; }
  const path = url.pathname;
  if (!path.startsWith('/examples/') && !path.startsWith('/dist/')) { response.writeHead(404).end();return; }
  let file;
  try {
    const decoded = decodeURIComponent(path), ortPrefix = '/dist/examples/ort/', dataPrefix = '/dist/examples/empirical-ppg-data/';
    if (decoded.startsWith(ortPrefix) && runtimeFiles.has(decoded.slice(ortPrefix.length))) {
      if (!ortRoot) { response.writeHead(404).end('Optional onnxruntime-web is not installed.');return; }
      file = resolve(ortRoot, decoded.slice(ortPrefix.length));
    } else if (decoded.startsWith(dataPrefix)) {
      file = resolve(ppgRoot, decoded.slice(dataPrefix.length));
      if (!within(ppgRoot, file)) { response.writeHead(403).end();return; }
    } else {
      file = resolve(root, '.' + decoded);
      if (!['examples', 'dist'].some(folder => within(resolve(root, folder), file))) { response.writeHead(403).end();return; }
    }
  } catch { response.writeHead(400).end();return; }
  try {
    const data = await readFile(file);response.writeHead(200, { 'Content-Type': ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' })[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });response.end(data);
  } catch { response.writeHead(404).end(); }
});
server.listen(port, '127.0.0.1', () => console.log('Dynamic signal filter: http://127.0.0.1:' + port));
process.once('SIGINT', () => server.close());process.once('SIGTERM', () => server.close());
