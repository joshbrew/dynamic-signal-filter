// Run from the package directory: npm run build, then node examples/quickstart.mjs
import { createSignalPipeline } from 'dynamic-signal-filter';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHeartRateSimulation } from './heart-rate-simulation.js';

// Replace these simulated recordings and labels with your own data.
const { recordings: [training, test], starters } = createHeartRateSimulation({
  scenario: 'both', motionTestSeed: 1710,
});
const labels = starters.map(example => ({
  label: example.label,
  type: example.background ? 'background'
    : example.label === 'Motion artifact' ? 'artifact' : 'event',
  startTimeMs: example.startTimeMs,
  endTimeMs: example.endTimeMs,
}));

const filter = createSignalPipeline({
  recipe: { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: 0.4, detrend: 'none' },
  scan: { stepMs: 500, threshold: 0.72 },
  cleanup: {
    signalChannel: 'heartRate', method: 'reference', referenceChannels: ['motion'],
    application: { maxInterpolationMs: 120000 },
  },
});

try {
  const calibration = await filter.fit(training, labels);
  const result = await filter.process(test, { mode: 'filter' });
  console.log('Calibration:', calibration.status, calibration.reason);
  console.log('Matches:', result.matches.length);
  console.log('Original readings:', result.raw.values.length);
  console.log('Filtered samples:', result.output.mask.filter(value => value === 2).length);
  console.log('Missing samples:', result.output.mask.filter(value => value === 1).length);
  // result.output.values contains the filtered readings; input data stays unchanged.
  await mkdir('.temp', { recursive: true });
  await writeFile('.temp/quickstart-filter.json', JSON.stringify(await filter.export()));
  console.log('Saved: .temp/quickstart-filter.json');
} finally {
  filter.close();
}
