import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
// IIFE worker has no module fetches. Its optional runtime paths are never invoked by this app.
const worker = await build({ absWorkingDir: root, entryPoints: ['src/analysis/signal-worker.ts'], bundle: true, format: 'iife', target: 'es2022', platform: 'browser', write: false, minify: true });
// The example can consume the built public API in Node tests; the standalone build
// resolves that import to source so it also works before a package build exists.
const sourceApi = { name: 'analysis-source', setup(builder) { builder.onResolve({ filter: /^\.\.\/dist\/analysis\/index\.js$/ }, () => ({ path: join(root, 'src/analysis/index.ts') })); } };
const app = await build({ absWorkingDir: root, entryPoints: ['examples/heart-rate-lab.js'], bundle: true, format: 'esm', target: 'es2022', platform: 'browser', write: false, minify: true, outfile: 'pulse-lab.js', plugins: [sourceApi], define: { HEART_RATE_WORKER_SOURCE: JSON.stringify(worker.outputFiles[0].text) } });
const js = app.outputFiles.find(f => f.path.endsWith('.js')).text, css = app.outputFiles.find(f => f.path.endsWith('.css')).text;
const template = await readFile(join(root, 'examples/heart-rate-lab.html'), 'utf8');
// Module scope keeps top-level await and variable declarations isolated; all imports are bundled.
const html = template.replace('/*__APP_CSS__*/', () => css.replace(/<\/style/gi, '<\\/style')).replace('<script>/*__APP_JS__*/</script>', () => '<script type="module">' + js.replace(/<\/script/gi, '<\\/script') + '</script>');
await mkdir(join(root, 'dist/examples'), { recursive: true });
const output = join(root, 'dist/examples/pulse-lab.html');await writeFile(output, html);
console.log('Built offline Pulse lab: ' + output + ' (' + Math.round(Buffer.byteLength(html) / 1024) + ' KB, no external assets).');
await import('./build-empirical-ppg.mjs');
