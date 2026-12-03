import { createSignalRecording, createSignalPipeline } from 'dynamic-signal-filter';

// Two 30-second signals with the same noise burst at different times.
const samples = at => Float64Array.from({ length: 600 }, (_, i) => {
  const t = i / 20 - at;
  return t >= 0 && t < 2 ? Math.sin(Math.PI * t / 2) : 0;
});
const training = createSignalRecording({ id: 'training', values: samples(5), sampleRateHz: 20, unit: 'mV' });
const test = createSignalRecording({ id: 'test', values: samples(15), sampleRateHz: 20, unit: 'mV' });
const labels = [{ label: 'Noise', type: 'artifact', startTimeMs: 5000, endTimeMs: 7000 }];

const filter = createSignalPipeline({
  recipe: { channelKeys: ['signal'], analysisRateHz: 20, lowpassHz: 8, detrend: 'none' },
  scan: { threshold: 0.9 },
  cleanup: { signalChannel: 'signal', method: 'mask' },
});
try {
  await filter.fit(training, labels);
  const result = await filter.process(test, { mode: 'filter' });
  console.log('Matches:', result.matches.map(({ startTimeMs, endTimeMs }) => ({ startTimeMs, endTimeMs })));
  console.log('Samples marked missing:', result.output.mask.filter(value => value === 1).length);
  // result.output.values has NaN in matching noise sections. Original readings stay unchanged.
} finally {
  filter.close();
}
