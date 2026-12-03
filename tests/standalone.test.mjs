import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, sep } from 'node:path';
import { createSignalPipeline } from 'dynamic-signal-filter';
import { createNodeSignalPipeline } from 'dynamic-signal-filter/node';
import { createBrowserSignalPipeline } from 'dynamic-signal-filter/browser';
import { SignalProcessor } from 'dynamic-signal-filter/processing';

const root = fileURLToPath(new URL('../', import.meta.url));
test('standalone public entry points resolve without the parent device package', async () => {
  for (const factory of [createSignalPipeline, createNodeSignalPipeline, createBrowserSignalPipeline, SignalProcessor]) assert.equal(typeof factory, 'function');
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.dependencies || {}, {});
  assert.equal(Object.keys(manifest.devDependencies).some(name => name.startsWith('health-codec')), false);
  assert.equal(Object.values(manifest.scripts).some(command => command.includes('../health-codec/')), false);
});

test('all static relative implementation imports stay inside the standalone source tree', async () => {
  let checked = 0;
  const source = resolve(root, 'src');
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) { await visit(path);continue; }
      if (!/\.(?:ts|mjs)$/.test(entry.name)) continue;
      const text = await readFile(path, 'utf8');
      for (const match of text.matchAll(/(?:from\s*|import\s*\(\s*|import\s*)['"](\.[^'"]+)['"]/g)) {
        const target = resolve(dirname(path), match[1]);
        assert.ok(target.startsWith(source + sep), `${path} imports outside src: ${match[1]}`);checked++;
      }
    }
  }
  await visit(source);assert.ok(checked > 30);
});
