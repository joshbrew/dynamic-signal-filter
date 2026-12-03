import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFile, unlink, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url)),
  require = createRequire(import.meta.url);
execFileSync(
  process.execPath,
  [join(dirname(require.resolve('typescript/package.json')), 'bin/tsc'), '-p', 'tsconfig.json'],
  { cwd: root, stdio: 'inherit' },
);
const shared = {
  absWorkingDir: root,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  treeShaking: true,
  logLevel: 'warning',
  outbase: 'src',
  outdir: 'dist',
};
const entries = [
  'src/index.ts',
  'src/core/source.ts',
  ...(await Promise.all(
    ['analysis', 'processing'].map(async (dir) =>
      (await readdir(join(root, 'src', dir)))
        .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
        .map((name) => `src/${dir}/${name}`),
    ),
  ).then((groups) => groups.flat())),
];
await build({ ...shared, platform: 'browser', entryPoints: entries });
await build({
  ...shared,
  platform: 'node',
  entryPoints: [
    'src/analysis/node.mjs',
    'src/analysis/event-node.mjs',
    'src/analysis/signal-node.mjs',
  ],
  outExtension: { '.js': '.mjs' },
});
await copyFile(join(root, 'src/analysis/node.d.ts'), join(root, 'dist/analysis/node.d.ts'));
if (!process.argv.includes('--library')) {
  if (existsSync(join(root, 'examples/event-lab.js')))
    await build({
      ...shared,
      platform: 'browser',
      entryPoints: ['examples/event-lab.js'],
      outbase: 'examples',
      outdir: 'dist/examples',
      minify: true,
    });
  await import('./build-heart-rate-demo.mjs');
  // Demo runtimes are served from the contributor cache, never copied into package outputs.
  // Remove only these known files left by the earlier contributor build.
  for (const name of [
    'ort.wasm.min.mjs',
    'ort-wasm-simd-threaded.mjs',
    'ort-wasm-simd-threaded.wasm',
  ])
    await unlink(join(root, 'dist/examples/ort', name)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
}
console.log(
  process.argv.includes('--library')
    ? 'Built dynamic-signal-filter: API and workers.'
    : 'Built standalone dynamic-signal-filter: API, workers and testing pages.',
);
