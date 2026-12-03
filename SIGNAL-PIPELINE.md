> Purpose: label signal events/artifacts, then detect or filter matching intervals. [Actual algorithms and limitations](METHODOLOGY.md).

# Label, prepare, tag or filter

For use-case examples in increasing complexity, start with [Signal implementations: minimal to complex](SIGNAL-RECIPES.md).

`createSignalPipeline` is the portable coordinator for the existing classifier and artifact filters. The browser and Node factories expose the **same typed methods** in a dedicated worker. No native, GPU, ONNX or device backend is installed by this API.

```js
import { createSignalPipeline } from 'dynamic-signal-filter';

const pipeline = createSignalPipeline({
  recipe: { channelKeys: ['ppg'], analysisRateHz: 25, lowpassHz: 8 },
  cleanup: {
    signalChannel: 'ppg', method: 'fir',
    referenceChannels: ['ax', 'ay', 'az'],
  },
});
await pipeline.fit(trainingRecording, labels);
const prepared = await pipeline.export(); // JSON.stringify(prepared) to save

const live = createSignalPipeline({ prepared }); // no fit() needed
await live.read(deviceFrames, result => {
  console.log(result.matches, result.output, result.metrics);
}, { mode: 'filter' }); // 'tag' leaves readings untouched; this is the default
```

`trainingRecording` and each item in `deviceFrames` use the existing `AnalysisRecording` / `SignalBlock` format. Labels use one small shape:

```js
const labels = [
  { startTimeMs: 5000, endTimeMs: 6000, label: 'Pulse', type: 'event' },
  { startTimeMs: 10000, endTimeMs: 14000, label: 'Motion', type: 'artifact' },
  // More explicitly reviewed examples as needed.
  { startTimeMs: 15000, endTimeMs: 19000, label: 'Quiet', type: 'background' },
];
```

Times are in the recording's **analysis clock**, in milliseconds. A label needs at least eight samples at the chosen analysis rate, plus real surrounding context for preprocessing. A name has one meaning: event, artifact or background. Multiple labels may overlap because a real event and distortion can coexist. Background is optional for classification; signed FIR calibration requires at least six independent artifact episodes and two background episodes. A three-label example demonstrates the input format, not sufficient FIR calibration. `fit()` returns the actual accepted/unavailable calibration status. It never silently invents weights from too few examples.

Event labels exclude overlapping artifact calibration targets, helping avoid learning physiology as noise. Only artifact proposals enter cleanup. No event template is pasted into output. Reference calibration/application retains the existing validation, context and removal guards; unhandled regions remain explicitly masked.

## Read data and attach labels

Bind physical channels to logical roles once. Channel groups can have different sample rates. Each block contains uniformly sampled, nonshared Float32/Float64 arrays; missing samples are NaN. An adapter that already emits blocks needs only this envelope:

```js
const frame = {
  id: 'live-session-1', clockId: 'device-boot-1',
  channels: {
    ppg: { streamId: 'optical', key: 'infrared' },
    ax:  { streamId: 'accel', key: 'x' },
    ay:  { streamId: 'accel', key: 'y' },
    az:  { streamId: 'accel', key: 'z' },
  },
  streams: receivedBlocks,
};
const result = await live.push(frame, { mode: 'tag' });
```

Keep the complete role bindings on each frame even when only one native group arrived. If clocks differ, provide explicit `clockMappings` (`analysisMs = sourceMs * scale + offsetMs`); sampling rates alone do not synchronize clocks. Units must match training and saved cleanup units. Native rates may differ across roles, but a given native channel's rate/unit/acquisition stays stable during a stream; use `await live.resetStream()` for a new acquisition. Irregular sparse observations need regularization before this uniformly sampled API.

For a finite recording/window use `await live.process(recording, { mode: 'tag' })`. It has no rolling state. `push()` appends **new, ordered, nonoverlapping** chunks into bounded native circular buffers. It retains the fitted history length, leaves gaps missing and does not retain training arrays or the full live recording. Caller buffers are never transferred or mutated. `read()` accepts an iterable or async iterable and awaits each callback, providing backpressure. Use meaningful chunks rather than one API call per sample. One operation is allowed in flight; explicitly await it. An optional `AbortSignal` stops before processing the next yielded chunk; it does not interrupt a scan already running or a source awaiting data.

