import { createSignalPipeline, createSignalRecording, type AnalysisRecording, type SignalLabel, type PreparedSignalPipeline, type SignalPipeline } from 'dynamic-signal-filter';
import { createBrowserSignalPipeline } from 'dynamic-signal-filter/browser';
import { createNodeSignalPipeline } from 'dynamic-signal-filter/node';
declare const training: AnalysisRecording;
declare const source: AsyncIterable<AnalysisRecording>;
const labels: SignalLabel[] = [{ label: 'Motion', type: 'artifact', startTimeMs: 10000, endTimeMs: 14000 }];
const pipeline = createSignalPipeline({ recipe: { channelKeys: ['ppg'], analysisRateHz: 25, lowpassHz: 8 }, cleanup: { signalChannel: 'ppg', method: 'fir', referenceChannels: ['ax', 'ay', 'az'] } });
await pipeline.fit(training, labels);
const prepared: PreparedSignalPipeline = await pipeline.export();
const handles: SignalPipeline[] = [pipeline, await createBrowserSignalPipeline({ prepared }), await createNodeSignalPipeline({ prepared })];
for (const handle of handles) {
  await handle.read(source, result => { for (const match of result.matches) { const kind: 'event' | 'artifact' = match.type;void kind; }if (result.metrics.waveform.available) { const error: number | null = result.metrics.waveform.outputRmse;void error; } }, { mode: 'tag' });
  await handle.resetStream();handle.close();
}
// @ts-expect-error Label semantics must be explicit, not an arbitrary string.
await pipeline.fit(training, [{ label: 'Motion', type: 'noise', startTimeMs: 10000, endTimeMs: 14000 }]);
// @ts-expect-error Filtering and tagging are the only output modes.
await pipeline.process(training, { mode: 'reconstruct-perfectly' });

const simple: AnalysisRecording = createSignalRecording({ id: 'simple', values: [1, 2, 3], sampleRateHz: 100, unit: 'mV' });
const multirate: AnalysisRecording = createSignalRecording({ id: 'multirate', channels: {
  ppg: { values: new Float32Array(100), sampleRateHz: 100, unit: 'mV' },
  motion: { values: new Float64Array(50), sampleRateHz: 50, unit: 'g' },
} });
void simple; void multirate;
// @ts-expect-error Each channel needs its actual unit.
createSignalRecording({ id: 'missing-unit', values: [1, 2], sampleRateHz: 100 });
// @ts-expect-error The short and multichannel inputs are mutually exclusive.
createSignalRecording({ id: 'ambiguous', values: [1], sampleRateHz: 100, unit: 'mV', channels: {} });
