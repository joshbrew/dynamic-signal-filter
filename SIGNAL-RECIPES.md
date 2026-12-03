> Purpose: label signal events/artifacts, then detect or filter matching intervals. [Actual algorithms and limitations](METHODOLOGY.md).

# Signal implementations: minimal to complex

Use the smallest recipe that fits the application. The common workflow is **label → prepare → run → review → prepare again when needed**. Saving and loading a prepared pipeline lets another application run it without the original training recordings.

These recipes use the implemented public `dynamic-signal-filter` API. Input names such as `training`, `test`, `labels` and `chunks` stand for your data; their shapes are shown below. Recipes build on the preceding configuration where indicated. Close handles when finished.

For a complete runnable example with generated data, from this project directory:

```sh
npm run check:pipeline
```

That builds the package, runs focused pipeline checks and executes [the Node save/load/stream example](examples/signal-pipeline.mjs). For interactive labeling, run `npm run dev` and open [recorded PPG](http://127.0.0.1:4175/dist/examples/empirical-ppg.html), [the simulator](http://127.0.0.1:4175/dist/examples/pulse-lab.html) or [the walkthrough](http://127.0.0.1:4175/dist/examples/anomaly-walkthrough.html).

## Choose a starting point

| Need | Recipe | Extra input or runtime |
| --- | --- | --- |
| Recognize a labeled pattern without changing data | [1. Tag](#1-tag-patterns-in-a-recording) | One or more reviewed event examples |
| Remove an unwanted interval from downstream analysis | [2. Mask](#2-mask-artifacts-without-guessing-the-missing-signal) | Artifact labels; no reference sensor required |
| Estimate across a short dropout | [3. Interpolate](#3-fill-short-gaps-when-an-estimate-is-acceptable) | Clean context on both sides |
| Subtract motion with one reference signal | [4. Scalar reference](#4-learn-simple-motion-coupling-from-one-reference) | At least three consistent isolated calibration episodes |
| Model signed, delayed motion from multiple axes | [5. FIR](#5-use-signed-accelerometer-axes-for-raw-ppg-cleanup) | At least six artifact and two background episodes |
| Reuse a prepared detector/filter | [6. Save/load](#6-save-the-prepared-pipeline-and-run-it-elsewhere) | JSON; no source recordings needed for inference |
| Process an ongoing device stream | [7. Stream](#7-run-on-new-streaming-chunks) | Ordered native blocks; bounded history |
| Label, prepare and apply to later arrivals | [8. Live labeling](#8-build-a-label-then-live-application) | Application pause/review controls |
| Combine different rates or clocks | [9. Multiple streams](#9-combine-different-rates-and-device-clocks) | Explicit channel roles and clock mappings |
| Keep acquisition/UI responsive | [10. Workers](#10-move-the-same-workflow-to-a-browser-or-node-worker) | Browser Worker or Node worker_threads |
| Apply domain checks before cleanup | [11. Custom rules](#11-add-domain-rules-without-forking-the-cleanup-code) | Explicit refined match intervals |
| Measure detection and cleanup errors | [12. Evaluation](#12-report-errors-on-independent-data) | Reviewed truth and/or a known clean reference |
| Add HTTP, sockets, LSL or BrainFlow acquisition | [13. Backends](#13-connect-a-device-gateway-or-application-backend) | Only the selected acquisition backend |
| Use optional WGSL or ONNX inference | [14. Advanced backends](#14-use-optional-wgsl-or-onnx-tools-with-the-same-weights) | Optional runtime, installed explicitly |

## Short array input

Use `createSignalRecording({ id, values, sampleRateHz, unit })` for one channel, or supply a `channels` map for several rates. It returns the full recording format below. [Examples, live chunks and metadata](docs/SIMPLE-INPUT.md).

## The input contract

A recording is an envelope around uniformly sampled native blocks. Map physical channel names to logical roles once; subsequent code can ask for `ppg` regardless of the device's channel name.

```js
const training = {
  id: 'session-A',
  clockId: 'device-boot-A',
  channels: {
    ppg: { streamId: 'optical', key: 'infrared' },
  },
  streams: [{
    source: {
      targetUserId: 'participant-1',
      connectionId: 'connection-A',
      deviceId: 'sensor-1',
      transport: 'simulation', // use the actual acquisition transport
    },
    streamId: 'optical', sequence: 0,
    clockId: 'device-boot-A',
    startTimeMs: 0, sampleRateHz: 100,
    channels: [{ key: 'infrared', unit: 'mV', values: ppgSamples }],
  }],
};
// ppgSamples is a Float32Array or Float64Array containing your measurements.

const labels = [
  { startTimeMs: 5000, endTimeMs: 7000, label: 'Pulse change', type: 'event' },
  { startTimeMs: 15000, endTimeMs: 17000, label: 'Motion', type: 'artifact' },
  { startTimeMs: 23000, endTimeMs: 26000, label: 'Quiet', type: 'background' },
];
```

The ranges are illustrative: select actual patterns in your recording and include surrounding samples for preprocessing. Each training interval needs at least eight samples at the analysis rate. Label times use the recording's analysis clock, in milliseconds. A label name has one type. Background examples are optional for classification; they help specify patterns to ignore and are required for FIR validation.

`event` means recognize and retain; `artifact` means recognize and optionally clean; `background` means do not emit this class. Event labels do not generate replacement waveforms. Overlapping event labels exclude those artifact examples from artifact-only cleanup calibration.

The following recipes use this shared starting configuration:

```js
import { createSignalPipeline } from 'dynamic-signal-filter';

const recipe = {
  channelKeys: ['ppg'],
  analysisRateHz: 25,
  lowpassHz: 8,
  detrend: 'constant',
};
const scan = { method: 'features', threshold: 0.72, stepMs: 500 };
```

These rates/passband are an example for optical data, not settings for every signal. Choose a passband supported by all selected detector channels and by the analysis rate. Native data retain their own rates; the detector aligns only the logical roles in `recipe.channelKeys`. Reference roles in cleanup are separate.

The recipe's preprocessing applies to classification. Cleanup operates on the selected native signal/reference values, so prepare appropriately band-limited, AC-coupled inputs for reference/FIR fitting and retain the original raw data separately. Do not assume detector detrending also preprocessed the native cleanup channels.

## 1. Tag patterns in a recording

**Use for:** marking unusual pulses, movement episodes, EEG/EMG patterns or other intervals for review, while leaving readings untouched.

```js
const pipeline = createSignalPipeline({ recipe, scan });
await pipeline.fit(training, labels);

const result = await pipeline.process(test); // default mode: 'tag'
console.log(result.matches);                 // typed intervals and similarity
console.log(result.output);                  // null: nothing was filtered
pipeline.close();
```

Use a separate `test` recording to assess generalization. Processing the training recording is useful for inspection, but does not establish performance on new data. Labels of different lengths supply duration examples; add several complete short and long occurrences when events vary in duration.

## 2. Mask artifacts without guessing the missing signal

**Use for:** excluding contaminated sections from feature calculations, logging, plots or alerts when reconstruction is not justified.

```js
const pipeline = createSignalPipeline({
  recipe, scan,
  cleanup: { signalChannel: 'ppg', method: 'mask' },
});
await pipeline.fit(training, labels);
const result = await pipeline.process(test, { mode: 'filter' });

const { values, mask, replacements } = result.output;
// mask: 0 = original, 1 = unavailable, 2 = estimated
// Unavailable values are NaN. Raw input remains unchanged.
console.log(replacements);
pipeline.close();
```

Only artifact matches are masked. If an event and artifact overlap, marking the artifact can also make samples inside the event unavailable; an event label does not restore them. Keep `result.raw` and the mask alongside any processed values.

## 3. Fill short gaps when an estimate is acceptable

**Use for:** a display or downstream calculation that explicitly tolerates interpolation across short interruptions.

With the prepared mask pipeline from recipe 2, before closing it:

```js
const result = await pipeline.process(test, {
  mode: 'filter',
  cleanupMethod: 'interpolate',
});
```

The default maximum interpolation interval is two seconds. To select another limit, set `cleanup.application: { maxInterpolationMs: 1000, contextSamples: 5 }` when creating the pipeline. The context count is in native signal samples on each side, not milliseconds.

Interpolation joins clean edges; it can flatten a real peak hidden under motion. Long gaps, missing context and ongoing intervals remain masked or pending. A smoother trace is not evidence that the original signal was recovered.

## 4. Learn simple motion coupling from one reference

**Use for:** an approximately additive signal/reference relationship that is stable enough to calibrate. This is the synthetic BPM/movement demonstration's simpler model.

Add a `motion` role and its native block to both recordings, then:

```js
const pipeline = createSignalPipeline({
  recipe, scan,
  cleanup: {
    signalChannel: 'ppg', method: 'reference',
    referenceChannels: ['motion'],
    reference: { contextSamples: 25, maxLagMs: 500 },
    application: { contextSamples: 25, maxInterpolationMs: 5000 },
  },
});
const calibration = await pipeline.fit(training, reviewedLabels);
console.log(calibration.status, calibration.reason);

const result = await pipeline.process(test, { mode: 'filter' });
pipeline.close();
```

Use at least three usable, consistent, isolated artifact examples. Label genuine coincident events separately so they are excluded from artifact-only calibration. A reference that contains physiology can subtract physiology too. Accepted calibration does not establish that placement/coupling stays valid on another session or person.

If fitting is rejected, filter mode leaves artifact gaps instead of silently creating coefficients. The recorded PPG examples currently demonstrate this rejection; the successful synthetic BPM case is not raw PPG validation.

## 5. Use signed accelerometer axes for raw PPG cleanup

**Use for:** a bounded multichannel FIR model when motion coupling is signed and delayed. Prefer actual axes over assuming that acceleration magnitude has a simple positive relationship with optical artifacts.

Bind `ax`, `ay`, `az` to the signed native axes. References must already be appropriately band-limited. Supply at least six independent artifact episodes and two quiet/background episodes.

```js
const pipeline = createSignalPipeline({
  recipe, scan,
  cleanup: {
    signalChannel: 'ppg', method: 'fir',
    referenceChannels: ['ax', 'ay', 'az'],
    fir: { sampleRateHz: 50, taps: 9 },
    application: { contextSamples: 25, maxInterpolationMs: 5000 },
  },
});
const calibration = await pipeline.fit(training, reviewedLabels);
console.log(calibration.status, calibration.reason, calibration.fir);
const result = await pipeline.process(test, { mode: 'filter' });
pipeline.close();
```

Earlier artifact episodes fit coefficients; separate later episodes and background checks determine whether calibration is accepted. The coefficients stay fixed during normal processing. The FIR sample rate describes tap spacing; it does not force every device channel to arrive at that rate. A tap count alone is not a general measure of filter quality.

Inspect validation diagnostics and replacement reasons. Failed validation, excessive removal and missing context/reference samples stay explicit. For an application that deliberately adapts coefficients during acquisition, see the separate low-level `createAdaptiveArtifactFilter` discussion in [ANALYSIS.md](ANALYSIS.md#signed-multiaxis-fir-and-explicit-adaptive-updates); the prepared pipeline does not adapt implicitly.

## 6. Save the prepared pipeline and run it elsewhere

**Use for:** training once, then deploying the actual fitted detector/filter to another app, browser, phone host or backend.

Export from the fitted handle before closing it:

```js
const prepared = await pipeline.export();
const json = JSON.stringify(prepared);

// After loading that JSON elsewhere:
const restored = createSignalPipeline({ prepared: JSON.parse(json) });
const result = await restored.process(newRecording, { mode: 'filter' });
restored.close();
```

For Node file storage:

```js
import { readFile, writeFile } from 'node:fs/promises';
await writeFile('prepared.json', JSON.stringify(await pipeline.export()));
const prepared = JSON.parse(await readFile('prepared.json', 'utf8'));
```

For browser storage, use your app's file or IndexedDB layer. The PPG and simulator pages include prepared-filter downloads and imports. Small experiments can use `localStorage`; its quota is not a suitable assumption for every model.

The canonical `PreparedSignalPipeline` contains prototypes, feature scaling, duration candidates, accepted cleanup coefficients, role/unit requirements and default scanner settings. It does not contain the raw training arrays or current rolling history. A label-only export needs the original recordings to train again; a prepared export does not need them to run.

Save application-specific policy separately: for example accelerometer corroboration thresholds, alert rules and review decisions. Per-run `scan` overrides do not change exported defaults. Loading weights does not prove sensor compatibility beyond the checked roles/units, or turn rejected cleanup into an accepted filter.

## 7. Run on new streaming chunks

**Use for:** ongoing acquisition with bounded memory and no training during the live run.

```js
const live = createSignalPipeline({ prepared });
const stop = new AbortController();

try {
  await live.read(chunks, async result => {
    await storeOrDisplay(result); // awaited: no unbounded callback queue
  }, { mode: 'filter', signal: stop.signal });
} finally {
  live.close();
}
```

`chunks` is an iterable or async iterable of `AnalysisRecording` envelopes containing only new ordered samples. Keep recording/clock identities, acquisition metadata and the complete logical role map stable. A chunk may contain only the native group that just arrived; missing groups can warm up until enough aligned data are available.

If the acquisition layer already controls each arrival, the processing call is simply:

```js
const result = await live.push(frame, { mode: 'filter' });
```

Await that operation before sending the next one. `push()` retains bounded history; `process()` has no rolling state. Never repeatedly push an overlapping rolling window. For that input shape use `process(window)` instead. For each native channel, preserve timestamps/rates and leave dropped samples missing rather than compacting time.

Abort is checked before the next yielded chunk; it does not cancel an in-flight scan or unblock an acquisition source awaiting data. Wire stopping to the source's own cancellation/disconnect workflow too. Use `await live.resetStream()` for a new acquisition while keeping weights, or a new handle for a separate simultaneous stream.

## 8. Build a label-then-live application

**Use for:** the testing tool's main workflow: inspect received data, label, prepare, then see matches or cleanup on later arrivals.

```js
// Paused: the UI supplies only explicitly reviewed labels and their source data.
await pipeline.fit(reviewRecordings, reviewedLabels);
const prepared = await pipeline.export();

// Running: reveal received samples only; keep weights fixed.
const result = await pipeline.process(receivedWindow, {
  mode: filterEnabled ? 'filter' : 'tag',
  receivedThroughTimeMs: receivedThrough,
});
render(result);
```

For several fitting recordings, include `recordingId` on each label. If cleanup is configured, choose `cleanup.calibrationRecordingId` when creating the pipeline. Detector examples can span recordings; a cleanup model is calibrated from the explicitly selected recording, not averaged across devices.

When a user changes labels, mark preparation as needed and pause fitting/processing operations so they do not overlap. Resume with fixed prepared state after explicit preparation. `fit()` clears the internal streaming history; fresh chunks must warm up again. Preserve raw labeled snippets separately if old live samples roll off: timestamps alone cannot support a later refit.

Render `matches` as a replacement snapshot for the returned `window`; do not append every snapshot to a permanent event list. Boundaries may change or a recent proposal may disappear. If you keep an event history, reconcile overlapping snapshots and track first-seen time separately from the estimated event start. `warming` and pending cleanup are normal until enough samples/context arrive.

The UI can redraw cheaply from cached/raw samples between analysis checks. Cache inference by input/model/settings, not by chart zoom. Do not rerun classification just because the user resized a plot.

## 9. Combine different rates and device clocks

**Use for:** PPG at 100 Hz with movement at 50 Hz, or a sensor connected through a separate acquisition clock.

```js
const recording = {
  id: 'session-B', clockId: 'host-session',
  channels: {
    ppg: { streamId: 'optical', key: 'infrared' },
    ax: { streamId: 'acceleration', key: 'x' },
    ay: { streamId: 'acceleration', key: 'y' },
    az: { streamId: 'acceleration', key: 'z' },
  },
  clockMappings: {
    'watch-boot': { scale: measuredScale, offsetMs: measuredOffset },
  },
  streams: [opticalBlock, accelerationBlock],
};
// Example native block rates: opticalBlock.sampleRateHz = 100;
// accelerationBlock.sampleRateHz = 50. Each block retains its actual clockId.
const result = await pipeline.process(recording, { mode: 'filter' });
```

Mappings use `analysisTimeMs = sourceTimeMs * scale + offsetMs`. Measure synchronization; matching sample rates, arrival times or stream names do not establish it. Keep timestamps in milliseconds and clocks explicit; Unix time is not required.

A block contains a uniform grid; channels in one block share its rate and sample count. Split different rates into different streams. Sparse cloud observations such as sleep episodes or occasional heart-rate summaries should retain their timestamped record structure, or be explicitly regularized if a sampled detector is appropriate. Do not pretend sparse logs are raw PPG/EEG samples.

## 10. Move the same workflow to a browser or Node worker

**Use for:** preventing signal analysis from blocking acquisition or the interface.

Browser:

```js
import { createBrowserSignalPipeline } from 'dynamic-signal-filter/browser';
const pipeline = await createBrowserSignalPipeline({ prepared });
try {
  await pipeline.read(chunks, render, { mode: 'filter' });
} finally {
  pipeline.close();
}
```

Node:

```js
import { createNodeSignalPipeline } from 'dynamic-signal-filter/node';
const pipeline = await createNodeSignalPipeline({ prepared });
try {
  const result = await pipeline.process(recording, { mode: 'filter' });
} finally {
  pipeline.close();
}
```

The same handle exposes `fit`, `process`, `push`, `read`, `export`, `resetStream`, `close`. Worker factories are async. Each accepts a second `{ timeoutMs }` argument; the browser also accepts `workerUrl` when your bundler moves emitted worker assets. Serve module workers over a suitable local/hosted origin; the standalone offline test pages instead embed their worker code.

Transferable outputs do not detach your input buffers or the worker's cached history. There is one operation in flight per handle. Batch native readings into useful chunks rather than creating a worker message for every sample. Share a worker where appropriate for sequential stateless requests; give independent simultaneous streams separate stateful handles.

## 11. Add domain rules without forking the cleanup code

**Use for:** requiring accelerometer evidence, applying signal-specific amplitude limits, or refining a candidate's interval from raw measurements.

```js
const tagged = await pipeline.process(window, { mode: 'tag' });
const approved = refineFromSignalAndMovement(tagged.matches, window);

const filtered = await pipeline.process(window, {
  mode: 'filter',
  matches: approved,
  receivedThroughTimeMs: through,
});
```

`refineFromSignalAndMovement` is your application rule, not an automatic built-in policy. Each supplied `SignalMatch` needs `recordingId`, `clockId`, `modelId`, `label`, `type`, `startTimeMs`, `endTimeMs`, `score`, and `channelKeys`. Preserve fitted label/type semantics and the source identity. `matches: []` explicitly supplies no intervals and skips classification.

The second call skips classification, sets `metrics.usedSuppliedMatches: true`, and applies the same artifact cleanup implementation. It never fits on those predictions. The BPM demo's corroboration and boundary rules use this pattern. Truth data must not choose the approved intervals.

Use `scan: { threshold: 0.8 }` for a per-run sensitivity override, `includeScan: true` for the native score trace, and `cleanupMethod: 'mask'` to switch a prepared filter to gap display. Selecting `reference` or `fir` without the matching prepared coefficients leaves gaps; it does not fit a new method on the current window.

## 12. Report errors on independent data

**Use for:** assessing whether more labels improve detection, and whether cleanup improves a known paired reference.

```js
const result = await pipeline.process(test, {
  mode: 'filter',
  evaluation: {
    labels: independentlyReviewedLabels,
    clean: knownCleanSignal,
  },
});
console.log(result.metrics.detection);
console.log(result.metrics.waveform);
```

Both inputs are optional and never used for fitting or selecting artifact masks. Reviewed labels use `SignalLabel`; the clean reference shape is:

```js
const knownCleanSignal = {
  recordingId: test.id, clockId: test.clockId,
  channelKey: 'ppg', unit: 'mV',
  startTimeMs: 0, sampleRateHz: 100,
  values: cleanSamples,
};
```

Read detection TP/FP/FN, precision and recall together with evaluated/excluded truth counts. Only fully received truth intervals are evaluated. Read raw/output RMSE together with paired/excluded sample counts: both errors use the same finite coincident timestamps, and masked estimates are excluded from both.

Without independent truth, the corresponding metric is explicitly unavailable. Similarity scores, calibration energy checks and `usedForTraining: false` do not prove accuracy or participant independence. Keep final test data out of fitting; if you use a test result to choose more labels, treat subsequent results on it as exploratory.

## 13. Connect a device gateway or application backend

**Use for:** BLE/serial devices, mobile sensor bridges, LSL/BrainFlow acquisition, a local service or a server receiving sensor frames.

Keep acquisition outside the signal pipeline:

```text
Selected device/SDK/LSL/BrainFlow host
    → native blocks with source identity, units and timestamps
    → AnalysisRecording role envelope
    → pipeline.push(frame) or pipeline.read(chunks, callback)
    → matches, raw signal, optional output/mask, metrics
```

Use only the device adapter/backend needed by the application. The pipeline does not discover devices, request Bluetooth permission, authenticate a cloud account or start an LSL/BrainFlow host. Their setup and cleanup remain in the selected adapter. See [device/backend integration boundary](INTEGRATIONS.md).

For request/response code, pass decoded input to the handle directly:

```js
// An HTTP handler receives a complete window; it must not append it repeatedly.
const response = await pipeline.process(decodedRecording, { mode: 'filter' });

// A persistent socket/device session receives new chunks, in order.
const update = await pipeline.push(decodedFrame, { mode: 'filter' });
```

Serialize concurrent requests around a shared handle or return a busy response; do not start an unbounded promise queue. Scope stateful handles by acquisition/session. Reconnect/reset explicitly when identity, native rate, units or acquisition clocks change. Source timestamps belong to the acquisition clock; an HTTP arrival timestamp is not a replacement.

JSON is an application transport, not a different internal recording format. If sending arrays through JSON, decode them to Float32/Float64 arrays and map explicit missing values to NaN before processing. Encode output arrays deliberately, preserving mask and timestamp/unit metadata; plain `JSON.stringify` on typed arrays does not produce ordinary sample arrays. Use binary frames for larger/high-rate data and batch network updates independently from sampling.

Create/restore worker handles once per appropriate service/session, not once per HTTP request. The worker isolates compute; it does not automatically make the HTTP server itself run in that worker. Close the selected acquisition resources and pipeline when the session ends.

## 14. Use optional WGSL or ONNX tools with the same weights

**Use for:** comparing compute backends or exporting portable ONNX feature inference after the simple workflow works.

The optional advanced analyzer can load the pipeline's canonical prepared state without training again:

```js
import { createBrowserEventAnalyzer } from 'dynamic-signal-filter/browser';

const advanced = createBrowserEventAnalyzer();
try {
  await advanced.register([test]);
  await advanced.loadPrepared(prepared);
  const result = await advanced.scan([test.id], {
    backend: 'webgpu', method: 'template', threshold: 0.72,
  });
  const onnx = await advanced.exportOnnx(); // onnx.bytes + metadata
} finally {
  advanced.close();
}
```

Explicit WebGPU selection needs a capable browser. ONNX export does not need an ONNX runtime. Executing that graph requires an explicitly supplied runtime; feature inference and waveform-template matching are different methods, so do not assume identical decisions between them. ONNX export covers the detector's supported feature model, not the entire artifact-cleanup pipeline. Keep the prepared JSON for cleanup coefficients, label types and application configuration.

The [advanced signal lab](examples/events.html) demonstrates these optional paths. The default portable pipeline does not download GPU, ONNX, Python or device backends. Choose additional runtimes only when measurements show they help the selected workload.

## What to keep in an application

| Keep | Purpose |
| --- | --- |
| Canonical raw blocks and source identity | Reproduce input, clock alignment and provenance |
| Explicit labels and retained source snippets | Review and later refitting |
| Canonical prepared JSON | Run the fitted model without old recordings |
| Application policy/settings | Reproduce extra motion checks, thresholds, alerts and rendering choices |
| Output mask and replacement reasons | Distinguish measurements, estimates and unavailable data |
| Independent evaluation split/results | Measure generalization rather than training-data fit |

The full contract and limits are in [SIGNAL-PIPELINE.md](SIGNAL-PIPELINE.md); signal-processing primitives and the empirical experiment are documented in [ANALYSIS.md](ANALYSIS.md).
