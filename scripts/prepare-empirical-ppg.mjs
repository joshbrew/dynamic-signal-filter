// Opt-in preparation, never part of a package build. Source data stays outside npm.
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
const moduleName = process.env.WFDB_MODULE;
if (!moduleName) throw Error('Set WFDB_MODULE to a reader module exporting openWfdb, wfdbPhysical and readWfdbAnnotations. Or import a prepared JSON in the PPG page.');
const { openWfdb, wfdbPhysical, readWfdbAnnotations } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
import { createFilter } from '../dist/processing/index.js';
const cache = new URL('../.cache/empirical-ppg/', import.meta.url);
const output = new URL('../dist/examples/empirical-ppg-data/', import.meta.url);
await mkdir(output, { recursive: true });
// Nested npm ignore applies even when the parent dist directory is in `files`.
await writeFile(new URL('.npmignore', output), '*\n');
const checksums = new Map((await readFile(new URL('SHA256SUMS.txt', cache), 'utf8')).split(/\r?\n/).filter(Boolean).map(line => { const [hash, name] = line.trim().split(/\s+/);return [name.replace(/^\*|^\.\//g, ''), hash]; }));
async function verified(name) { const data = await readFile(new URL(name, cache));if (createHash('sha256').update(data).digest('hex') !== checksums.get(name)) throw Error('Checksum mismatch: ' + name);return data; }
const records = [];
for (const id of ['s1_sit', 's1_walk', 's1_run', 's2_walk', 's2_run']) {
  const header = await verified(id + '.hea'), data = await verified(id + '.dat'), annotations = await verified(id + '.atr');
  const reader = await openWfdb({ header, files: { [id + '.dat']: data } });
  const frames = Number(reader.manifest.frames), fs = reader.manifest.header.frameRateHz;
  if (fs !== 500) throw Error('Unexpected source rate');
  const wanted = ['pleth_1', 'pleth_2', 'pleth_3', 'a_x', 'a_y', 'a_z', 'ecg'];
  const values = Object.fromEntries(wanted.map(key => [key, []]));
  // All filters are causal; decimation happens only AFTER filtering. Raw source files
  // remain cached. This reproducible view has preprocessing phase delay, not zero phase.
  const filters = Object.fromEntries(wanted.map(key => [key, createFilter(key === 'ecg' ? { type: 'bandpass-range', lowHz: .5, highHz: 35, order: 4 } : { type: 'bandpass-range', lowHz: .5, highHz: 8, order: 4 }, fs)]));
  for (let start = 0; start < frames; start += 2500) {
    const block = await reader.readSignals({ startFrame: BigInt(start), frameCount: Math.min(2500, frames - start) });
    for (const channel of block.parts[0].channels) {
      const key = channel.signal.description;if (!wanted.includes(key)) continue;
      const physical = wfdbPhysical(channel).values;
      for (let i = 0; i < physical.length; i++) {
        const v = physical[i];if (!Number.isFinite(v)) { filters[key].reset(); }
        const y = Number.isFinite(v) ? filters[key].step(v) : NaN;
        const divisor = key === 'ecg' ? 4 : key.startsWith('a_') ? 10 : 5;
        if ((start + i) % divisor === 0) values[key].push(Number.isFinite(y) ? Math.round(y * 1e6) / 1e6 : null);
      }
    }
  }
  await reader.close();
  const ecgRPeaksMs = [];
  for await (const event of readWfdbAnnotations(annotations)) if (event.kind === 'annotation' && event.code === 1) ecgRPeaksMs.push(Number(event.sample) * 1000 / fs);
  const item = { version: 1, id, subject: id.split('_')[0], activity: id.split('_')[1], durationMs: frames * 1000 / fs,
    source: { name: 'Pulse Transit Time PPG Dataset', version: '1.1.0', url: 'https://physionet.org/content/pulse-transit-time-ppg/1.1.0/', doi: '10.13026/jpan-6n92', license: 'ODbL-1.0', authors: 'Mehrgardt, Khushi, Poon & Withana (2022)', sourceRateHz: fs, sha256: checksums.get(id + '.dat'), format: 'WFDB 212',
      transformations: 'Physical WFDB calibration; causal order-4 highpass .5 Hz + lowpass 8 Hz, decimated PPG 100 Hz and ACC 50 Hz; ECG .5–35 Hz,125 Hz. First 5 s excluded as warm-up. Causal filter phase delay retained. No ECG or annotations used by cleanup.' },
    ppgRateHz: 100, accelerationRateHz: 50, ecgRateHz: 125, channels: values, evaluation: { ecgRPeaksMs, cleanPpgAvailable: false, expertArtifactLabelsAvailable: false } };
  await writeFile(new URL(id + '.json', output), JSON.stringify(item));
  records.push({ id, subject: item.subject, activity: item.activity, durationMs: item.durationMs, file: id + '.json' });
  console.log(id, 'prepared', Math.round(item.durationMs / 1000), 'seconds, ECG beats', ecgRPeaksMs.length);
}
await copyFile(new URL('LICENSE.txt', cache), new URL('LICENSE.txt', output));
await writeFile(new URL('index.json', output), JSON.stringify({ version: 1, records, attribution: 'Mehrgardt P, Khushi M, Poon S, Withana A. Pulse Transit Time PPG Dataset v1.1.0 (2022). PhysioNet. doi:10.13026/jpan-6n92. ODbL-1.0. Derived, causally filtered/decimated views; original inputs remain in the local contributor cache.' }, null, 2));
