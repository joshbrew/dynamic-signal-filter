/** Shared, dependency-free dataset view. ECG annotations never enter the classifier
 * or cleanup inputs. The JSON contains causally filtered, explicitly decimated views.
 */
export function empiricalRecording(data, ppgChannel = 'pleth_1', motionChannel = 'magnitude') {
  if (data.version !== 1 || !/^s\d+_(sit|walk|run)$/.test(data.id) || !['pleth_1', 'pleth_2', 'pleth_3'].includes(ppgChannel) || !['magnitude', 'a_x', 'a_y', 'a_z'].includes(motionChannel)) throw Error('Unsupported empirical recording');
  if (data.ppgRateHz !== 100 || data.accelerationRateHz !== 50 || data.durationMs > 600000) throw Error('Invalid empirical rates/duration');
  if (!Number.isFinite(data.durationMs) || data.durationMs < 15000 || data.ecgRateHz !== 125 || !data.channels || !data.evaluation || !Array.isArray(data.evaluation.ecgRPeaksMs)) throw Error('Invalid empirical recording metadata');
  for (const key of ['pleth_1', 'pleth_2', 'pleth_3', 'a_x', 'a_y', 'a_z', 'ecg']) {
    const values = data.channels[key], rate = key === 'ecg' ? 125 : key.startsWith('a_') ? 50 : 100;
    if (!Array.isArray(values) || values.length > 75000 || Math.abs(values.length - data.durationMs * rate / 1000) > 1 || values.some(x => x !== null && (typeof x !== 'number' || !Number.isFinite(x)))) throw Error('Invalid empirical sample grid: ' + key);
  }
  if (data.evaluation.ecgRPeaksMs.length > 10000 || data.evaluation.ecgRPeaksMs.some((x, i, a) => !Number.isFinite(x) || x < 0 || x > data.durationMs || i > 0 && x <= a[i - 1])) throw Error('Invalid ECG evaluation annotations');
  const numeric = values => Float64Array.from(values, x => x === null ? NaN : x);
  const axes = ['a_x', 'a_y', 'a_z'].map(key => numeric(data.channels[key]));
  const motion = motionChannel === 'magnitude' ? Float64Array.from(axes[0], (_, i) => Math.hypot(...axes.map(a => a[i]))) : axes[['a_x', 'a_y', 'a_z'].indexOf(motionChannel)];
  const make = (streamId, key, unit, rate, values) => ({ streamId, sequence: 0, source: { targetUserId: data.id.split('_')[0], connectionId: 'physionet:' + data.id, deviceId: data.id, transport: 'file' }, clockId: data.id + ':clock', startTimeMs: 0, sampleRateHz: rate, channels: [{ key, unit, values }] });
  return { id: data.id, clockId: data.id + ':clock', channels: { ppg: { streamId: 'ppg', key: ppgChannel }, motion: { streamId: 'motion', key: motionChannel } }, streams: [make('ppg', ppgChannel, 'NU', 100, numeric(data.channels[ppgChannel])), make('motion', motionChannel, 'g', 50, motion), { ...make('motion-axes', 'a_x', 'g', 50, axes[0]), channels: axes.map((values, i) => ({ key: ['a_x', 'a_y', 'a_z'][i], unit: 'g', values })) }] };
}
export function empiricalSignals(recording) {
  const channel = (block, channelKey) => ({ recordingId: recording.id, clockId: recording.clockId, channelKey, startTimeMs: block.startTimeMs, sampleRateHz: block.sampleRateHz, values: block.channels[0].values });
  const axes = recording.streams.find(b => b.streamId === 'motion-axes');
  return { signal: channel(recording.streams[0], 'ppg'), reference: channel(recording.streams[1], 'motion'), references: axes?.channels.map(c => ({ ...channel(axes, c.key), values: c.values })) ?? [] };
}
/** Bounded arrival window, with no endpoint extension or looping across record seams. */
export function empiricalWindow(recording, throughMs, historyMs = 60000) {
  if (!Number.isFinite(throughMs) || !Number.isFinite(historyMs) || historyMs < 1000 || historyMs > 600000) throw Error('Invalid empirical window');
  const start = Math.max(5000, throughMs - historyMs);
  return { ...recording, streams: recording.streams.map(b => {
    const first = Math.max(0, Math.ceil((start - b.startTimeMs) * b.sampleRateHz / 1000)), end = Math.max(first, Math.min(b.channels[0].values.length, Math.floor((throughMs - b.startTimeMs) * b.sampleRateHz / 1000 + 1e-7) + 1));
    return { ...b, startTimeMs: b.startTimeMs + first * 1000 / b.sampleRateHz, channels: b.channels.map(c => ({ ...c, values: c.values.slice(first, end) })) };
  }) };
}

