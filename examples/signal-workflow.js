/** UI adapters only. Fitting, buffering and cleanup belong to the public pipeline. */
export const signalLabels = (annotations, artifactLabels = []) => annotations.map(a => ({
  recordingId: a.recordingId, startTimeMs: a.startTimeMs, endTimeMs: a.endTimeMs,
  label: a.label, type: a.background ? 'background' : artifactLabels.includes(a.label) ? 'artifact' : 'event',
}));
export const withMotionAxes = recording => ({ ...recording, channels: { ...recording.channels,
  ...Object.fromEntries((recording.streams.find(b => b.streamId === 'motion-axes')?.channels || []).map(c => [c.key, { streamId: 'motion-axes', key: c.key }])) } });
export const pipelineSummary = prepared => {
  const m = prepared.detector;
  return { id: m.id, annotations: m.annotationCount, trainingRecordingIds: m.trainingRecordingIds,
    labels: m.classes.map(c => ({ label: c.label, background: c.background, examples: c.exampleCount,
      durationMs: c.durationMs, durationsMs: c.durationCandidatesMs, prototypes: c.prototypes.length })), featureCount: m.featureScale.length };
};
export function suppliedMatches(annotations, recording, prepared) {
  return annotations.filter(a => !a.background && a.clockId === recording.clockId && prepared.labelTypes[a.label] && prepared.labelTypes[a.label] !== 'background').map(a => ({
    ...a, type: prepared.labelTypes[a.label], modelId: prepared.detector.id + ':reviewed', score: 1,
  }));
}

export const withMotionReference = recording => ({ ...recording, channels: { ...recording.channels,
  motion: { streamId: 'acceleration', key: 'dynamic-magnitude' } } });
