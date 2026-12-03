# Dynamic signal filter

Label an event or a noisy section. Find matching sections in new recordings or a live stream. Tag them, mark them as missing, or apply a trained cleanup filter.

## Start with one signal

From this source directory, with Node 22+:

```sh
npm ci
npm run build:lib
node examples/single-signal.mjs
```

This complete example labels a two-second noise burst, then finds it at a different time in a second recording:

```js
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
```

Expected result: a match at **15–17 seconds**, with **40 samples marked missing**. Use `type: 'event'` and `{ mode: 'tag' }` to find a pattern without removing it.

Replace `samples(5)` and `samples(15)` with your own arrays and choose label times from your training data. `createSignalRecording` accepts plain arrays, `Float32Array` and `Float64Array`. It produces the existing recording format. Set the rate and unit to match your signal.

## Add a movement reference

```js
const training = createSignalRecording({
  id: 'training',
  channels: {
    ppg: { values: ppgSamples, sampleRateHz: 100, unit: 'mV' },
    motion: { values: motionSamples, sampleRateHz: 50, unit: 'g' },
  },
});

const filter = createSignalPipeline({
  recipe: { channelKeys: ['ppg'], analysisRateHz: 25, lowpassHz: 8 },
  cleanup: {
    signalChannel: 'ppg', method: 'reference', referenceChannels: ['motion'],
  },
});
const calibration = await filter.fit(training, labels);
const result = await filter.process(test, { mode: 'filter' });
```

Here `ppgSamples` and `motionSamples` are your arrays. `labels` marks motion noise in `training`; `test` is a separate recording with the same channel names and units. Supply at least three consistent motion examples. The filter subtracts estimated motion only if calibration passes; otherwise it leaves gaps. Close the filter when finished.

Run the complete simulated motion example with `node examples/quickstart.mjs`. For three-axis PPG, use the [FIR recipe](SIGNAL-RECIPES.md#5-use-signed-accelerometer-axes-for-raw-ppg-cleanup). These settings are examples, not defaults for every sensor.

## Save, load and stream

```js
const prepared = await filter.export(); // JSON.stringify this to save it
const live = createSignalPipeline({ prepared });

async function onSamples(values, startTimeMs, sequence) {
  const frame = createSignalRecording({
    id: 'live', values, sampleRateHz: 20, unit: 'mV',
    startTimeMs, sequence,
  });
  const result = await live.push(frame, { mode: 'filter' });
  console.log(result.matches, result.output);
}
// Call live.close() when you stop.
```

This streams the single-signal model from the first example. Match the saved channel names, rates and units. Send only new readings, in order, and await each call. Send batches rather than one reading per call: at 100 Hz, batches of 25 readings mean four scans per second instead of 100. The filter keeps a bounded history; it does not retrain while running.

For background work, use `createBrowserSignalPipeline` from `dynamic-signal-filter/browser` or `createNodeSignalPipeline` from `dynamic-signal-filter/node`. Both take `{ prepared }` and have the same methods. `read(chunks, onResult)` handles an async stream of frames.

`result.matches` has names and times. `result.output.values` has filtered readings; its mask is `0` unchanged, `1` missing, `2` estimated. During warm-up, `output` can be null. Original readings stay unchanged.

## Install in another app

Build the source package, then install its directory or its `npm pack` archive:

```sh
npm install /path/to/dynamic-signal-filter
```

The library archive contains the compiled API, workers and API docs. Demos, screenshots, tests and source stay in this repository. The full recording format, multiple clocks, advanced DSP, ONNX and WebGPU entry points remain available. There are no runtime package dependencies.

## Try the labeling app

From the source directory:

```sh
npm run dev
```

Open **http://127.0.0.1:4175/**. Choose **Both + cleanup**:

1. Click **Start live**, then **Pause and label**.
2. Select a pattern. Choose **Event** or **Artifact to filter**. Name it and save.
3. Click **2. Prepare labels**, then **Resume live**.
4. Add more examples when needed. **Save prepared filter** downloads the trained filter.

## Screenshots

These are unedited screenshots of the app. The heart-rate demo uses simulated data at 60× speed. Red is original, green is filtered, and dashed gray is the simulated clean signal. Lavender bands mark events; brown bands mark artifacts. The blue outline selects the detail view.

**Live:** five-minute overview, 30-second detail, movement readings and check status.

![Live labeling and filtering](docs/screenshots/05-live-matching-and-filtering.jpg)

**Pause and select an event.**

![Select and name a spike](docs/screenshots/06-pause-and-label-event.jpg)

**Select motion noise and label it as an artifact.**

![Label a motion artifact](docs/screenshots/07-label-motion-artifact.jpg)

**Prepare again:** the two new labels bring the total to 15.

![Train on the saved labels](docs/screenshots/08-prepare-reviewed-live-labels.jpg)

**Resume:** the updated detector runs on incoming readings.

![Resume the stream](docs/screenshots/09-resume-with-refined-detector.jpg)

**Inspect:** start/end describe the match; First noticed says when the detector found it. Boundaries can change as readings arrive.

![Detection times](docs/screenshots/10-review-live-detection-times.jpg)

**Before:** motion adds noise on top of a rise at 6:50–7:40.

![Original signal with motion noise](docs/screenshots/03-motion-overlap-raw.jpg)

**After:** same data and settings, with the filtered estimate visible.

![Filtered signal](docs/screenshots/04-motion-overlap-filtered.jpg)

**Full recording:** compare original and filtered readings. This test uses A examples and separately generated B data, before adding B labels.

![Full recording comparison](docs/screenshots/01-label-prepare-run.jpg)

**Save:** download the trained filter and load it elsewhere.

![Save and load the filter](docs/screenshots/11-save-prepared-filter-and-api.jpg)

**Recorded PPG:** this filter failed its checks, so the app leaves three gaps and keeps the original trace visible.

![Recorded pulse data with failed filter checks](docs/screenshots/12-recorded-ppg-calibration-checks.jpg)

[Capture settings and steps](docs/screenshots/README.md).

## Algorithms and further examples

Detection uses **normalized cross-correlation (NCC)** across several event lengths, or **nearest-centroid classification** of signal features. Cleanup supports masking, interpolation, scalar reference subtraction and signed FIR subtraction trained with NLMS. DTW is a separate utility; the detector does not use it.

- [Recipes: tagging, cleanup, streaming, workers and evaluation](SIGNAL-RECIPES.md)
- [Array input, live chunks and metadata](docs/SIMPLE-INPUT.md)
- [Input/output types and API](SIGNAL-PIPELINE.md)
- [Methods, formulas and limits](METHODOLOGY.md)
- [Recorded data, optional runtimes and development](docs/SETUP.md)
- [Device and backend connections](INTEGRATIONS.md)

No runtime package dependencies. Device backends and ONNX are optional. This package runs without the task manager or `health-codec`. It is private and has not been published to npm.
