/** Synthetic BPM readings, not an ECG or a physiological heart model. No detector sees truth. */
export function createHeartRateSimulation(input = {}) {
  const settings = { seed: 42, motionTestSeed: 1709, accelerationRateHz: 12.5, baseline: 68, spikeHeight: 45, noise: 1.5, variation: 1, scenario: 'clean', ...input };
  for (const [key, low, high] of [['seed', 0, 4294967295], ['baseline', 45, 100], ['spikeHeight', 0, 90], ['noise', 0, 5], ['variation', 0, 1.5]]) {
    if (!Number.isFinite(settings[key]) || settings[key] < low || settings[key] > high) throw Error('Invalid simulation ' + key);
  }
  if (!Number.isInteger(settings.seed)) throw Error('Seed must be an integer');
  if (!Number.isInteger(settings.motionTestSeed) || settings.motionTestSeed < 0 || settings.motionTestSeed > 4294967295) throw Error('Invalid motion test seed');
  if (!Number.isFinite(settings.accelerationRateHz) || settings.accelerationRateHz < 2 || settings.accelerationRateHz > 100 || !Number.isInteger(settings.accelerationRateHz * 60)) throw Error('Invalid acceleration sample rate');
  if (!['clean', 'motion', 'both'].includes(settings.scenario)) throw Error('Invalid simulation scenario');
  const truth = [], cleanRecordings = [], durationSeconds = 720;
  const recordings = [0, 1].map(session => {
    const id = 'pulse:' + (session ? 'B' : 'A'), clockId = id + ':clock', sampleRateHz = session ? 2 : 1;
    const starts = session ? [42, 160, 285, 418, 535, 635] : [65, 185, 300, 420, 540, 635];
    const durations = session ? [24, 80, 45, 70, 30, 50] : [30, 58, 85, 38, 70, 40];
    const events = starts.map((start, i) => ({ recordingId: id, clockId, label: 'spike', startTimeMs: start * 1000,
      endTimeMs: (start + durations[i] * (1 + settings.variation * .18 * Math.sin(i * 1.7 + session))) * 1000 }));
    if (settings.spikeHeight > 0 && settings.scenario !== 'motion') truth.push(...events);
    let motionSeed = (settings.seed + (session ? settings.motionTestSeed : 731)) >>> 0;
    const motionRandom = () => { motionSeed = (Math.imul(motionSeed, 1664525) + 1013904223) >>> 0;return motionSeed / 4294967296; };
    const motion = [];
    for (let attempt = 0; motion.length < (session ? 12 : 10) && attempt < 20000; attempt++) {
      const start = Math.round(45 + motionRandom() * 640), duration = 7 + Math.round(motionRandom() * 13), end = start + duration;
      if (motion.some(e => start < e.endTimeMs / 1000 + 8 && end > e.startTimeMs / 1000 - 8)) continue;
      // A labels have clean context and no genuine pulse underneath; B may overlap pulses.
      if (!session && events.some(e => start < e.endTimeMs / 1000 + 4 && end > e.startTimeMs / 1000 - 4)) continue;
      motion.push({ recordingId: id, clockId, label: 'Motion artifact', startTimeMs: start * 1000, endTimeMs: end * 1000,
        amplitude: 30 + 45 * motionRandom(), phase: motionRandom() * 2 * Math.PI, lobes: 2 + 2 * motionRandom(), skew: .75 + .5 * motionRandom(),
        knots: Array.from({ length: 9 }, () => motionRandom()), lagSeconds: session ? Math.round(motionRandom() * 2) / 2 : 0 });
    }
    motion.sort((a, b) => a.startTimeMs - b.startTimeMs);
    if (motion.length !== (session ? 12 : 10)) throw Error('Could not place motion examples');
    if (settings.scenario !== 'clean') truth.push(...motion.map(({ recordingId, clockId, label, startTimeMs, endTimeMs }) => ({ recordingId, clockId, label, startTimeMs, endTimeMs })));
    let seed = (settings.seed + session * 997) >>> 0;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;return seed / 4294967296; };
    // Real past/future synthetic context keeps centered filtering out of the visible session edges.
    const paddingSeconds = 60;
    const values = Float64Array.from({ length: (durationSeconds + 2 * paddingSeconds) * sampleRateHz }, (_, i) => {
      const t = i / sampleRateHz - paddingSeconds;
      let value = settings.baseline + 2.3 * Math.sin(t * .023 + session) + 1.1 * Math.sin(t * .31) + .7 * Math.sin(t * .75) + settings.noise * (random() + random() + random() - 1.5);
      for (let j = 0; settings.scenario !== 'motion' && j < events.length; j++) {
        const event = events[j], u = (t * 1000 - event.startTimeMs) / (event.endTimeMs - event.startTimeMs);
        if (u < 0 || u >= 1) continue;
        const rise = .2, shape = u < rise ? Math.sin(Math.PI / 2 * u / rise) ** 2 : ((1 - u) / (1 - rise)) ** 2;
        value += settings.spikeHeight * (.88 + .12 * Math.cos(j + session)) * shape;
      }
      return value;
    });
    // Keep the uncorrupted reference solely for plotting/evaluation, never detection.
    const cleanValues = values.slice();
    const motionWave = (e, u) => {
      if (u < 0 || u >= 1) return 0;
      const phase = u ** e.skew, k = Math.min(7, Math.floor(phase * 8)), f = phase * 8 - k;
      const rough = e.knots[k] * (1 - f) + e.knots[k + 1] * f;
      return Math.sin(Math.PI * u) ** 2 * (.62 + .22 * Math.cos(2 * Math.PI * e.lobes * phase + e.phase) + .3 * (rough - .5));
    };
    const acceleration = Float64Array.from({ length: Math.round((durationSeconds + 2 * paddingSeconds) * settings.accelerationRateHz) }, (_, i) => .012 + .006 * Math.sin(i * 1.73 + session) ** 2);
    if (settings.scenario !== 'clean') for (let i = 0; i < values.length; i++) {
      const t = i / sampleRateHz - paddingSeconds;
      for (let j = 0; j < motion.length; j++) {
        const e = motion[j], u = (t * 1000 - e.startTimeMs) / (e.endTimeMs - e.startTimeMs);
        values[i] += e.amplitude * motionWave(e, u);
      }
    }
    if (settings.scenario !== 'clean') for (let i = 0; i < acceleration.length; i++) {
      const t = i / settings.accelerationRateHz - paddingSeconds;
      for (const e of motion) {
        const movement = motionWave(e, (t * 1000 - e.startTimeMs + e.lagSeconds * 1000) / (e.endTimeMs - e.startTimeMs));
        acceleration[i] += (e.amplitude / 35) * movement + .035 * movement * Math.sin(i * 2.1);
      }
    }
    const recording = { id, clockId, channels: { heartRate: { streamId: 'heart-rate', key: 'bpm' } }, streams: [{
      source: { targetUserId: 'synthetic', connectionId: id, deviceId: 'synthetic-wearable', transport: 'simulation' },
      streamId: 'heart-rate', sequence: 0, sampleRateHz, startTimeMs: -paddingSeconds * 1000, clockId, channels: [{ key: 'bpm', unit: 'bpm', values }],
    }] };
    recording.channels.motion = { streamId: 'acceleration', key: 'dynamic-magnitude' };
    recording.streams.push({ ...recording.streams[0], streamId: 'acceleration', sampleRateHz: settings.accelerationRateHz, channels: [{ key: 'dynamic-magnitude', unit: 'g', values: acceleration }] });
    cleanRecordings.push({ ...recording, streams: [{ ...recording.streams[0], channels: [{ ...recording.streams[0].channels[0], values: cleanValues }] }] });
    return recording;
  });
  const aPulses = truth.filter(e => e.recordingId === recordings[0].id && e.label === 'spike');
  const aMotion = truth.filter(e => e.recordingId === recordings[0].id && e.label === 'Motion artifact');
  const starters = [aPulses[0], [...aPulses].sort((a, b) => (b.endTimeMs - b.startTimeMs) - (a.endTimeMs - a.startTimeMs))[0], ...aMotion].filter(Boolean).map((event, i) => ({ ...event, id: 'starter-' + i, channelKeys: ['heartRate'], origin: 'starter' }));
  // When height is zero, keep no positive starter instead of pretending an absent event exists.
  if (starters.length) starters.push({ id: 'starter-background', recordingId: recordings[0].id, clockId: recordings[0].clockId, label: 'background', background: true, startTimeMs: 10000, endTimeMs: 40000, channelKeys: ['heartRate'], origin: 'starter' });
  return { settings, recordings, cleanRecordings, truth, starters, durationSeconds, artifactLabels: settings.scenario === 'clean' ? [] : ['Motion artifact'] };
}