Results are replacement snapshots for the current `window`, not an append-only event log. Boundary estimates can change as more samples arrive. `status: 'warming'` means there is no complete usable classification window yet. The scanner has centered preprocessing **within received data**, so boundary results are provisional and this is not zero-latency sample classification. Model durations determine latency. `receivedThroughTimeMs` crops before processing, useful for replay; never supply the same overlapping packet repeatedly to `push()`. Use `process()` for repeatedly inspecting a window.

## Save and reproduce

The versioned `PreparedSignalPipeline` is JSON-safe:

| Saved field | Meaning |
| --- | --- |
| `detector` | Waveform prototypes, feature means/scales, duration candidates, units and training recording IDs. |
| `labelTypes`, `labels` | Event/artifact/background meanings and original intervals, without source arrays. |
| `fitOptions`, `scan`, `historyMs` | Physical preprocessing, scanner settings and bounded stream retention. |
| `cleanup.options`, `cleanup.units` | Selected signal/reference roles, application limits and required units. |
| `cleanup.referenceModel` | Accepted fixed scalar gain, lag-search limits and calibration episode count. |
| `cleanup.firModel` | Accepted signed coefficients, taps, physical sample rate, reference scales/order and episode counts. |
| `cleanup.calibration` | Accepted/unavailable status, excluded mixed examples and FIR validation diagnostics. |

```js
// Node: persist anywhere your application stores model configurations.
await writeFile('prepared.json', JSON.stringify(await pipeline.export()));
const prepared = JSON.parse(await readFile('prepared.json', 'utf8'));
const restored = createSignalPipeline({ prepared });
```

Prepared weights do not require the old training data to tag/filter new streams. Rebuilding weights from only a label list **does** require the corresponding raw recording; timestamps and label names alone do not contain the signal. The saved labels can be supplied to `fit()` with those source recordings. Multiple fit recordings require `recordingId` on each label and an explicit `cleanup.calibrationRecordingId`; cleanup coefficients are never averaged across devices implicitly.

Import validates dimensions, finite weights, recipe, calibration status and units. Loading does not enable a rejected filter. Runtime rolling samples are deliberately not saved: a new stream warms up with its own real context. Normal pushes/processes never retrain or adapt weights. Unit/role compatibility does not prove that sensor placement, coupling or participant physiology is comparable; that remains part of model validation. A prepared scalar reference still assumes additive stable coupling and uses the existing lag-selection policy. Generic scanning does not secretly apply the BPM demo's device-specific rise gates or interval refinement; application validity must be evaluated on independent examples.

## Choose output and read errors honestly

| Field | Meaning |
| --- | --- |
| `matches` | Typed event/artifact proposals with times, model ID and similarity score. Scores are not probabilities. |
| `raw` | Fresh native-grid selected signal (cleanup signal, or first detector channel), with units/clock metadata. |
| `output` | Null for tag mode; fresh values, mask and replacement reasons for filter mode. Mask0 original,1 unavailable,2 estimated. |
| `cleanup` | Current calibration status; missing reference data cannot silently become a recovered waveform. |
| `metrics.usedForTraining` | Whether the recording ID was fitted. False alone does not prove independent participants or datasets. |
| `metrics.detection` | Precision/recall and TP/FP/FN only when separately reviewed truth is explicitly supplied. Otherwise unavailable. |
| `metrics.waveform` | Raw/output RMSE on exactly the same finite coincident samples, paired/excluded counts, only with known clean reference. Otherwise unavailable. |
| Other metrics | Analysis time, retained sample count, scanned and invalid windows. These are performance/coverage, not accuracy. |

```js
const result = await live.process(testRecording, {
  mode: 'filter',
  evaluation: {
    labels: independentlyReviewedTestLabels, // optional
    clean: knownCleanSignal,                // optional; PipelineSignal with units/clock
  },
});
```

Evaluation data never enters fitting, cleanup calibration or artifact selection. Only truth intervals wholly inside the received analysis range are scored; excluded intervals are counted. Clean references must share recording identity, role, clock and units. Different grids compare only coincident timestamps; no clean target is interpolated to make a score. Both waveform errors exclude the same missing/masked/noncoincident samples. `outputRmse` is null in tag mode, or if no pairs are usable. Lower error over retained samples can coexist with many masked samples, so always read the excluded count and replacement reasons. A smoother trace, energy reduction or a larger match count does not establish accuracy.

