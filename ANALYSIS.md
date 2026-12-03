> Purpose: label signal events/artifacts, then detect or filter matching intervals. [Actual algorithms and limitations](METHODOLOGY.md).

> This project is now standalone. Run commands from this directory. The simulator and guided lesson work offline after building. Recorded-data preparation is opt-in and requires `WFDB_MODULE`; see [README](README.md#optional-recorded-data-and-runtimes). Historical experiment results below describe their recorded fixtures, not new device validation.

# Event labeling, signal processing and portable inference

The event lab adds a known waveform periodically to a background signal. Label intervals, train from all supplied examples, inspect candidate events and explicitly accept or reject them before retraining. The simulator changes native sample rates, event cadence, noise and duration between recordings A and B. The detector receives raw recordings and annotations; generated truth is used only for scoring after inference.

From the repository root:

```sh
npm run dev
# http://127.0.0.1:4175/
npm run events:test
```

The example uses uplot-webgpu, with a Canvas uPlot fallback when chart GPU initialization fails. Labels and deterministic recording configurations persist locally in IndexedDB. Export/import a project to move those labels. Raw simulated arrays are regenerated from saved configurations. The example makes no data uploads and requires no cloud account. This is an analysis example, separate from the task manager's care dashboard.

## Guided labeling walkthrough

For the public code API, start with [Signal pipeline: label, prepare, tag/filter and save](SIGNAL-PIPELINE.md). `createSignalPipeline` coordinates the existing classifier and cleanup models; `createBrowserSignalPipeline` and `createNodeSignalPipeline` expose the same typed fit/process/push/read/export/reset/close methods in workers. Prepared JSON contains the learned detector, accepted reference/FIR coefficients and settings, without source samples. Window/native ring ownership, error availability and evaluation provenance are explicit.

Run `npm run build`, then open `http://127.0.0.1:4175/dist/examples/anomaly-walkthrough.html` with the demo server running, or open that generated HTML file directly for the offline simulation. Both full tools link to **Guided walkthrough**. No account, external runtime download or saved-label changes are needed. Its session is separate and in memory; **Export labels & model** saves its annotations, recipe and generic classifier model, rather than a full-tool project or cleanup calibration. Start over resets only this lesson.

The five steps are **Label → Train → Review → Refine → Test**. On A, highlight an interval and click **Label event** for a real pattern or **Label artifact** for measurement distortion. An optional name supports additional classes. Multiple examples of either kind can be added; no background label or opposite class is required. Background/ignore is an optional advanced action. Provided example ranges select the view without saving a label. The page never preselects extra examples or automatically accepts detector suggestions. B review offers the same Event / Artifact decisions plus Ignore / Skip. Refinement explicitly chooses additional A examples and any B correction. Choice state survives going back.

Both positive types use the existing classifier, with concurrent classes allowed; output proposals carry `labelType: 'event' | 'artifact'`. Event and artifact counts are shown separately. Only artifact proposals enter cleanup. A separate `labelTypes` map persists the meaning of named classes in the walkthrough export. Export remains a generic model/annotation artifact rather than a full-tool project or cleanup calibration. C never enters fitting sources. Each refined test increments `testUses`: the first release of C results is the held-back comparison; later runs explicitly say that using those results to choose labels is exploration requiring fresh data for independent validation. Replay shows completed analysis, not new causal-streaming inference.

**What event labels contribute to cleanup:** they identify explicit calibration intervals containing real physiology, so artifact examples overlapping them are excluded from artifact-only coupling estimation. This exclusion is applied in both the synthetic scalar and recorded FIR paths. The guide reports the excluded count. Event-only training can produce event suggestions but cannot calibrate artifact cleanup, change samples using event templates, or claim a recovered waveform. Labeled event shapes are never pasted into the output or used to force an overlap into a familiar shape. They do not reveal the true missing waveform. At application time, a real event can coexist with an artifact: the frozen reference estimate is subtracted only in proposed artifact intervals, with the existing gap/removal checks. Assumptions remain: synthetic scalar fitting assumes additive stable motion coupling and its lag selection favors a smoother residual. Passing these checks is not proof of preserving physiology. Event detection counts describe **raw** recordings, not recovery quality after cleaning.

Each step has an illustrated input → action → result explanation. Selection/review miniatures use the readings currently on screen; only the welcome sketch is illustrative. The dataset map highlights A for examples, B for review and C for the separate test. Final simulation markers score events and artifacts separately against known timing, including misses and extra suggestions; real recordings show unverified candidate counts. Waveform error compares the same finite samples with missing/masked exclusions disclosed. Color keys distinguish measured signal, cleanup estimate, movement and simulation-only clean truth. The final diagram is reused during replay. Raw data and saved sessions in the two full tools remain unchanged.

The simulation uses A at1Hz, B/C at2Hz and independent12.5Hz acceleration. A/B use seed42 and motion-test seed1710; C uses seed314159 and motion-test seed1800, fixed before evaluation. C has different noise/motion but shares the synthetic event schedule and fixed additive sensor relationship: this is a workflow check within a toy signal family, not evidence of new physiological morphology or real-device generalization. It uses template matching, motion corroboration and isolated-example scalar subtraction, with no truth inputs to fitting. Provided A labels are teaching examples. Scores depend on which labels the user chooses; the lesson does not guarantee that adding examples improves detection. In a browser check using one A event, one A artifact, three explicitly chosen additional A artifacts and one reviewed B event, the two models both found6/6 known C events and11/12 artifacts, with0 extra suggestions. Cleanup became available and RMSE changed from12.04 to2.05BPM on the same1441 readings,0 exclusions. This fixed synthetic result is not empirical or clinical validation.

Recorded mode uses the prepared PhysioNet files from the optional import below. A is5–125seconds of `s1_walk`, B is155–275seconds of the same participant, and C is5–245seconds of `s2_walk`. Generic PPG/motion feature matching and signed multiaxis FIR calibration are used, with no BPM-specific gates. Movement-based suggestions are not expert artifact labels and remain unchecked until the user selects them. A quiet movement reference does not prove a clean optical signal. The final page shows actual candidate counts and calibration acceptance/rejection, without invented precision/recall or waveform recovery error. Zero candidates is explicitly distinguished from proof of artifact-free data. No C labels, ECG annotations or clean targets enter fitting. B is identified as training data if its reviewed interval is included.

The guide is built with the other standalone tools; its bundled classic worker owns the source arrays and performs training, scanning and calibration. View updates only slice already computed results, use peak-preserving raw-signal display envelopes for long recordings, and transfer owned buffers without detaching source/cached results. Plots reuse uplot-webgpu contexts with Canvas fallback. Hidden tabs pause result replay; one analysis request runs at a time. Focused tests cover explicit actions, independent C fencing, subset selection, rejected recorded calibration, truthful scoring, native timestamp/array alignment, buffer ownership and session reset. Browser checks exercised both paths, sample preview, replay, model comparison and export.

## One-file heart-rate test tool

`npm run build` creates **`dist/examples/pulse-lab.html`**. Open that file directly in a browser; it needs no server, installation, account, CDN or network connection. While the event demo server is running, it is also available at `http://127.0.0.1:4175/dist/examples/pulse-lab.html`. Normal analysis/package builds generate the file too.

The self-contained app includes:

- A twelve-minute base set of synthetic BPM readings with adjustable resting level, spike height, noise and duration variation. Live mode loops it continuously.
- Teaching recording A at 1 Hz and test recording B at 2 Hz, with different spike durations/timing. Sixty seconds of generated context before/after the visible session keeps centered preprocessing away from its edges.
- Two positive starter examples (short/long) plus a background example in A. B starts unlabeled. Drag to select more intervals, use the time fields, label results as spikes or normal changes, remove examples or start unlabeled. All saved examples participate in fitting; the list paginates its display only.
- **Show on chart** selects a result row and marks the range in blue. Full-recording mode adds up to 20 seconds of context on each side; live mode keeps the detail graph within 30 seconds and shows the full detected interval in the overview. A plain-language panel explains duration, peak rate, rise above the preceding 20-second median, and shape similarity. Viewing is read-only. Explicit labeling adds training examples and reruns detection. Manual selection, rerunning detection and switching recordings clear the prior inspection.
- The same real analysis worker and variable-duration detector used by the library. An explicit adjustable minimum-rise gate rejects shape matches whose rise above the preceding 20-second median is too small. This extra BPM criterion is visible in the controls and uses raw values, never the injected schedule.
- Replay, zoom, optional truth overlays and interval-overlap precision/recall. Metrics are synthetic and become descriptive once a recording contributes training labels. Shape-match percentages are similarities, not probabilities.
- Local browser persistence, session JSON import/export and Undo (up to 50 actions). Generating new data replaces the current session and restores starter labels; Undo restores the prior dataset and its labels. Session imports replace the current session after validating its structure; they do not silently merge conflicting examples.
- **Save HTML** downloads the entire working HTML, independent of the original folder. Sessions travel separately via export/import. Storage availability for local files depends on the browser; when saving fails, the UI directs you to export your session.

The shaded blue region is the **matched interval**, not a point detection or an independent estimate of physiological onset/recovery. Its boundaries come from the matching window and learned example durations. A short example may match only part of a longer pulse. For whole-pulse matching, label the rise through the return to baseline, using the start/end fields if it exceeds the 30-second detail view. Both chart views show the match boundaries and an orange peak-time marker. Inspection and the results table distinguish match start/end, peak time within the interval, and (in live mode) first detection time. Dashed boundaries indicate an updating live match; the outlined overview rectangle selects the detail view and is not another detection.

**Include leading rise** is an optional BPM-specific boundary estimate, enabled by default. Shape matching can align late when examples emphasize the peak or falling side. `estimateHeartRateRiseStarts` searches at most 60 seconds before a match for the nearest stable baseline, requiring at least eight readings spanning eight seconds and at least three sustained elevated readings spanning 1.5 seconds. Counts adapt to the sampling rate (17 baseline and four rise readings at 2 Hz). A one-second trailing average, robust baseline spread and a noise-dependent crossing threshold reduce isolated-noise triggers. Missing context, too few samples, an intervening gap or a separate return to baseline prevent extension. The check uses only readings at or before the received timestamp and does not inspect the fake event schedule.

Hatching shows the added leading section and **Rise start** shows its estimated timestamp. The original `startTimeMs`/`endTimeMs`, score and `firstSeenAtMs` remain intact. Optional `riseStartTimeMs`, `onsetBaselineBpm`, `onsetBaselineSamples` and `onsetRiseSamples` describe the estimate separately in exported detections. Saving a proposed result includes its leading section when present; merely estimating it never changes existing human labels. Turn the option off to match only selected partial patterns. It does not estimate recovery/end, or claim exact physiological onset. Focused onset tests exercise 36 synthetic pulses across two sample rates and three noise levels, plus insufficient history, missing samples, separate pulses and future-data exclusion; this is not validation on physiological recordings.

### Label-driven artifact cleanup

Three buttons run continuous live presets with included A-only training examples and held-out B input: **Clean signal** (genuine slow pulses, no motion, cleanup off), **Motion artifacts only** (steady baseline plus brief multi-peaked bumps, cleanup off), and **Both + cleanup** (additive motion on the same genuine signal, interpolation on). Each starts at zero, uses the current replay speed, and can be paused/labeled normally. Motion presets now include ten varied A artifact labels (plus a background label, and two genuine-pulse labels in combined mode). Presets use fixed baseline/height/noise defaults and preserve the seed across modes for comparisons. Some artifacts overlap genuine pulses, so interpolation is deliberately imperfect there. A dashed gray known-clean reference appears only in combined mode; it is excluded from training, matching and reconstruction. Artifact classes can refine their cleanup interval using a connected motion episode; the original model window stays in `matchingWindow`. The BPM leading-rise heuristic applies only to ordinary pulse classes.

The first preset click saves the current project separately in browser storage and exposes **Restore my session**. Switching presets does not replace this backup. Restoration works after reload and returns the original annotations, settings, artifact roles and recording selection; the demo does not attempt to resume the old live clock. The browser check exercised all three buttons, matched both classes during a combined live run, displayed estimated replacements, then reloaded and restored the user's 13 examples. Focused scenario checks verify additive construction, A-only training, ten training artifacts, twelve independently generated test artifacts, lower synthetic reconstruction error, and unchanged samples outside selected artifact intervals.

**Stochastic motion and a second sensor.** Seeded generation varies artifact timing, amplitude (30–75 added BPM), duration (7–20 seconds), lobe count, skew, phase and random envelope knots. A contains ten isolated artifact examples; B contains twelve new shapes/timings, sometimes overlapping genuine pulses. **New unseen artifacts** changes only B’s motion seed, preserving A and its ten examples exactly. The fixed twelve-minute source still repeats during live playback; use the new-test button to test another realization. **Score full test** pauses live mode and evaluates all of B offline. The results show one-to-one interval matches (IoU ≥0.4), misses, extra matches and raw/filtered RMSE on the same finite sample support; masked/pending exclusions are counted. The known clean waveform and injected-event schedule are used only for evaluation/plotting. If B is later labeled, the panel identifies it as training data instead of held-out evaluation.

A separately exposed `acceleration` stream carries dynamic acceleration magnitude in g at 12.5 Hz (configurable 2–100 Hz), independently of the 1 Hz training / 2 Hz test signal, with the same explicit clock. The motion plot uses its native sampling grid rather than reducing it to the signal rate. It leads the optical/BPM disturbance by a randomized 0–1-second lag and has its own small variation. The synchronized purple trace shares the main graph’s time range. **Require accelerometer corroboration** defaults on: automatic artifact candidates require at least eight paired samples, RMS ≥0.1 g and lagged correlation ≥0.4 to enter cleanup; explicit human artifact labels remain approvals. Ordinary pulse classes never enter artifact cleanup. These thresholds are demo settings, not validated device-independent criteria. This is still synthetic BPM plus a motion reference, not raw PPG physiology or NLMS/ICA cancellation. Corroboration cannot recover hidden measurements or prove that simultaneous physiological changes are artifacts.

The typed `correlateArtifactReference` export from `dynamic-signal-filter` accepts two `ArtifactSignal`s and a candidate interval. It requires a shared recording/clock and selected signal channel, pairs native-rate samples in physical time, detrends each window, and searches a bounded lag range. Positive lag means reference motion leads the main signal. It returns `confirmed`, `reason`, `correlation`, `rms`, `lagMs` and `samples`. Missing/insufficient/future samples cannot confirm a candidate. Supply gravity-removed acceleration or another calibrated reference; band-limit data before comparing unequal sample rates. Correlation is supporting evidence, not a calibrated probability. No GPU/ML runtime is needed for these small windows.

```js
import { correlateArtifactReference, filterLabeledArtifacts } from 'dynamic-signal-filter';
const evidence = correlateArtifactReference(ppg, dynamicAcceleration, candidate, {
  minimumRms: 0.1, minimumCorrelation: 0.4, minimumSamples: 8,
  maxLagMs: 1000, receivedThroughTimeMs: lastReceivedTimestampMs,
});
// Both signals must already share a clock; channel rates may differ.
const cleaned = filterLabeledArtifacts(ppg, evidence.confirmed ? [candidate] : [], {
  labels: ['Motion artifact'], method: 'mask',
  receivedThroughTimeMs: lastReceivedTimestampMs,
});
```

Initial browser acceptance before motion-boundary/concurrent-label improvements, with the same ten A examples: test seed 1709 found 10/12 with two extra interval matches and RMSE 10.12 → 3.61 BPM; seed 1710 found 9/12 with two extra matches and RMSE 10.10 → 4.30 BPM. These are synthetic outcomes, not performance claims for real motion-corrupted PPG. The UI reports imperfect results rather than hiding them.

**Complete episodes and overlapping labels.** The `Follow complete motion episodes` option uses `refineArtifactBoundaries` to find sustained quiet reference samples on either side of a corroborated artifact. The demo requires at least one second AND three quiet readings at ≤0.04 g, searching at most ten seconds outside the candidate. Reference timestamps are mapped by the measured lag into the signal clock. An ongoing movement remains `pending`; gaps, missing quiet context or an exhausted search return `unresolved`. These states cannot provide premature interpolation endpoints. Multiple shape matches within the same reference episode are suppressed. Raw arrays and user labels are unchanged. The returned `ArtifactBoundaryEstimate` contains the proposed `interval`, status and mapped reference peak time. The example retains the classifier window in `matchingWindow` and reports `motionBoundaryStatus` separately.

`ScanEventOptions.allowConcurrentLabels` permits simultaneous positive classes while retaining competition with background examples. It defaults false. The motion presets enable it because movement may occur during a genuine pulse; positive-label competition and cross-class duplicate suppression previously discarded valid artifact candidates in that situation. Same-label suppression still applies. The BPM example also requires a genuine-pulse proposal to have a rise supported by raw readings outside bounded motion intervals when sufficient baseline exists. This is a demo criterion, not a physiological diagnosis. Uncorroborated artifact proposals stay in the results/review queue; the graph hides them until inspected, at which point they appear dashed gray instead of brown.

**Review next uncertain artifact** chooses an unreviewed candidate using reference support and shape score, never simulator truth. Inspection shows matching-window bounds, proposed cleanup bounds, correlation, motion RMS, sample count, lag and pending/unresolved state. Explicitly saving an artifact or a normal example retrains; Undo reverses it. Adding B labels correctly changes the benchmark's status to training data. Sample coverage and the fraction of clean samples altered accompany RMSE so masking or under-covering cannot quietly make the result appear better.

Run `node scripts/benchmark-heart-rate-artifacts.mjs` after an analysis build to reproduce `docs/artifact-benchmark.json`. One fixed set of ten A artifacts is used for all tests. Twenty development seeds and twenty separate held-out seeds contain 240 artifacts each. On held-out seeds 1800–1819, the original exclusive-label/template-window pipeline found 185/240 with 50 extra interval matches, cleanup RMSE 4.62 BPM. Reference-derived boundaries alone found 222/240 with no extra intervals, RMSE 3.00. Enabling overlapping motion/physiology candidates as well found 234/240, no extra intervals under IoU ≥0.4, RMSE 2.20. Raw RMSE was 9.98. Artifact sample coverage increased from 71.9% to 90.5%; clean samples modified fell from 1.89% to approximately 0.0044%. No samples were excluded. Six held-out artifacts still went undetected. These aggregate synthetic results do not establish performance on real PPG.

**Preserving a physiological peak underneath motion.** The combined preset now defaults to **Subtract learned motion (preserve peaks)** rather than a straight-line fill. `fitArtifactReferenceModel(signal, reference, isolatedMotionLabels, options)` fits a positive scalar coupling from at least three independently labeled artifact-only episodes with quiet context. It returns a serializable `ArtifactReferenceModel` (or `null` without sufficient evidence): version, logical channel names, eligible labels, fixed gain, accepted calibration episode count and lag search limit. The current ten A motion labels yield nine accepted calibration episodes. The demo excludes A examples overlapping ordinary positive labels; users must still choose genuinely isolated calibration periods. B detections, test labels and known-clean arrays never calibrate this model.

`filterReferenceArtifacts(signal, reference, intervals, model, options)` subtracts only that predicted component inside eligible intervals. Its gain remains frozen, so a coincident genuine pulse cannot inflate the learned subtraction strength. Each episode searches a bounded native-rate lag grid for minimum residual curvature; it does not refit the gain or fit a straight line to the pulse. The reference baseline comes from quiet context. Inputs retain their own rates and use shared-clock timestamp interpolation. The result has the same native-grid values/mask/replacements contract as `filterLabeledArtifacts`, with `referenceGain` and `referenceLagMs` on estimated replacements. Missing reference, incompatible labels or inadequate samples remain masked (`missing-reference`); incomplete live context stays pending. Both APIs leave raw arrays and samples outside eligible ranges untouched. The demo caches calibration until the A labels change; calibration and subtraction have explicit sample/work budgets and need no GPU/ML runtime. For high-rate signals, pre-band-limit reference channels and run these pure functions in a caller-owned worker.

```js
import { fitArtifactReferenceModel, filterReferenceArtifacts } from 'dynamic-signal-filter';
const model = fitArtifactReferenceModel(calibrationSignal, calibrationMotion, isolatedLabels, {
  labels: ['Motion artifact'], minimumEpisodes: 3, contextSamples: 5, maxLagMs: 1000,
});
if (model) {
  const estimate = filterReferenceArtifacts(signal, motion, confirmedIntervals, model, {
    labels: ['Motion artifact'], maxInterpolationMs: 30000, contextSamples: 5,
    receivedThroughTimeMs: latestReceivedTime,
  });
  // Plot estimate separately from raw; inspect replacement status before downstream use.
}
```

On the same twenty held-out seeds 1800–1819, frozen reference subtraction reduces total cleanup RMSE from 2.20 to **1.20 BPM**, with the same 234/240 detections and zero extra interval matches. At the 23 genuine clean-signal maxima that overlap injected motion, average absolute amplitude error falls from **12.88 to 0.56 BPM**. This peak metric includes missed artifacts and is evaluated only afterward using simulator truth. The report includes all stages and both seed groups. Six artifacts still go undetected. The simulator intentionally has approximately linear positive additive coupling; this is evidence that reference subtraction works under that assumption, not validation on real PPG. Changed sensor placement, changing/nonlinear coupling, clipping/saturation, negative or multiaxis coupling, or physiological content shared by the motion reference need recalibration or another model. An unobservable peak cannot be guaranteed recoverable. Interpolation and masking remain selectable comparisons.

In the BPM tool, select a range, choose **Artifact to filter**, give it a distinct name such as **Motion artifact**, and save. That name becomes a designated artifact class; other event names remain ordinary detections. The same classifier finds subsequent matching sections. Human artifact intervals are also eligible immediately. Raw samples remain red, with a separate green filtered estimate. Choose learned reference subtraction, interpolation or masking in **Artifact cleanup**. Session export/import retains artifact class names. Automatic detections and filtered outputs are never training examples. The demo still operates on fake BPM spikes: naming one “motion” does not prove it represents motion, and identical event/artifact waveforms cannot be reliably distinguished without additional information or channels.

The dependency-free, typed `filterLabeledArtifacts` export from `dynamic-signal-filter` consumes human/detected intervals and one native-rate channel. It preserves raw input and its native grid, merges overlapping artifact intervals, and returns a fresh `values` array, per-sample `mask` (0 original, 1 masked/unavailable, 2 estimated), plus `replacements` with labels, time bounds and `estimated`/`masked`/`pending` status. Recording, clock and logical channel identities must match; convert clocks explicitly before filtering. Non-artifact classes and samples outside artifact intervals are untouched. Default behavior masks; optional linear interpolation requires finite, unmarked context samples on both sides. “Clean” here means unmarked, not proven artifact-free. Missing anchors and long regions stay masked. Live right context cannot use readings after `receivedThroughTimeMs`, so an incomplete replacement remains pending until later data arrives. Re-running on a bounded raw window allows estimates to revise with detections.

```js
import { filterLabeledArtifacts } from 'dynamic-signal-filter';
const { scans } = await analyzer.scan([recording.id], { threshold: 0.8 });
const block = recording.streams[0]; // choose the bound stream/channel explicitly
const cleaned = filterLabeledArtifacts({
  recordingId: recording.id, clockId: recording.clockId, channelKey: 'ppg',
  startTimeMs: block.startTimeMs, sampleRateHz: block.sampleRateHz,
  values: block.channels[0].values,
}, scans[0].events, {
  labels: ['Motion artifact'], method: 'interpolate',
  maxInterpolationMs: 1000, contextSamples: 8,
  receivedThroughTimeMs: lastReceivedTimestampMs,
});
// block stays raw. Export/store cleaned.mask alongside every estimated sample.
```

The core defaults to a two-second maximum interpolation interval and three context samples per side. These are configurable per signal; interpolation does not reconstruct hidden PPG/EEG physiology and is not adaptive noise cancellation. The slow fake-BPM demo explicitly allows 120-second intervals and requires at least three readings spanning two seconds on each side. This generous demo setting should not be copied into raw electrical/optical pipelines. Large inputs can use this pure function inside a caller-owned worker; the demo uses bounded low-rate windows directly. No ML/GPU runtime or backend download is required. Focused tests cover 2/10/100 Hz inputs, artifact-only targeting, raw preservation, overlapping intervals, missing/long context, clock/channel exclusion, no future anchors, and classifier-to-filter flow on held-out synthetic data.

### Continuous live input, overview and refinement

The large **Start live** button becomes **Pause & label**, then **Resume live**. Live mode repeats the fixed sample recording indefinitely with a continuously increasing clock. It has no 12-minute stop. Replay of the original recording is still finite. Both use the speed selector: 1× real time, 12×, 60× (default), 120× or 600×. Changing speed accelerates signal time on screen; it does not alter sample timestamps or frequency content. The app pauses when its tab is hidden.

The upper graph compresses the most recent five minutes. The lower graph follows the most recent 30 seconds. Dragging in the overview pauses input and selects up to 30 seconds in the detail graph. The highlighted overview rectangle shows which portion is open below. Pausing freezes the view and enables label controls. Enter a name such as **Fast rise**, choose **Event** or **Normal / not an event**, then use **Save & resume live**. Saving refits the classifier and rechecks recently received data without resetting the live clock. Named detections appear in the graph and results table as subsequent data arrives. Undo while paused reverses label changes made during the current live run. The app can start without any event examples; it displays readings until the user saves the first event label.

Previously saved live examples and A examples are available as historical training data. Original B annotations are included during refinement only once their timestamps have arrived. New live examples get individual `AnalysisRecording` capture IDs and retain their absolute timestamps and names. For this deterministic looping demo, capture recordings are reconstructed from the fixed source plus saved annotation metadata; raw live history does not need to accumulate. Session export/import preserves these examples, including captures made after the original 12-minute period. This reconstruction is specific to the fake source: a real-device application must store actual labeled samples. Generating a new dataset resets examples as before; restart live keeps them.

Raw incoming windows remain bounded to twice the maximum learned duration plus 120 seconds of context. `heartRateLiveWindow` returns only samples with timestamps at or before the arrival time, wrapping the fixed source by its 720-second period. Window allocation is independent of total elapsed time. Each window replaces B in the worker cache. Overview/detail arrays are bounded to about 601/61 points at 2 Hz. Old automatic detections are dropped after the larger of five minutes or the detector's rolling history. Human examples are retained deliberately. The app never accumulates a full live recording or adds automatic results to training labels.

Only one worker check runs at a time. Pending arrival positions are coalesced and simulation advance is capped at 30 seconds past the last completed check, reducing effective speed when computation cannot keep up. Display updates are limited to roughly 10 per second and checks to roughly eight per second, with a two-second minimum signal-time increment. This is a simulator that can slow its clock; a real hardware source needs its own backpressure/drop policy. Refinement may load historical labeled clips and a bounded recent window for rescanning; regular live checks retain their small input window.

Live training and scanning opt into `AnalysisRecipe.resamplingEdge: 'extend'`: filtering holds the last available endpoint beyond the input boundary, rather than requesting true future samples. This lets the user label a range ending at the paused time and produces provisional detections sooner. Estimates may change once actual later readings arrive. The core's scientific default remains `'missing'`, which leaves unsupported filter edges invalid. Actual gaps remain missing. The app filters out proposed endpoints later than the arrival time. The small BPM demo uses CPU waveform matching, not the distinct ONNX feature-centroid classifier. Processing can take milliseconds locally, while recognizing a pattern still requires enough observed signal.

Recent proposals are reconciled by overlap. IDs and first-seen timestamps survive boundary revisions; proposals that disappear in the rechecked region are removed. “Range rechecked” is an algorithmic status, not confirmation that an event is medically meaningful. **Export recent detections** saves only currently retained automatic ranges and their timestamps/model/check metadata, separately from human labels. Pause drains received input. Inspection and overview selection are read-only until an explicit labeling action. Different event names compete by similarity; overlapping displayed proposals in this single-channel demo are reduced to the strongest match. Similar/contradictory examples may require more careful labeling. The generic core still supports overlapping event classes.

The focused live browser check (recorded in the original checkout) verifies the large action button, five-minute/30-second graphs, overview selection, running beyond the old limit, bounded input, pruning old marks, paused labeling/refitting/Undo, a cold start, and a custom name on a later unseen pattern. Pure live/refinement checks include poisoning unseen samples, fixed allocation many days into the loop, replaying saved captures, fractional endpoint labeling and competing-class peak selection. Run `node --test packages/health-codec/tests/heart-rate-live.test.mjs packages/health-codec/tests/heart-rate-refinement.test.mjs` after an analysis build.

The builder inlines chart CSS, both uplot-webgpu and its Canvas fallback, and the analysis worker. It uses a classic Blob worker so opening from `file://` works in browsers that block module workers from local files. CPU analysis is selected explicitly; the app makes no ONNX/runtime requests. It needs a modern browser that permits JavaScript and Blob workers; it cannot run inside a preview that disables scripts/workers.

The focused browser check (recorded in the original checkout) runs the actual file with networking disabled. It checks read-only inspection, selected rows and start/end markers, explicit review labeling and Undo, labeling/reload persistence, replay and drag selection, empty data, valid/invalid session imports, mobile overflow and an independently downloaded copy with WebGPU disabled. The pure simulation/detection checks are `node --test packages/health-codec/tests/heart-rate-demo.test.mjs` after an analysis build.

## Variable event duration

Labels retain actual start/end timestamps and their recording clock. A 300 ms event and a 2 s event remain different intervals. Training builds a compact bank of waveform prototypes per label and a duration bank covering observed lengths with a 20% search margin. Multiple observed durations add geometric spacing across the range, avoiding a fixed millisecond step that would undersample short events. `durationCandidatesPerLabel` sets the budget (default 25, range 3–65); a single observed length uses just three scales. Every annotation contributes to prototype/feature fitting; annotations are not truncated to that bank size. More diverse labels can improve coverage, although mislabeled or redundant examples do not guarantee better accuracy.

Shape matching resizes a copy of each example to a common phase grid. During inference the prototypes are stretched across the learned physical window lengths. The scanner picks the best duration per window start, rejects weak/competing matches, and suppresses duplicate same-label intervals. `maxOverlapFraction` defaults to .5 of the shorter interval; set 1 to disable this interval suppression. `refractoryMs` separately sets the minimum spacing of local score peaks. Different labels may overlap.

`durationScales` can override the learned search bank, for example `[.5, .75, 1, 1.5, 2]` relative to each class's median. It accepts at most 65 scales in .1–10. Increase the duration budget for a very wide range, or use separate models for distinct short/long morphologies. Boundary estimates are limited by sample resolution, scan stride and the duration bank; this is not sample-perfect segmentation. The default refractory spacing is half the shortest learned search window, while interval suppression handles duplicate long-window proposals.

Features are extracted from the full physical-rate interval before shape normalization: derivatives are per second and spectrum bins are in Hz. Compressing a long shape into a short template cannot erase bandwidth from its separate feature vector. Phase conversion uses local edge extension of the already validated interval, rather than drawing unrelated samples from outside the label. Event duration is retained in the class's duration bank and prediction interval rather than included as a feature that would penalize legitimate duration variation. The shape matcher is intentionally tolerant of overall time scaling; a physiological task that must distinguish actual oscillation frequency should use physical-frequency features and representative labels.

`dtwDistance` is an additional banded multichannel DTW tool for internal timing variation. It uses two rolling rows, a configurable band and a cell budget. Its optional exponential `recencyDecay` is an explicit policy, not a reproduction of the inaccessible full method in the linked time-weighted DTW paper. DTW is not automatically run at every scanner window; that would multiply mobile compute cost.

## One workflow in browser and Node

```js
import { createBrowserEventAnalyzer } from 'dynamic-signal-filter/browser';

const analyzer = createBrowserEventAnalyzer();
try {
  const simulation = await analyzer.simulate({ testDurationScale: 1.2 });
  const summary = await analyzer.train([simulation.starter], {
    channelKeys: ['fast', 'slow'],
    analysisRateHz: 128,
    lowpassHz: 20,
    detrend: 'constant',
    prototypesPerLabel: 4,
  });
  const result = await analyzer.scan([simulation.recordings[1].id], {
    backend: 'auto', // CPU/FFT or optional WGSL
    threshold: .72,
  });
  console.log(summary, result.scans[0].events);
} finally {
  analyzer.close();
}
```

For Node use `createNodeEventAnalyzer` from `dynamic-signal-filter/node` with the same methods. For actual data, replace `simulate()` with `await analyzer.register(recordings)`, then pass your own `EventAnnotation[]` to `train`. Register raw arrays once; subsequent operations send IDs/options. One operation runs at a time. Failure/timeout or `close()` terminates the worker and rejects pending work. Create a fresh analyzer after termination. If your bundler relocates assets, pass `workerUrl` pointing at the emitted module worker.

Each `AnalysisRecording` has this shape; the raw streams use the existing canonical `SignalBlock` format:

```js
const recording = {
  id: 'session-1',
  clockId: 'analysis-clock',
  streams: signalBlocks,
  channels: {
    ppg: { streamId: 'optical-stream', key: 'infrared' },
    motion: { streamId: 'accelerometer-stream', key: 'x' },
  },
  clockMappings: {
    'device-clock': { offsetMs: measuredOffsetMs, scale: measuredClockScale },
  },
};
const label = {
  id: 'label-1', recordingId: recording.id, clockId: recording.clockId,
  startTimeMs: eventStart, endTimeMs: eventEnd,
  label: 'gesture', channelKeys: ['ppg', 'motion'], origin: 'human',
};
```

Logical roles bridge different native stream/channel names. Supply all roles requested by the model and consistent units, converting units explicitly when needed. A source timestamp maps as `analysisMs = sourceMs * scale + offsetMs`. Clock mappings must come from synchronization or measured calibration; equal sample rates do not establish clock synchronization. Irregular streams need explicit regularization into uniform SignalBlocks first. This signal workflow is not intended to interpolate sparse nutrition logs or unrelated health records.

Alignment joins contiguous packets before filtering and uses centered windowed-sinc anti-alias resampling. The lowpass must be supported by every selected source and the target analysis rate. Upsampling a slow channel does not add bandwidth. Gaps and incomplete resampling edges remain missing; invalid labeled windows are rejected. Sources, units and overlapping packets are checked. Raw blocks are untouched.

This initial scanner is offline/windowed, with centered preprocessing that can use future samples. It is not a zero-latency streaming detector. For chunked applications, retain enough overlap for the largest event window and filter radius, keep the clocks stable, and reconcile interval IDs across chunk boundaries; the caller currently owns that overlap/state.

## Classifiers and optional ONNX

The default detector is normalized multichannel correlation against compact learned prototypes, using direct or FFT correlation on CPU. This is useful for a few labels of recognizable waveforms and exposes inspectable match scores. The alternative feature classifier fits standardized class centroids using 11 physical/statistical features per role. Both are baselines; scores are similarities, not probabilities or medical confidence.

ONNX is a portable inference format, not the classifier itself. The included exporter writes the fitted feature-centroid graph using standard ONNX IR8/opset13 tensor operations. It does not export the waveform matcher or train XGBoost. `EventFeatureClassifier.predictBatch` is the pluggable fixed-feature contract for another trained model. Its labels/order, feature order, scaling and score semantics must match the supplied event model; arbitrary sequence models are not automatically compatible.

The ONNX file embeds the recipe, units, feature names/order, class labels, training provenance and duration bank. Reload that metadata to reproduce preprocessing; no separate JSON sidecar is required. Waveform prototypes are deliberately omitted from this feature-only export.

```js
import { readFile } from 'node:fs/promises';
import * as ort from 'onnxruntime-web/wasm'; // install only in the host that uses it
import { readEventOnnxMetadata, createOnnxEventClassifier } from 'dynamic-signal-filter/onnx';
import { scanEventModel } from 'dynamic-signal-filter';

const bytes = new Uint8Array(await readFile('events.onnx'));
const metadata = readEventOnnxMetadata(bytes);
ort.env.wasm.numThreads = 1;
const classifier = await createOnnxEventClassifier(ort, bytes, metadata);
try {
  const scan = await scanEventModel(metadata.model, recording, {
    method: 'features', stepMs: 50, threshold: .6,
  }, { featureClassifier: classifier });
  console.log(scan.events);
} finally {
  await classifier.close();
}
```

Browser hosts similarly supply their installed ORT module and serve its matching WASM/module assets. For the local contributor demo, optionally install the checked runtime and rebuild:

```sh
npm install --no-save --ignore-scripts --no-audit --no-fund onnxruntime-web
npm run build
```

The demo server exposes only the three required runtime files from the explicit local installation (or ORT_DIST_DIR); they are not copied into the package. Its ONNX selection lazy-loads those local assets in the analysis worker. Without that optional installation, CPU/WGSL and ONNX export still work; selecting ONNX inference reports the missing runtime. The library never downloads a backend automatically. WASM is the tested portable runtime; native mobile deployment still needs its platform/runtime validation. XGBoost training/conversion is not included in this implementation.

## DSP and compute boundaries

`dynamic-signal-filter/processing` now also exports uniform sinc resampling, detrending, normalization, physical derivatives, peak finding, Hann/Hamming/Blackman windows, radix-2 FFT, direct/FFT valid correlation, Welch PSD and band-power integration. Existing IIR/FIR, median, RMS and other filters remain available through the same processing entry. `AnalysisRecipe.filters` selects additional per-role filters; state resets across gaps.

Pure `dynamic-signal-filter` imports no GPU or ONNX runtime. `analysis/webgpu` separately exposes the real WGSL matcher, usable in a module worker. Automatic demo selection keeps short jobs on CPU and considers WGSL for larger supported matches. GPU setup/transfer cost can outweigh compute savings, so this heuristic is not a universal speed guarantee. Explicit GPU selection reports unsupported adapters/errors; automatic selection can fall back to CPU. Call `close()` on matcher/classifier/worker owners when finished.

Default bounds include 262,144 aligned samples per channel, four million aligned values, 8,388,608 worker-registered raw values, four prototypes per label, and explicit FFT/model/feature/GPU/DTW work budgets. Limits fail visibly rather than silently dropping labels. Large recordings should be partitioned by the host; this prototype is not an unbounded recording database. ONNX metadata parsing is bounded field traversal for these exports, not a general ONNX validator.

## Verification and interpretation

Focused checks cover anti-alias rejection and fractional alignment, clocks/units/gaps, contiguous packets, physical PSD scaling, waveform absence, variable-duration detection in an independently generated recording, all-example training, DTW bounds, real Node workers, self-contained ONNX metadata and actual ORT WASM score parity. The browser preflight exercises IndexedDB persistence, review labels, ONNX inference/export, CPU/WGSL agreement with a large DC offset and a gap, and desktop/mobile layouts. Those preflight results were recorded in the original checkout. For the standalone browser-worker parity check, open `examples/signal-pipeline-check.html` on the local server and press Run check.

Generated precision/recall is an interval-IoU demonstration, not evidence of clinical accuracy. The demo marks recordings used for training. A recording without labels is not necessarily an independent subject or clinical holdout. Split real evaluation by subject/session before selecting windows; tune thresholds on validation data, then report detection and boundary errors on untouched recordings. Label varied positives and hard background examples, review false positives/negatives, and version annotations/models. Correlated overlapping labels can overweight an episode, even though every supplied annotation is used. Unreviewed predictions never automatically become training labels.


## Empirical PPG replay and the limits of the synthetic cleanup

Open `http://127.0.0.1:4175/dist/examples/empirical-ppg.html` after starting the existing event demo server. The synthetic page also links to **Recorded PPG test**. This separate tool uses the same generic event classifier and artifact filter APIs, without BPM-specific gates, pulse schedules or synthetic truth. It offers recorded-stream replay, 10/30/60-second rolling views, pause/drag/manual labels, explicit refinement, label removal/Undo, import/export/local persistence, PPG wavelength selection, motion magnitude or signed-axis selection, and reference subtraction/masking/interpolation comparisons. Signal features or waveform templates can drive matching. Analysis runs in a dedicated worker with one in-flight request, timeout and a bounded 60-second input window. Recent proposals are bounded to five minutes; records end naturally rather than splicing independent recordings or replay cycles into a fake continuous acquisition. Imported source records remain finite, explicitly cached files.

The opt-in fixture uses five records (`s1_sit`, `s1_walk`, `s1_run`, `s2_walk`, `s2_run`) from [Pulse Transit Time PPG Dataset v1.1.0](https://physionet.org/content/pulse-transit-time-ppg/1.1.0/), Mehrgardt, Khushi, Poon & Withana (2022), DOI 10.13026/jpan-6n92, ODbL 1.0. Preserve attribution and the separate dataset license when sharing derived data. The public source contains synchronized optical, inertial and ECG channels. Our importer uses existing WFDB 212 decoding and physical calibration, retains source hashes, and creates explicitly filtered/decimated views. Source files are never modified.

Run from this project directory:

```powershell
# Explicit network step, never run during installation/build:
python scripts/fetch-empirical-ppg.py
# Requires built files/wfdb and processing entrypoints:
node scripts/prepare-empirical-ppg.mjs
node scripts/build-heart-rate-demo.mjs
node scripts/events-demo.mjs
# Reproduce the bounded-window experiment separately:
node scripts/benchmark-empirical-ppg.mjs
```

The download verifies all selected inputs against the source SHA256 manifest and stores them under `.cache/empirical-ppg`. Prepared JSON views live in `dist/examples/empirical-ppg-data` only after explicitly preparing the dataset; a nested npm ignore excludes recordings from package tarballs (npm may retain the small dataset license). A normal build embeds neither source data nor downloads. The browser reads local files from the demo server or accepts a prepared JSON import; it uploads nothing.

Preparation applies a causal order-4 highpass at 0.5 Hz and lowpass at 8 Hz before decimating source 500 Hz channels to PPG 100 Hz and ACC 50 Hz. ECG uses 0.5–35 Hz,125 Hz and appears only for context. The first five seconds are excluded for filter startup. Phase delay remains; plots are not a zero-phase reconstruction and ECG/PPG peaks should not be assumed simultaneous. Original source samples remain available in the cache. These are optical amplitudes in source NU units, not a BPM time series. ECG annotations never enter the event recording's logical channel roles, calibration, classifier or cleanup. They provide a separate displayed beat-rate reference, not clean optical ground truth.

**Label provenance:** the default page starts without labels. **Use suggested motion examples** explicitly accepts eight higher-RMS and four lower-RMS four-second accelerometer ranges inside the first 125 seconds. They are heuristic review aids, not expert artifact annotations and not proof of PPG corruption. Review/remove them or provide your own manual examples. Suggestions never inspect ECG, test intervals or known clean targets. Later predictions never become training data automatically. Recording IDs contributing labels are listed, so same-record inspection is not presented as a participant-held-out evaluation.

**Observed result, not a generalization claim:** `docs/empirical-ppg-benchmark.json` records 72 past-only 60-second windows over the five files. A generic feature classifier is trained on the twelve heuristic examples in `s1_walk`; later nonoverlapping time, another activity and another participant are inspected with that model frozen. The existing positive scalar reference model returns `null`: fewer than three consistent calibration fits. The tool therefore leaves explicit gaps instead of pretending to recover a waveform. This empirical result limits the earlier synthetic success: the labeling/streaming infrastructure is reusable, but a fixed positive scalar coupling has not generalized to these raw PPG examples. The experiment does not establish that no possible scalar reference could work under any calibration.

On this laptop the Node CPU experiment took about 23 ms median /26 ms p95 per bounded window, excluding downloads, preparation and chart rendering. Raw arrays and all unmarked output samples remained unchanged. No clean PPG target or expert artifact intervals are present in this fixture, so no waveform RMSE, artifact precision/recall or clinical accuracy is claimed. Candidate counts are similarity proposals only. A broader raw-PPG cleanup needs signed, multiaxis, lagged coupling or an adaptive filter, explicit physiological preservation checks, and participant-held-out testing across more recordings/datasets. [PPG-DaLiA](https://archive.ics.uci.edu/dataset/495/ppg+dalia) provides a useful additional wrist PPG/motion/ECG benchmark; it is researched but not downloaded or integrated by this step.


### Signed multiaxis FIR and explicit adaptive updates

`createAdaptiveArtifactFilter` adds a dependency-free, streaming multichannel normalized LMS primitive. Its sample step has no per-sample allocations: reuse a reference vector, then call `step(value, references, adapt)`; adaptation defaults **off**. It returns the pre-update residual, uses signed channel-major FIR coefficients, and supports explicit coefficient snapshots and history/weight reset. Gaps reset history and produce NaN until the tap buffer refills. Inputs must already share a regular grid and be AC-coupled/band-limited; the caller owns clock alignment. This follows the conventional [normalized LMS adaptive FIR approach](https://www.mathworks.com/help/dsp/ref/dsp.lmsfilter-system-object.html), with caller-controlled update gating. Correlated physiology in a reference can be subtracted too; adaptation is not a physiological discriminator.

`fitArtifactFirModel(signal, references, labeledIntervals, options)` provides the multirate calibration path. It normalizes each signed reference using **fit examples only**, then uses gated NLMS updates on earlier motion episodes. The last third of independent nonoverlapping motion episodes remains validation-only, never adapted on. Defaults are 9 taps per axis, step .05,6 passes and a bounded 16-million-work budget; at least four fit episodes, two validation episodes and two background episodes are required. Returned diagnostics include accepted/null `model`, reason, fit/validation episode counts, fit sample count, validation residual-energy reduction and background predicted-component RMS ratio. These are proxy checks on contaminated measurements, not clean-waveform accuracy. Calibration requires ≥5% validation residual-energy reduction and ≤25% predicted change on background by default. Overlapping motion/background labels fail explicitly.

`filterFirArtifacts(signal, references, intervals, model, options)` applies that frozen, serializable `ArtifactFirModel` without test-recording adaptation. The model stores logical channel order, physical tap spacing, fit-only reference scales and signed coefficients. Native input rates may differ; taps use past-only zero-order hold on shared-clock timestamps. Band-limit references before alignment. Interval/context, clock/channel, work-budget and missing-data rules remain explicit. Predicted-component RMS above 80% of recorded RMS or residual RMS below 10% leaves a gap by default (`excessive-removal`). These broad checks can reject gross collapse; they cannot guarantee preservation of every pulse. Raw samples and unmarked output values remain unchanged. CPU work scales with samples × channels × taps, without a GPU/runtime download. Higher-rate callers can use a worker; the empirical tool already does.

```js
import { fitArtifactFirModel, filterFirArtifacts, createAdaptiveArtifactFilter } from 'dynamic-signal-filter';
const fit = fitArtifactFirModel(ppgCalibration, [axCalibration, ayCalibration, azCalibration], labels, {
  labels: ['Motion'], backgroundLabels: ['Background'], sampleRateHz: 50,
  taps: 9, receivedThroughTimeMs: calibrationArrival,
});
if (fit.model) {
  const result = filterFirArtifacts(ppgWindow, [axWindow, ayWindow, azWindow], confirmedIntervals, fit.model, {
    labels: ['Motion'], contextSamples: 25, maxInterpolationMs: 10000,
    receivedThroughTimeMs: arrival,
  });
}
// Alternative for a caller-managed, aligned streaming pipeline:
const adaptive = createAdaptiveArtifactFilter({ referenceCount: 3, taps: 9, stepSize: .05 });
// Reuse xyz. Explicitly authorize updates only in appropriate calibration data.
const residual = adaptive.step(ppgSample, xyz, updateApproved);
```

The recorded-data page defaults to **Signed multiaxis FIR (validated)** and shows x/y/z alongside the selected magnitude/scalar reference. It freezes weights for replay and lists both acceptance tests. The current heuristic `s1_walk` examples yield five fit/three validation episodes; validation reduction is approximately −0.1%, and background predicted change is 41.3% (limit25%). The model is therefore **not enabled**. Updated `docs/empirical-ppg-benchmark.json` retains 72 bounded real-data windows with no invented recovery score. Synthetic tests separately verify signed delayed mixtures, retained independent physiological pulses, no test-time weight changes, gap/future fencing and rejection when references carry physiology or validation coupling changes. This extends the software model; successful real PPG cleanup is still unestablished for these examples.

### Review the artifact examples before training

In the recorded-data test choose **Review artifact samples**, or **Review** beside an individual Motion label. It pauses replay, switches to that example's recording if necessary and shows the exact saved interval with surrounding recorded PPG, motion and ECG context. Only the selected saved range is highlighted during review; start/end labels distinguish it from detector proposals. The three plots share time bounds. Suggested versus manually labeled provenance, sample counts, current inclusion and individual review status are shown.

- **Keep & next** records `reviewStatus: 'kept'` and advances to another unreviewed example.
- **Toss & next** removes the example from training and advances. **Undo last label change** restores the label and its review view.
- **Previous / Next** inspect without making a decision. **Back to stream** restores the earlier recording/playhead, still paused.
- **Train only with kept artifact examples** excludes unreviewed Motion labels from both classifier fitting and manual cleanup eligibility; background/other event examples remain. Without that switch, the explicitly accepted suggestions still train while awaiting individual review. Review itself never changes a label.

Kept status and the inclusion setting persist locally and in label exports/imports. Toss/keep and the inclusion switch participate in Undo for the current page session. The original PPG arrays, ECG annotations and example input values never become cleaned training targets. Removing the last usable positive example explicitly clears the worker model, preventing stale detections. Recording arrays are cached in the worker; review/refinement sends labels rather than retransmitting unchanged recordings. Plot instances and GPU contexts are reused during replay. Browser checks exercised keep→Undo, toss→Undo and kept-only with zero kept examples, leaving all test decisions undone so the user can review the original samples.


### Recorded-tool usability and performance pass

The recorded page now leads with **Play recording** and **Review samples**, with Undo beside the recording selector. Selecting a recording loads it directly. With no artifact examples, **Prepare examples** creates the suggested set and opens review in one action. Review uses Keep/Toss/Skip; Play returns from review and starts playback in one click. Finishing the queue returns to the recording. Labels still update learning automatically. Channel/model choices, validation diagnostics, manual time jumping, saved-label browsing and dataset provenance remain available in expandable sections. The default graph shows the optical waveform and movement; ECG and individual axes are drawn only when opened. A short visible cleanup status preserves rejected-calibration information without repeated technical paragraphs. Existing sample decisions, thresholds and cleanup algorithms are unchanged.

The worker now delegates to a single-owner `createEmpiricalPpgSession`, separating transport from computation. A bounded one-entry scan cache keys model/source revision, recording, received timestamp, matching method and threshold. Cleanup has a separate interval/clock/channel/method key. Changing only the visible range or opening axes reuses both; changing cleanup reuses classification. Loading/resetting/retraining invalidates both. Returned arrays are owned visible-range slices and transfer to the browser without detaching cached state. The default 30-second view omits hidden axes while the worker still processes all required references over its bounded 60-second analysis window. No native sensor rate or classifier recipe is reduced.

The page also caches the training configuration using the examples that actually affect learning. Marking a previously included sample Kept does not refit an identical classifier; tossing it or changing kept-only eligibility does. Keep/Toss now avoids an intermediate analysis of the old review view before showing the next sample. Registered source arrays stay in the worker. Plot instances retain their contexts; unchanged dimensions avoid resizing, and ordinary data updates avoid redundant explicit scale redraws. Hidden reference plots and collapsed result rows skip rendering. Dataset views are cached locally.

Playback separates model checks (up to twice per second) from cheaper display-only arrival previews, paced by measured drawing cost. New arrivals appear as recorded data; only estimates already computed at matching prior timestamps can appear green. The preview never extrapolates cleaned values or adds labels. Pausing completes analysis at the stopped playhead. Hidden tabs pause instead of continuing simulation work. Display-only changes during an in-flight request coalesce into a later refresh rather than overlapping worker operations.

Run `node scripts/benchmark-empirical-performance.mjs` to reproduce `docs/empirical-performance.json`. Across twenty real-recording checkpoints on this laptop, normal uncached session analysis took approximately24.15ms median; a cached display-only view took0.035ms median. The latter excludes plotting, structured-clone/transfer timing, loading and preprocessing, and is not the speed of inference on new samples. The former full60-second/all-axis payload was198,049 bytes; the default30-second view with extra axes collapsed is63,025 bytes, a68.18% reduction. All twenty view-only checks reuse inference and preserve identical detector outputs. Focused tests cover native-grid alignment, independent ownership after buffer transfer, clock-aware cache invalidation, no stale detections after reset, and past-only display estimates.