/** Extra, visible BPM gate applied after the generic shape detector; no truth/schedule access. */
export function applyHeartRateRiseGate(events, recording, minimumRise, receivedEndMs = 720000) {
  const block = recording.streams[0], values = block.channels[0].values, fs = block.sampleRateHz;
  return events.flatMap(event => {
    if (event.startTimeMs < 0 || event.endTimeMs > receivedEndMs) return [];
    const begin = Math.max(0, Math.floor((event.startTimeMs - block.startTimeMs) * fs / 1000)), end = Math.min(values.length, Math.ceil((event.endTimeMs - block.startTimeMs) * fs / 1000));
    const before = Array.from(values.subarray(Math.max(0, begin - Math.round(20 * fs)), begin)).sort((a, b) => a - b);
    const baseline = before.length ? before[Math.floor(before.length / 2)] : values[begin];
    let peakBpm = -Infinity, peakTimeMs = event.startTimeMs;for (let i = begin; i < end; i++) if (values[i] > peakBpm) { peakBpm = values[i];peakTimeMs = block.startTimeMs + i * 1000 / fs; }
    const riseBpm = peakBpm - baseline;
    return riseBpm >= minimumRise ? [{ ...event, riseBpm, peakBpm, peakTimeMs }] : [];
  });
}

/** Optional BPM-specific onset estimate, independent of matching scores/training.
 * Require >=8 baseline samples over >=8 seconds plus >=3 rise samples over >=1.5s.
 * Search at most 60s before a match; never cross a gap or use unreceived samples.
 * Keep the original matching window and decline to guess without stable context.
 */