`mask` marks artifacts unavailable; `interpolate` explicitly estimates short gaps, default2seconds, and cannot reconstruct lost measurements. `reference` and `fir` require accepted calibration and references; their default interval limit follows learned artifact duration unless explicitly set. Missing context/references, long merged intervals or excessive removal stay masked/pending. Configuration/input failures reject with an error; they are separate from available accuracy metrics.

## Browser and Node workers

Only the factory import changes; methods and result types remain the same:

```js
import { createBrowserSignalPipeline } from 'dynamic-signal-filter/browser';
const pipeline = await createBrowserSignalPipeline({ prepared });
await pipeline.read(deviceFrames, handleResult, { mode: 'filter' });
pipeline.close();
```

```js
import { createNodeSignalPipeline } from 'dynamic-signal-filter/node';
const pipeline = await createNodeSignalPipeline({ prepared });
const result = await pipeline.push(frame, { mode: 'tag' });
pipeline.close();
```

The portable factory also works with `await`. Worker factories accept a second `{ timeoutMs }` argument; the browser also accepts `workerUrl` if a bundler relocates assets. Deploy the emitted `signal-worker.js` beside `browser.js` or pass that URL explicitly. Worker result buffers transfer without detaching worker caches; inputs stay caller-owned. Timeout/failure/close terminates the worker and rejects pending work. There is no hidden GPU/ONNX runtime download or native host requirement.

After `npm run build`, run the complete Node example:

```sh
node examples/signal-pipeline.mjs
```

It writes `.temp/health-codec-signal-pipeline.json`, loads a fresh worker from it, checks identical outputs, processes90 native-rate chunks with bounded history and confirms unchanged weights. It reports the actual generic classifier errors, including false positives and masked exclusions, rather than adjusting the test to look perfect. The fixture is synthetic BPM/motion with stable additive coupling, not physiological validation. The optional developer page `examples/signal-pipeline-check.html` tests the public browser-worker transport/reload path.

## Interactive examples use this workflow

Run `npm run dev` from this project directory. All four signal-testing pages use the public pipeline to fit explicit typed labels and process new data:

| Page | Data and workflow | Extra UI work |
| --- | --- | --- |
| `dist/examples/empirical-ppg.html` | Recorded PPG + accelerometer: label → Prepare → Start live replay; tag or filter; save/load prepared JSON | Source/view caches in a worker; optional movement axes/ECG; no expert truth or clean PPG |
| `dist/examples/pulse-lab.html` | Synthetic BPM + movement: label event/artifact → Prepare → Start/resume live; save/load prepared JSON | Raw-data rise gate, motion corroboration and boundary refinement; no fitting on incoming readings |
| `dist/examples/anomaly-walkthrough.html` | Guided labeling, preparation, B review, explicit refinement, untouched C comparison | Walkthrough export includes one canonical `prepared` pipeline; no separate native-model copy |
| `examples/events.html` | Multi-rate signal lab: fit/process/export with the browser worker | Optional WGSL/ONNX adapters `loadPrepared()` from the same weights; no second fit |

The offline pulse and PPG builds embed their workers so no runtime download is required. The plain browser recipe in the examples uses `createBrowserSignalPipeline`; the offline bundle uses the same public handle over its embedded worker transport. Rendering, review state and source-file loading stay outside the numerical API. Recorded replay reveals only received samples; it is not a connected device. New labels require explicit preparation. Starting or restarting the pulse stream keeps the prepared weights; preset buttons explicitly prepare their included synthetic labels.

For application-specific review/refinement, `process` accepts optional `scan` sensitivity overrides, `includeScan: true` for the native score trace, `cleanupMethod`, and `matches` for reviewed or domain-refined intervals. Supplied matches must have the fitted label/type and correct recording, clock, channel roles, finite score and positive duration. They skip classification, are reported as `metrics.usedSuppliedMatches`, and never become training labels. The demos use this route to preserve their BPM motion rules and manual artifact approvals while keeping cleanup in the same pipeline. Unprepared reference/FIR overrides mask instead of silently fitting or substituting another method. Run overrides are caller settings; they do not change exported weights or defaults.
