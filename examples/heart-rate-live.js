/** A requestAnimationFrame timestamp can precede performance.now() sampled on start.
 * Ignore that stale frame, keep the clock monotonic, and cap catch-up/backpressure.
 */
export function heartRatePlaybackStep(timeSeconds, previousFrameMs, frameMs, speed, limitSeconds = Infinity) {
  const lastFrameMs = Math.max(previousFrameMs, frameMs);
  const elapsed = Math.min(1000, lastFrameMs - previousFrameMs) / 1000;
  return { timeSeconds: Math.min(limitSeconds, timeSeconds + elapsed * speed), lastFrameMs };
}

/** The detector receives only readings at or before the simulated arrival time.
 * Its bounded history includes past filter/baseline context, never future padding.
 */
export function heartRateLiveWindow(recording, throughTimeMs, historyMs) {
  if (!Number.isFinite(throughTimeMs) || throughTimeMs < 0 || throughTimeMs > Number.MAX_SAFE_INTEGER || !Number.isFinite(historyMs) || historyMs < 1000) throw Error('Invalid live window');
  const streams = recording.streams.map(block => {
    const first = Math.ceil(Math.max(block.startTimeMs, throughTimeMs - historyMs) * block.sampleRateHz / 1000), last = Math.floor(throughTimeMs * block.sampleRateHz / 1000 + 1e-8);
    const count = last - first + 1;if (count < 1 || count > 1048576) throw Error('Live window sample budget exceeded');
    const period = Math.round(720 * block.sampleRateHz), offset = Math.round(-block.startTimeMs * block.sampleRateHz / 1000);
    return { ...block, startTimeMs: first * 1000 / block.sampleRateHz,
      channels: block.channels.map(channel => ({ ...channel, values: Float64Array.from({ length: count }, (_, i) => {
        const index = first + i;return channel.values[index < 0 ? index + offset : offset + index % period];
      }) })) };
  });
  return { ...recording, streams };
}

export const isLiveCapture = id => typeof id === 'string' && id.startsWith('pulse:capture:');
/** Labeled clips can be reconstructed from the looping example, without retaining the live stream. */
export function heartRateCaptureRecordings(recording, annotations) {
  return annotations.filter(a => isLiveCapture(a.recordingId)).map(a => ({ ...heartRateLiveWindow(recording, a.endTimeMs, a.endTimeMs - a.startTimeMs + 60000), id: a.recordingId }));
}

/** Suppress duplicate windows. Motion and physiology may coexist when requested. */
export function bestHeartRateLabels(events, { allowConcurrentLabels = false } = {}) {
  const kept = [];
  for (const event of [...events].sort((a, b) => b.score - a.score)) {
    if (!kept.some(other => other.recordingId === event.recordingId && (!allowConcurrentLabels || other.label === event.label) && Math.max(0, Math.min(event.endTimeMs, other.endTimeMs) - Math.max(event.startTimeMs, other.startTimeMs)) > .5 * Math.min(event.endTimeMs - event.startTimeMs, other.endTimeMs - other.startTimeMs))) kept.push(event);
  }
  return kept.sort((a, b) => a.startTimeMs - b.startTimeMs);
}

/** Recheck recent proposals as more readings arrive; retain older ranges after they
 * leave the rescannable window. Automatic results remain separate from human labels.
 */
export function reconcileHeartRateLiveEvents(previous, current, options) {
  const { throughTimeMs, windowStartMs, maximumDurationMs, filterContextMs = 12000 } = options;
  const revisionStart = windowStartMs + filterContextMs + 1000;
  const next = previous.filter(event => event.startTimeMs < revisionStart).map(event => ({ ...event, liveStatus: 'complete' }));
  const used = new Set();let nextId = previous.reduce((n, event) => Math.max(n, event.liveSequence || 0), 0) + 1;
  for (const event of current) {
    if (event.endTimeMs > throughTimeMs || event.startTimeMs < 0) throw Error('Live detection extends beyond arrived data');
    let match = -1, best = .5;
    for (let i = 0; i < previous.length; i++) {
      const old = previous[i];if (used.has(i) || old.label !== event.label || old.recordingId !== event.recordingId || old.clockId !== event.clockId) continue;
      const overlap = Math.max(0, Math.min(old.endTimeMs, event.endTimeMs) - Math.max(old.startTimeMs, event.startTimeMs));
      const fraction = overlap / Math.min(old.endTimeMs - old.startTimeMs, event.endTimeMs - event.startTimeMs);
      if (fraction > best) { match = i;best = fraction; }
    }
    const old = match >= 0 ? previous[match] : undefined;if (old) used.add(match);
    const sequence = old?.liveSequence ?? nextId++;
    // A previously frozen range can overlap the first rechecked range at the window boundary.
    const duplicate = old ? next.findIndex(item => item.liveId === old.liveId) : -1;if (duplicate >= 0) next.splice(duplicate, 1);
    next.push({ ...event, liveId: old?.liveId ?? event.modelId + ':live:' + throughTimeMs + ':' + sequence, liveSequence: sequence,
      firstSeenAtMs: old?.firstSeenAtMs ?? throughTimeMs,
      updatedAtMs: throughTimeMs,
      liveStatus: throughTimeMs >= event.startTimeMs + maximumDurationMs + filterContextMs ? 'complete' : 'updating' });
  }
  return next.sort((a, b) => a.startTimeMs - b.startTimeMs);
}