export function estimateHeartRateRiseStarts(events, recording, receivedEndMs = 720000) {
  const block = recording.streams[0], values = block.channels[0].values, fs = block.sampleRateHz, dt = 1000 / fs;
  const baselineCount = Math.max(8, Math.ceil(8 * fs) + 1), riseCount = Math.max(3, Math.ceil(1.5 * fs) + 1);
  const median = sorted => sorted[Math.floor(sorted.length / 2)];
  return events.map(event => {
    const begin = Math.floor((event.startTimeMs - block.startTimeMs) / dt), peak = Math.min(values.length - 1, Math.floor((Math.min(event.peakTimeMs, receivedEndMs) - block.startTimeMs) / dt));
    if (begin < baselineCount || peak < 0 || peak - begin < 0 || !Number.isFinite(event.peakBpm)) return event;
    // Smooth one second of past readings only. This does not move the model's match.
    const first = Math.max(0, begin - Math.ceil(60 * fs)), smooth = [];
    for (let i = first; i <= peak; i++) {
      let sum = 0, count = 0;
      for (let j = Math.max(first, i - Math.max(1, Math.ceil(fs)) + 1); j <= i; j++) { if (!Number.isFinite(values[j])) { count = 0;break; }sum += values[j];count++; }
      smooth.push(count ? sum / count : NaN);
    }
    // Nearest stable baseline, rather than an arbitrary fixed amount of padding.
    for (let end = begin - first; end >= baselineCount - 1; end--) {
      const context = smooth.slice(end - baselineCount + 1, end + 1);if (context.some(x => !Number.isFinite(x))) break;
      const sorted = [...context].sort((a, b) => a - b), baseline = median(sorted), rise = event.peakBpm - baseline;
      const spread = sorted[Math.floor(.9 * (sorted.length - 1))] - sorted[Math.floor(.1 * (sorted.length - 1))];
      if (rise < 8 || spread > Math.max(4, .12 * rise)) continue;
      const mad = median(context.map(x => Math.abs(x - baseline)).sort((a, b) => a - b));
      const threshold = baseline + Math.max(2, 3 * 1.4826 * mad, .04 * rise);
      let crossing = -1;
      for (let i = end + 1; i + riseCount <= smooth.length; i++) {
        const samples = smooth.slice(i, i + riseCount);
        if (samples.some(x => !Number.isFinite(x))) break;
        if (samples.every(x => x > threshold)) { crossing = i;break; }
      }
      if (crossing < 0) continue;
      // Do not jump across a separate return to baseline or a missing section.
      const path = smooth.slice(crossing, peak - first + 1);
      if (path.some(x => !Number.isFinite(x))) return event;
      let quiet = 0, separated = false;
      for (const x of path) { quiet = x <= threshold ? quiet + 1 : 0;if (quiet >= riseCount) separated = true; }
      if (separated) return event;
      const riseStartTimeMs = Math.max(0, block.startTimeMs + (first + crossing - 1) * dt);
      if (riseStartTimeMs >= event.startTimeMs) continue;
      return { ...event, riseStartTimeMs, onsetBaselineBpm: baseline, onsetBaselineSamples: baselineCount, onsetRiseSamples: riseCount };
    }
    return event;
  });
}
