import test from 'node:test';
import assert from 'node:assert/strict';
import { createSignalRecording, createSignalPipeline } from 'dynamic-signal-filter';
import { createNodeSignalPipeline } from 'dynamic-signal-filter/node';
import { referenceFixture, chunk } from './fixtures/signal-pipeline.mjs';

test('short single-channel input becomes a standard recording without copying typed samples', () => {
  const values = new Float32Array([1, 2, NaN, 4]);
  const recording = createSignalRecording({ id: 'recording', values, sampleRateHz: 100, unit: 'mV' });
  assert.deepEqual(recording.channels, { signal: { streamId: 'signal', key: 'signal' } });
  assert.equal(recording.streams[0].channels[0].values, values);
  assert.equal(recording.streams[0].source.transport, 'local');
  const fromArray = createSignalRecording({ id: 'array', values: [1, 2, 3], sampleRateHz: 100, unit: 'mV' });
  assert.deepEqual(fromArray.streams[0].channels[0].values, Float64Array.of(1, 2, 3));
});

function simplified(recording) {
  return createSignalRecording({
    id: recording.id, clockId: recording.clockId,
    source: recording.streams[0].source,
    channels: Object.fromEntries(Object.entries(recording.channels).map(([role, binding]) => {
      const block = recording.streams.find(b => b.streamId === binding.streamId);
      const channel = block.channels.find(c => c.key === binding.key);
      return [role, { values: channel.values, unit: channel.unit, sampleRateHz: block.sampleRateHz, startTimeMs: block.startTimeMs }];
    })),
  });
}

test('short multirate input preserves native rates and reproduces full-format fitting, filtering and worker output', async () => {
  const fixture = referenceFixture();
  fixture.options.recipe.id = 'input-parity';
  const training = simplified(fixture.recordings[0]), target = simplified(fixture.recordings[1]);
  assert.equal(new Set(training.streams.map(b => b.sampleRateHz)).size, 2);
  const full = createSignalPipeline(fixture.options), short = createSignalPipeline(fixture.options);
  let worker;
  try {
    await full.fit(fixture.recordings[0], fixture.labels);
    await short.fit(training, fixture.labels);
    const expected = await full.process(fixture.recordings[1], { mode: 'filter' });
    const actual = await short.process(target, { mode: 'filter' });
    assert.deepEqual(actual.matches, expected.matches);
    assert.deepEqual(actual.output, expected.output);
    worker = await createNodeSignalPipeline({ prepared: await short.export() });
    const remote = await worker.process(target, { mode: 'filter' });
    assert.deepEqual(remote.matches, actual.matches);
    assert.deepEqual(remote.output, actual.output);
    for (let from = 0; from < 30000; from += 5000) {
      const frame = chunk(target, from, from + 5000);
      assert.deepEqual((await worker.push(frame)).matches, (await short.push(frame)).matches);
    }
  } finally { full.close(); short.close(); worker?.close(); }
});

test('explicit chunk timestamps, sequence and acquisition metadata survive the helper', () => {
  const source = { targetUserId: 'person', connectionId: 'run', deviceId: 'sensor', transport: 'serial' };
  const recording = createSignalRecording({ id: 'live', channel: 'ppg', values: [1, 2], sampleRateHz: 50, unit: 'mV', startTimeMs: 1234, sequence: 7, clockId: 'boot', source });
  const block = recording.streams[0];
  assert.equal(block.startTimeMs, 1234);
  assert.equal(block.sequence, 7);
  assert.equal(block.clockId, 'boot');
  assert.deepEqual(block.source, source);
  assert.notEqual(block.source, source);
});

test('short input keeps the existing rate, units, storage and sample-budget checks', () => {
  const valid = { id: 'data', values: [1, 2], sampleRateHz: 10, unit: 'mV' };
  for (const change of [{ id: '' }, { sampleRateHz: 0 }, { values: [] }, { unit: '' }, { sequence: -1 }, { startTimeMs: Infinity }, { values: new Int16Array(2) }]) {
    assert.throws(() => createSignalRecording({ ...valid, ...change }));
  }
  assert.throws(() => createSignalRecording({ id: 'empty', channels: {} }));
  assert.throws(() => createSignalRecording({ ...valid, channels: {} }), /not both/);
  assert.throws(() => createSignalRecording({ ...valid, values: new Float32Array(1_048_577) }), /budget|sample count/);
});
