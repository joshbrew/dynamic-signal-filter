# Arrays to recordings

`createSignalRecording` wraps arrays in the standard `AnalysisRecording` format. The same `fit`, `process`, `push` and `read` methods work with its output. It does not change the readings or train anything.

## One signal

```js
import { createSignalRecording } from 'dynamic-signal-filter';

const training = createSignalRecording({
  id: 'training', values: [1, 2, 3, 2, 1], sampleRateHz: 100, unit: 'mV',
});
```

Plain number arrays become `Float64Array`. `Float32Array` and `Float64Array` are reused without copying. Missing readings can be `NaN`. Samples must be evenly spaced. These five values show the input shape; a training label needs at least eight samples at the analysis rate, plus surrounding data.

The default channel name is `signal`. Set `channel: 'ppg'` if you want another name. Use that name in `recipe.channelKeys` and `cleanup.signalChannel` too.

## Several signals, different rates

```js
const training = createSignalRecording({
  id: 'training',
  channels: {
    ppg: { values: ppgSamples, sampleRateHz: 100, unit: 'mV' },
    ax: { values: xSamples, sampleRateHz: 50, unit: 'g' },
    ay: { values: ySamples, sampleRateHz: 50, unit: 'g' },
    az: { values: zSamples, sampleRateHz: 50, unit: 'g' },
  },
});
```

Each channel keeps its own rate, unit and length. They must already use the same clock. A channel can supply `startTimeMs` if it starts at a different time. Use the full recording format when devices have different clocks or already supply native stream IDs and bindings.

## Live chunks

```js
async function onSamples(values, firstSampleTimeMs, sequence) {
  const frame = createSignalRecording({
    id: 'live-session', values, sampleRateHz: 100, unit: 'mV',
    startTimeMs: firstSampleTimeMs, sequence,
  });
  return await live.push(frame, { mode: 'filter' });
}
```

`live` is a pipeline loaded with a prepared model. Keep the session ID, clock, channel name, rate and unit stable. Send each reading once, in order. Await each call. A result can be `warming` until enough data arrives; `output` can be null at that point.

Send batches of readings rather than calling once per sample. For example, at 100 Hz, 25 readings per call means four scans per second instead of 100. Pick a batch size that fits the delay your app can tolerate. Batching reduces scans; it does not change the model or skip readings. The pipeline still scans its bounded history on each call.

## Metadata and clocks

`startTimeMs` and `sequence` default to 0. `clockId` defaults to `signal-clock`. Label times use that clock, in milliseconds. Use different recording IDs for training and testing, and one stable ID for a live session.

Without `source`, the helper describes local app input: `targetUserId: 'local'`, `connectionId: id`, `deviceId: 'app-input'`, `transport: 'local'`. Supply `source` with your actual metadata when you need it:

```js
source: {
  targetUserId: 'person-1', connectionId: 'session-1',
  deviceId: 'sensor-1', transport: 'bluetooth',
}
```

No metadata is inferred from the waveform. The helper validates rates, units, storage and sample counts using the existing block checks. Its output works with the portable pipeline and both worker versions. The full recording API is unchanged.
