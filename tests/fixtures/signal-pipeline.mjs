import { createHeartRateSimulation } from '../../examples/heart-rate-simulation.js';
export function referenceFixture() {
  const simulation = createHeartRateSimulation({ scenario: 'both', motionTestSeed: 1710 });
  return { ...simulation, labels: simulation.starters.map(a => ({ recordingId: a.recordingId, label: a.label, type: a.background ? 'background' : a.label === 'Motion artifact' ? 'artifact' : 'event', startTimeMs: a.startTimeMs, endTimeMs: a.endTimeMs })), options: { recipe: { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 7 }, scan: { threshold: .72, stepMs: 500 }, cleanup: { signalChannel: 'heartRate', method: 'reference', referenceChannels: ['motion'], application: { maxInterpolationMs: 120000 } } } };
}
export function firFixture() {
  const duration = 100, fs = 100, rate = 50, starts = [10, 20, 30, 40, 50, 60, 70, 80], active = t => starts.some(s => t >= s && t < s + 4);
  let seed = 123;const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;return seed / 4294967296 - .5; };
  const axes = [0, 1, 2].map(() => { let previous = 0;return Float64Array.from({ length: duration * rate }, (_, i) => { previous = .6 * previous + random();return active(i / rate) ? previous * 3 : 0; }); });
  const clean = Float64Array.from({ length: duration * fs }, (_, i) => 2 * Math.sin(2 * Math.PI * 1.13 * i / fs));
  const values = Float64Array.from(clean, (x, i) => { const j = Math.floor(i / 2);return x - 1.8 * (axes[0][j - 2] || 0) + 1.1 * (axes[1][j - 1] || 0) - .6 * (axes[2][j - 3] || 0); });
  const source = { targetUserId: 'test', connectionId: 'fixture', deviceId: 'fixture', transport: 'simulation' };
  const block = (streamId, sampleRateHz, channels) => ({ source, streamId, sequence: 0, sampleRateHz, startTimeMs: 0, clockId: 'fixture-clock', channels });
  const recording = { id: 'fir-A', clockId: 'fixture-clock', channels: { ppg: { streamId: 'optical', key: 'ppg' }, ...Object.fromEntries(axes.map((_, i) => ['axis' + i, { streamId: 'motion', key: 'axis' + i }])) }, streams: [block('optical', fs, [{ key: 'ppg', unit: 'mV', values }]), block('motion', rate, axes.map((values, i) => ({ key: 'axis' + i, unit: 'g', values })))] };
  const label = (start, end, name, type) => ({ label: name, type, startTimeMs: start * 1000, endTimeMs: end * 1000 });
  return { recording, clean, labels: [...starts.map(t => label(t, t + 4, 'Motion', 'artifact')), label(5, 9, 'Background', 'background'), label(15, 19, 'Background', 'background')], options: { recipe: { channelKeys: ['ppg'], analysisRateHz: 25, lowpassHz: 8, detrend: 'constant', durationCandidatesPerLabel: 7 }, scan: { method: 'features', stepMs: 500, threshold: .4 }, cleanup: { signalChannel: 'ppg', method: 'fir', referenceChannels: ['axis0', 'axis1', 'axis2'] } } };
}
export function chunk(recording, from, to) {
  return { ...recording, streams: recording.streams.flatMap(b => { const begin = Math.max(0, Math.ceil((from - b.startTimeMs) * b.sampleRateHz / 1000 - 1e-7)), end = Math.min(b.channels[0].values.length, Math.ceil((to - b.startTimeMs) * b.sampleRateHz / 1000 - 1e-7));return end > begin ? [{ ...b, startTimeMs: b.startTimeMs + begin * 1000 / b.sampleRateHz, sequence: Math.max(0, Math.round(from + 100000)), channels: b.channels.map(c => ({ ...c, values: c.values.slice(begin, end) })) }] : []; }) };
}