/** Cheap display-only arrival update. Newly arrived data is raw; only previously
 * computed estimates on matching timestamps can appear green. Never invokes a model.
 */
export function empiricalPreview(recording, throughMs, historyMs, previous, showAxes = false) {
  const window = empiricalWindow(recording, throughMs, historyMs);
  if (!showAxes) window.streams = window.streams.filter(b => b.streamId !== 'motion-axes');
  const block = window.streams[0], values = new Float64Array(block.channels[0].values.length).fill(NaN), mask = new Uint8Array(values.length);
  if (previous?.window.id === recording.id && previous.window.clockId === recording.clockId && previous.window.streams[0].channels[0].key === recording.streams[0].channels[0].key) {
    const old = previous.window.streams[0];
    for (let i = 0; i < values.length; i++) {
      const time = block.startTimeMs + i * 1000 / block.sampleRateHz, index = Math.round((time - old.startTimeMs) * old.sampleRateHz / 1000);
      if (time <= previous.throughMs && index >= 0 && index < previous.cleaned.values.length && previous.cleaned.mask[index] === 2) { values[i] = previous.cleaned.values[index];mask[i] = 2; }
    }
  }
  return { window, throughMs, cleaned: { values, mask, replacements: [] } };
}
/** Motion suggestions are heuristic review aids, NOT expert artifact annotations.
 * Fixed 4-second windows in calibration time only. No ECG, PPG quality or test data.
 */
export function empiricalMotionSuggestions(recording, throughMs = 125000) {
  const block = recording.streams[1], rows = [];
  for (let t = 10000; t + 4000 <= Math.min(125000, throughMs); t += 6000) {
    const begin = Math.round(t * block.sampleRateHz / 1000), values = block.channels[0].values.slice(begin, begin + 4 * block.sampleRateHz);
    if (values.length !== 4 * block.sampleRateHz || !values.every(Number.isFinite)) continue;
    rows.push({ startTimeMs: t, endTimeMs: t + 4000, rms: Math.sqrt(values.reduce((s, x) => s + x * x, 0) / values.length) });
  }
  const ranked = [...rows].sort((a, b) => b.rms - a.rms), highCount = Math.min(8, Math.floor(ranked.length * 2 / 3)), lowCount = Math.min(4, ranked.length - highCount), high = ranked.slice(0, highCount), low = lowCount ? ranked.slice(-lowCount) : [];
  return [...high.map(r => ({ ...r, label: 'Motion', background: false })), ...low.map(r => ({ ...r, label: 'Background', background: true }))].map((r, i) => ({ ...r, id: `${recording.id}-suggested-${i}`, recordingId: recording.id, clockId: recording.clockId, origin: 'starter', channelKeys: ['ppg', 'motion'], provenance: 'accelerometer-RMS heuristic; explicitly accepted, not expert ground truth' }));
}
/** Evaluation only: ECG timing is a heart-rate reference, never a clean PPG target. */
export function empiricalEcgRate(data, fromMs, throughMs) {
  const peaks = data.evaluation.ecgRPeaksMs.filter(t => t >= fromMs && t <= throughMs);
  const intervals = peaks.slice(1).map((t, i) => t - peaks[i]).filter(t => t >= 250 && t <= 2000).sort((a, b) => a - b);
  return intervals.length >= 3 ? 60000 / intervals[Math.floor(intervals.length / 2)] : null;
}
