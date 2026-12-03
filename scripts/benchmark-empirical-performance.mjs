import { readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { empiricalRecording, empiricalMotionSuggestions } from '../examples/empirical-ppg-data.js';
const bundle = await build({ entryPoints: [fileURLToPath(new URL('../examples/empirical-ppg-session.js', import.meta.url))], bundle: true, format: 'esm', platform: 'node', write: false });
const { createEmpiricalPpgSession } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const data = JSON.parse(await readFile(new URL('../dist/examples/empirical-ppg-data/s1_walk.json', import.meta.url), 'utf8'));
const session = createEmpiricalPpgSession(), annotations = empiricalMotionSuggestions(empiricalRecording(data));
await session.run({ kind: 'load', data });await session.run({ kind: 'train', annotations, calibrationId: data.id, calibrationThroughMs: 125000 });
const cold = [], views = [], fullPayload = [], visiblePayload = [];
for (let i = 0; i < 20; i++) {
  const throughMs = 160000 + i * 2000, command = { kind: 'analyze', recordingId: data.id, throughMs, annotations, cleanup: 'fir', method: 'features', threshold: .5 };
  // Same full 60-second/three-axis payload as the prior worker, versus the default
  // 30-second screen with extra axes collapsed. Compare data size, not algorithm accuracy.
  const full = await session.run({ ...command, showAxes: true });
  const view = await session.run({ ...command, viewStartMs: throughMs - 30000, showAxes: false });
  if (!view.performance.scanCacheHit || !view.performance.cleanupCacheHit || JSON.stringify(full.events) !== JSON.stringify(view.events)) throw Error('Display-only cache changed inference');
  cold.push(full.performance.totalMs);views.push(view.performance.totalMs);fullPayload.push(full.performance.transferBytes);visiblePayload.push(view.performance.transferBytes);
}
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const report = { dataset: 'PhysioNet PTT v1.1.0/s1_walk', checks: 20, uncachedAnalysisMedianMs: median(cold), cachedViewMedianMs: median(views), full60SecondAllAxesBytes: median(fullPayload), default30SecondCollapsedAxesBytes: median(visiblePayload), payloadReductionPercent: 100 * (1 - median(visiblePayload) / median(fullPayload)), cachedViewNewScans: 0,
  scope: 'Node CPU session microbenchmark. No download/JSON load, browser rendering or inter-thread transport timing included. Cache speedup applies to display-only changes; new incoming data still requires normal inference. Native samples and detector parameters are unchanged.' };
await writeFile(new URL('../docs/empirical-performance.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');console.log(JSON.stringify(report));
