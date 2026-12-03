import { correlateArtifactReference, refineArtifactBoundaries, fitArtifactReferenceModel } from '../dist/analysis/index.js';
import { applyHeartRateRiseGate } from './heart-rate-simulation.js';
import { bestHeartRateLabels } from './heart-rate-live.js';

export function heartRateArtifactSignals(recording) {
  const block = recording.streams[0], motion = recording.streams.find(b => b.streamId === 'acceleration');
  const signal = { recordingId: recording.id, clockId: recording.clockId, channelKey: 'heartRate', startTimeMs: block.startTimeMs, sampleRateHz: block.sampleRateHz, values: block.channels[0].values };
  return { signal, reference: motion && { ...signal, channelKey: 'motion', startTimeMs: motion.startTimeMs, sampleRateHz: motion.sampleRateHz, values: motion.channels[0].values } };
}

/** Only explicit A calibration examples, never automatic B detections or clean truth.
 * A's preset motion examples are deliberately isolated from genuine pulses.
 */
export function fitHeartRateArtifactReference(recording, annotations, labels) {
  const { signal, reference } = heartRateArtifactSignals(recording);
  if (!reference || !labels.length) return null;
  const ordinary = annotations.filter(a => a.recordingId === recording.id && !a.background && !labels.includes(a.label));
  const isolated = annotations.filter(a => a.recordingId === recording.id && labels.includes(a.label) && !ordinary.some(b => a.startTimeMs < b.endTimeMs && a.endTimeMs > b.startTimeMs));
  return fitArtifactReferenceModel(signal, reference, isolated, { labels, contextSamples: 3, maxLagMs: 1000, receivedThroughTimeMs: 720000 });
}

/** BPM demo postprocessing. Uses raw/reference streams only; no labels/truth schedule.
 * Keep a model's matching window separate from the motion-derived cleanup interval.
 */
export function corroborateHeartRateArtifacts(events, recording, { artifactLabels, throughTimeMs = 720000, refineBoundaries = true, minimumRise = 8 }) {
  const block = recording.streams[0], motion = recording.streams.find(b => b.streamId === 'acceleration');
  if (!motion) return events;
  const signal = { recordingId: recording.id, clockId: recording.clockId, channelKey: 'heartRate', startTimeMs: block.startTimeMs, sampleRateHz: block.sampleRateHz, values: block.channels[0].values };
  const reference = { ...signal, channelKey: 'motion', startTimeMs: motion.startTimeMs, sampleRateHz: motion.sampleRateHz, values: motion.channels[0].values };
  const annotated = events.map(event => {
    if (!artifactLabels.includes(event.label)) return event;
    const motionEvidence = correlateArtifactReference(signal, reference, event, { minimumRms: .1, minimumCorrelation: .4, minimumSamples: 8, maxLagMs: 1000, receivedThroughTimeMs: throughTimeMs });
    if (!refineBoundaries || !motionEvidence.confirmed) return { ...event, motionEvidence };
    const boundary = refineArtifactBoundaries(reference, event, motionEvidence, { quietThreshold: .04, minimumQuietMs: 1000, minimumQuietSamples: 3, maxSearchMs: 10000, receivedThroughTimeMs: throughTimeMs });
    const metadata = { motionEvidence, motionBoundaryStatus: boundary.status, matchingWindow: { startTimeMs: event.startTimeMs, endTimeMs: event.endTimeMs } };
    if (boundary.status === 'unresolved') return { ...event, ...metadata };
    const proposed = { ...event, ...boundary.interval, ...metadata };
    return { ...(applyHeartRateRiseGate([proposed], recording, 0, throughTimeMs)[0] ?? proposed), ...metadata };
  });
  const ordinary = annotated.filter(e => !artifactLabels.includes(e.label));
  const bounded = bestHeartRateLabels(annotated.filter(e => artifactLabels.includes(e.label) && e.motionEvidence?.confirmed && e.motionBoundaryStatus !== 'unresolved'));
  const other = annotated.filter(e => artifactLabels.includes(e.label) && !bounded.includes(e)).filter(e => !bounded.some(b => Math.max(0, Math.min(e.endTimeMs, b.endTimeMs) - Math.max(e.startTimeMs, b.startTimeMs)) > .5 * Math.min(e.endTimeMs - e.startTimeMs, b.endTimeMs - b.startTimeMs)));
  // A pulse-shaped motion burst can also fit the genuine-event class. Require the
  // genuine rise to have support outside bounded motion, without changing raw data.
  const insideMotion = t => bounded.some(e => e.motionBoundaryStatus === 'bounded' && t >= e.startTimeMs && t < e.endTimeMs);
  const physiological = ordinary.filter(event => {
    const begin = Math.max(0, Math.floor((event.startTimeMs - block.startTimeMs) * block.sampleRateHz / 1000)), end = Math.min(block.channels[0].values.length, Math.ceil((event.endTimeMs - block.startTimeMs) * block.sampleRateHz / 1000));
    const before = [];let peak = -Infinity;
    for (let i = Math.max(0, begin - Math.ceil(20 * block.sampleRateHz)); i < end; i++) {
      const t = block.startTimeMs + i * 1000 / block.sampleRateHz, value = block.channels[0].values[i];
      if (t > throughTimeMs || insideMotion(t) || !Number.isFinite(value)) continue;
      if (i < begin) before.push(value);else peak = Math.max(peak, value);
    }
    if (before.length < 3) return true; // Insufficient baseline: preserve the proposal for review.
    before.sort((a, b) => a - b);return peak - before[Math.floor(before.length / 2)] >= minimumRise;
  });
  return [...physiological, ...bounded, ...bestHeartRateLabels(other)].sort((a, b) => a.startTimeMs - b.startTimeMs);
}
