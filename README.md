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

## What the workflow runs, and why

**Default:** NCC shape matching on the CPU, with `mode: 'tag'`. Cleanup runs only when you configure it and request `mode: 'filter'`.

| Step | What runs | Why |
| --- | --- | --- |
| Label | You mark each example's name, times and type: event, artifact or background. | Tell the model which patterns to find, clean or ignore. |
| Train: `fit()` | Align selected channels, low-pass filter and apply configured preprocessing. Save representative shapes, feature averages and example lengths. | Compare signals on the same time grid and learn from your examples. Raw readings stay separate. |
| Find: `process()` / `push()` | Slide windows of several lengths across new data. Stretch/compress saved shapes to each length and score them with **normalized cross-correlation (NCC)**. | Find a repeated shape even when its length, offset or overall size changes. CPU correlation can use FFT for long scans. |
| Select | Apply the score threshold, compare competing labels and remove duplicate same-label hits. Do not return background matches. | Turn many overlapping candidate windows into a smaller list of matches. |
| Clean, if requested | Apply the selected method below to artifact matches. Reference/FIR weights are learned during `fit()`. | Handle noise separately from event detection. Event templates are never pasted into the output. |
| Continue live | Repeat on the bounded received history. Keep learned shapes and weights fixed. | Limit memory and avoid training on the detector's own guesses. Call `fit()` again to use reviewed changes. |

**Alternative detector:** `scan: { method: 'features' }` replaces NCC scoring with **nearest-centroid classification**. It measures amplitude, rate of change and frequency content, then compares those measurements with each label's learned average. Try it when those measurements matter more than an exact waveform shape. It is a simple classifier; its score is not a probability.

NCC normalizes offset and size. If the actual height of a spike matters, check the raw values too. The BPM demo adds those checks itself; they are not rules imposed on every signal.

### Choose cleanup

| `cleanup.method` | What it does | Use it when |
| --- | --- | --- |
| `mask` | Put `NaN` in matched artifact sections. | You want to exclude bad data without guessing the missing signal. |
| `interpolate` | Draw a straight line between clean edges of a short gap. | A short estimate is acceptable. It cannot recover a hidden peak. |
| `reference` | Subtract a scaled, time-shifted reference, using a saved positive multiplier. | One reference has a stable, roughly additive relationship with the noise. Calibration needs at least three consistent isolated artifact examples. |
| `fir` | Subtract a signed weighted sum of current/past reference samples. **NLMS** learns the weights during calibration; separate examples check them. | Several axes or delays matter. Calibration needs at least six artifact and two background examples, and must pass its checks. |

Failed calibration or missing context leaves gaps or waiting sections. Detection preprocessing does not automatically preprocess native cleanup inputs. [Exact steps and settings](METHODOLOGY.md#step-by-step).

### Extra tools and optional backends

These exports are available separately. The table says where the workflow uses them; importing a tool does not switch it on.

| Tool | Runs in the normal workflow? | What it is for |
| --- | --- | --- |
| **DTW:** `dtwDistance()` | **No. Neither detector mode nor cleanup calls it.** | Compare two selected sequences when their rise, peak or fall take different amounts of time. DTW can stretch those parts separately. It returns a distance, not labels or filtered data. |
| Motion checks: `correlateArtifactReference()`, `refineArtifactBoundaries()` | The BPM app calls them; the generic pipeline does not add those rules. | Check whether a candidate lines up with reference movement and adjust its bounds to the motion episode. |
| Online adaptation: `createAdaptiveArtifactFilter()` | Used internally to train FIR weights; live updates are **off** in the prepared pipeline. | Build a separate filter that updates as samples arrive, with adaptation enabled explicitly. Use only when you can control which samples train it. |
| Fixed filters: `createFilter()`, `filterPresets`, `SignalProcessor` | Configured `recipe.filters` run during detector preprocessing. Presets and `SignalProcessor` are not automatically applied. | Apply low/high/band-pass, notch, FIR, smoothing or RMS filters. `SignalProcessor` keeps filter state across native blocks. Presets are starting settings to inspect, not sensor-specific rules. |
| Array DSP: `resampleUniform()`, `detrend()`, `standardize()`, `derivative()`, `findPeaks()` | The workflow reuses some internally; each can also be called directly. | Change a sampling grid, remove a baseline, scale values, measure slope or find peaks in your own code. |
| Frequency tools: `fft()`, `welchSpectrum()`, `spectralBandPower()` | Correlation may use FFT; feature extraction uses Welch spectra. | Inspect frequencies or calculate band power outside the classifier. |
| Lower-level detector: `trainEventModel()`, `scanEventModel()`, `eventFeatures()` | The pipeline uses these internally. | Call training/scanning directly, inspect feature vectors or supply an advanced matcher backend without the pipeline wrapper. |
| Buffers/decoding: `SampleRing`, `FixedFrameDecoder`, `readInt24()`, `sampleTime()` | Not required by the label pipeline. | Buffer samples, split binary packets, decode 24-bit readings or calculate sample timestamps in an acquisition adapter. |
| Evaluation/simulation: `evaluateEvents()`, `simulateEvents()` | Accuracy metrics run only when you provide test labels/clean reference data. Simulations are demo/test inputs. | Count false positives and misses, or generate known test signals. Match scores alone do not measure accuracy. |
| WebGPU/WGSL: `createWebGpuEventMatcher()` | Only when explicitly selected through the advanced matcher/analyzer. | Run the same NCC comparison on the GPU. Try it for larger workloads and measure whether GPU overhead pays off. It is not a different classifier. |
| ONNX: `exportEventOnnx()`, `createOnnxEventClassifier()` | Only when explicitly exported/loaded with an ONNX runtime. | Run the feature-centroid score calculation in an ONNX host. The graph does not include NCC, window selection or artifact cleanup. |
| Browser/Node workers | Only when you create a worker handle. | Move the same pipeline off the UI or server thread. This changes where computation runs, not the matching method. |

**Why isn't DTW the detector?** The implemented scanner uses NCC with whole-shape duration scaling, which can score many windows through correlation. The DTW export compares one pair of sequences at a time. Stream detection with DTW would need its own candidate scoring, work limits and evaluation; that integration is not implemented. There is no `scan.method: 'dtw'` switch.

Call the extras directly when needed:

```js
import { dtwDistance } from 'dynamic-signal-filter';
import { detrend, welchSpectrum } from 'dynamic-signal-filter/processing';
import { createWebGpuEventMatcher } from 'dynamic-signal-filter/webgpu';
import { exportEventOnnx } from 'dynamic-signal-filter/onnx';

const a = Float64Array.of(0, 1, 3, 1, 0);
const b = Float64Array.of(0, 1, 2, 3, 2, 1, 0);
const comparison = dtwDistance([a], [b], { radiusSamples: 3 });
console.log(comparison.distance); // comparison only; does not alter the detector
```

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

## More examples

- [Recipes: tagging, cleanup, streaming, workers and evaluation](SIGNAL-RECIPES.md)
- [Array input, live chunks and metadata](docs/SIMPLE-INPUT.md)
- [Input/output types and API](SIGNAL-PIPELINE.md)
- [Methods, formulas and limits](METHODOLOGY.md)
- [Recorded data, optional runtimes and development](docs/SETUP.md)
- [Device and backend connections](INTEGRATIONS.md)

No runtime package dependencies. Device backends and ONNX are optional. This package runs without the task manager or `health-codec`. It is private and has not been published to npm.
