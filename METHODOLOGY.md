# Actual detection and filtering methods

This project performs supervised matching of labeled signal intervals, followed by optional artifact filtering. Detection and reconstruction are separate operations.

The detector is **multi-duration normalized cross-correlation** (`template`) or **standardized nearest-centroid classification** (`features`). Cleanup is masking, interpolation, scalar reference subtraction or an NLMS-trained signed FIR filter.

## Step by step

### 1. Mark examples

Each label supplies a name, a start and end time, and a type. `event` means find it, `artifact` means find it and optionally clean it, and `background` means learn this as a pattern to ignore.

### 2. Train the detector with `fit(recording, labels)`

The detector selects the channels in `recipe.channelKeys`, maps their clocks, and puts them on the common `analysisRateHz` grid. It applies `lowpassHz`, then your detrending and extra filter settings. Missing readings stay missing.

It extracts each labeled interval and saves:

- **Shapes:** subtract each example's mean, normalize its size, and keep a few representative shapes per label. Similar examples are averaged together.
- **Lengths:** keep a bounded set of short-to-long window lengths based on the labeled durations.
- **Features:** measure amplitude, changes and frequency content. Save a mean feature vector per label and scales learned from all labeled examples.

Training prepares both shapes and features. `scan.method` chooses which one is used to find matches.

### 3. Train cleanup, if configured

This is a separate part of `fit()`. It uses the native signal and reference readings, not the detector's resampled/preprocessed arrays. Preprocess those native inputs yourself if the cleanup model needs it.

- `mask` and `interpolate` need no learned subtraction weights.
- `reference` estimates one positive multiplier from at least three consistent, isolated artifact examples. At each example it compares the reference with signal changes above a line joining the surrounding edges. The median accepted multiplier is saved.
- `fir` learns signed weights for current/past samples from one or more reference channels. **NLMS** updates the weights on the fitting examples. Separate artifact examples and quiet sections check the result. Failed checks leave no accepted FIR filter.

Known event/artifact overlaps are excluded from artifact-only cleanup training. An event label does not supply a replacement waveform.

### 4. Compare new windows with `process()` or `push()`

Apply the same detector preprocessing as training, then slide several window lengths across the received data. Choose one comparison:

| Setting | Comparison |
| --- | --- |
| `scan: { method: 'template' }` (default) | Stretch/compress each saved shape to the candidate length. **NCC** compares its shape with the new window after removing offset and normalizing size. Average scores across active channels; keep the best shape/length score for each label at each start time. |
| `scan: { method: 'features' }` | Measure each window's amplitude, changes and frequency content. Scale the differences using training values, then calculate the distance to each label's saved feature average. A smaller distance gives a higher score. |

The template path rescales the whole shape evenly. A two-second example might be tried as a shorter or longer shape. It does not independently stretch the rise, peak and fall.

### 5. Turn scores into intervals

Apply `threshold` and `minMargin`, select peaks in the match scores, and suppress duplicate same-label intervals. Background classes compete with matches but are not returned. The selected window supplies the match's start and end; its score measures similarity, not probability.

The generic pipeline allows simultaneous event and artifact labels. The BPM demo adds its own raw rise checks, movement checks and boundary adjustments. Those are app rules, outside the generic classifier.

### 6. Tag or clean

`mode: 'tag'` returns matches without filtered output. `mode: 'filter'` also applies cleanup to artifact intervals:

| Cleanup setting | Operation on a matched artifact |
| --- | --- |
| `mask` | Put `NaN` in that section and mark it unavailable. |
| `interpolate` | Join clean context on either side with a straight line, within the allowed gap length. |
| `reference` | Choose a bounded time offset and subtract the reference's deviation times the saved multiplier. The multiplier is not fitted again. |
| `fir` | Multiply current/past reference-axis readings by the saved weights, add them, and subtract that estimate. The weights are not fitted again. |

Original readings are kept. Missing context, missing references, rejected calibration or failed cleanup guards leave gaps or waiting sections.

### 7. Repeat on the live stream

`push()` adds new chunks to a bounded history and repeats steps 4–6. It uses only received readings. Matches can be added to earlier times or change boundaries when more context arrives. `read()` calls `push()` for each chunk and awaits your result callback. Neither call trains on its predictions.

`export()` saves the shapes, feature averages/scales, lengths, settings and accepted cleanup weights. Loading that JSON skips training and starts with empty live history.

### What runs DTW, WGSL and ONNX?

- **DTW:** only a direct call to the exported `dtwDistance()` function runs dynamic time warping. It aligns parts of two sequences at different speeds and returns their distance. No `fit`, `process`, `push` or demo step calls it. There is no `scan.method: 'dtw'` option.
- **WGSL:** the optional WebGPU matcher calculates NCC scores in step 4. The matching rule stays the same.
- **ONNX:** the optional exported graph calculates the feature-centroid scores in step 4. It does not run labeling, window selection or artifact cleanup. The portable pipeline does not load ONNX Runtime automatically.

For example, this calls DTW directly on two single-channel sequences:

```js
import { dtwDistance } from 'dynamic-signal-filter';

const a = Float64Array.of(0, 1, 3, 1, 0);
const b = Float64Array.of(0, 1, 2, 3, 2, 1, 0);
const comparison = dtwDistance([a], [b], { radiusSamples: 3 });
console.log(comparison.distance); // lower means closer under this distance
```

This returns a comparison only. It does not register a label or add DTW to the detector. Normalize channels first if their units or scales should carry equal weight.

## What each page runs

| Page | Detector | Cleanup |
| --- | --- | --- |
| BPM/movement simulator | Multi-duration NCC; additional raw-data rise and movement checks | Optional scalar reference subtraction with fixed gain and bounded lag search; or interpolation/masking |
| Recorded PPG | Standardized feature-centroid scores by default; NCC selectable | Signed multiaxis FIR fitted with NLMS when calibration passes; otherwise artifact gaps |
| Guided simulation | NCC plus the simulator's signal/movement checks | Scalar reference subtraction when accepted |
| Guided recorded PPG | Feature-centroid scores | Signed multiaxis FIR when accepted |
| Advanced multirate lab | Explicit NCC or feature-centroid selection | No artifact reconstruction on this page |

The generic pipeline does not silently apply the BPM demo's rules. `scan.method` selects detection; `cleanup.method` selects artifact handling. Normal streaming does not refit either model.

## Training from labels

Training uses only the supplied recordings and explicit event, artifact and background intervals. Background classes compete with positive classes but are not emitted as events. Channels use explicit role bindings, clocks, physical units and configured detector preprocessing; gaps invalidate affected windows.

For each class, training stores a bounded set of waveform prototypes, one mean feature vector, and duration candidates. Feature scales are fitted across labeled training windows.

Waveform prototypes use incremental similarity-based aggregation. This is not a neural network or converged k-means optimization. Every supplied example contributes, but examples may be averaged into the same prototype. Feature mode has one centroid per class even if waveform mode has multiple prototypes.

Source: [model.ts](src/analysis/model.ts), [recording.ts](src/analysis/recording.ts).

## Waveform detector: normalized cross-correlation

With `scan.method: 'template'`, the scanner slides learned shapes over received data at several candidate durations.

For an active channel:

```text
NCC(x, t) = sum((x - mean(x)) * (t - mean(t)))
            / sqrt(sum((x - mean(x))²) * sum((t - mean(t))²))
```

The scanner averages scores across active template channels and keeps the best score across a class's prototypes and candidate durations. Threshold/class-margin checks, peak selection and same-label overlap suppression determine emitted intervals. Similarity is not a calibrated probability.

Duration candidates come from observed labeled lengths and nearby scales, with bounded geometric coverage across a wider observed range. Templates are resampled to those lengths. This is **global duration scaling**, not DTW's nonlinear within-event time alignment. Coverage and resolution are finite.

Centering and energy normalization reduce sensitivity to constant offset and overall positive amplitude scale. A strong shape match alone therefore does not establish a meaningful physiological rise. The BPM demo adds separately disclosed rise thresholds and accelerometer corroboration using raw data.

CPU implementations use direct or FFT-accelerated correlation. The optional WGSL matcher executes correlation on WebGPU; it is a compute backend, not another learning method.

Source: [scanner.ts](src/analysis/scanner.ts), [spectrum.ts](src/processing/spectrum.ts), [webgpu.ts](src/analysis/webgpu.ts).

## Feature detector: standardized nearest-centroid scores

With `scan.method: 'features'`, each candidate window becomes 11 numerical features per channel: mean, standard deviation, RMS, peak-to-peak, line length per second, derivative RMS, zero crossings per second, spectral centroid, and three power fractions from Welch spectra. Current power-band boundaries are 4 and 12 Hz; their usefulness depends on the signal, rate and passband.

For window features `f`, class mean `mu_c` and training-derived scale `s`:

```text
distance_c = sqrt(mean(((f - mu_c) / s)²))
score_c    = 1 / (1 + distance_c)
```

This is scaled Euclidean distance to a class centroid. It is not a covariance/Mahalanobis classifier, XGBoost, a random forest or a neural network. The score transformation does not make it a probability. A single centroid can represent a multimodal class poorly; more labels do not guarantee improvement.

Multiple candidate durations and the scanner's threshold/comparison/overlap rules still apply. Physical-time features are computed separately from template phase normalization, preserving their physical frequency interpretation.

ONNX export represents this feature-centroid computation and fitted scaling using standard tensor operations. ONNX Runtime executes that graph; it does not change the classifier or include the complete artifact-cleanup pipeline.

Source: [features.ts](src/analysis/features.ts), [model.ts](src/analysis/model.ts), [onnx.ts](src/analysis/onnx.ts).

## Artifact cleanup methods

Artifact labels select intervals where cleanup may operate. Event templates are never pasted into the output to synthesize a desired event. Explicit event/artifact overlaps are excluded from artifact-only calibration; unknown physiological overlap can still contaminate examples.

| Method | Actual operation | Assumption |
| --- | --- | --- |
| `mask` | Return NaN and an unavailable mask for selected samples | Missing data are preferable to an unsupported estimate |
| `interpolate` | Join clean context across a short interval with a straight line | The application accepts interpolation, including its inability to recover a hidden peak |
| `reference` | Subtract a scaled, lagged reference deviation | Approximately additive, consistent positive scalar coupling |
| `fir` | Subtract a signed weighted sum of present/past reference-axis samples | A calibrated finite lagged linear relationship transfers to new data |

Scalar calibration fits positive least-squares gains on isolated artifact episodes, estimating their unwanted component relative to an interpolated edge baseline. Accepted gains are combined by their median; at least three consistent usable episodes are required by default. During application the saved gain stays fixed, while bounded lag selection still depends on the received interval. This is not continuous gain adaptation.

Signed FIR calibration uses **normalized least mean squares (NLMS)** updates on approved artifact episodes, fit-only reference scaling, separate artifact-validation episodes and background checks. Conceptually, for reference axes/taps `r`:

```text
predicted component = dot(weights, r)
residual            = calibration target - predicted component
weight update       ∝ stepSize * residual * r / (epsilon + dot(r, r))
```

The implementation also applies configured leakage on update steps. Its calibration target is inferred from the contaminated signal and edge context, not a supplied clean physiological waveform. Acceptance uses surrogate residual/background checks, not clean-waveform accuracy.

Normal pipeline inference uses fixed coefficients. The lower-level `createAdaptiveArtifactFilter` allows explicitly enabled online updates, defaulting to updates off; using it is a separate application choice. Native FIR application uses past-only reference sampling and the saved physical tap spacing.

Both subtraction methods can remove genuine physiology that correlates with the reference. Missing context, rejected calibration and excessive removal remain explicit as pending/masked regions. A preserved-looking peak is not proof of reconstruction.

Source: [artifact-subtraction.ts](src/analysis/artifact-subtraction.ts), [artifact-fir.ts](src/analysis/artifact-fir.ts), [artifacts.ts](src/analysis/artifacts.ts).

## DTW's exact scope

`dtwDistance` implements banded multichannel dynamic time warping with two-row storage. Optional recency weighting is an explicitly chosen exponential policy, not a claimed reproduction of the linked time-weighting paper.

It is an exported distance utility. Neither scanner method invokes it, and the demos do not use it for boundaries. Integrating it into candidate scoring would require an explicit scanner change, work bounds and evaluation. Its presence does not mean the current application uses DTW.

Source: [dtw.ts](src/analysis/dtw.ts), [scanner.ts](src/analysis/scanner.ts).

## Streaming, saved state and evidence

Streaming repeats the selected detector on bounded received windows; it is not another learning algorithm. Centered preprocessing stays within received data. Boundary proposals can change as more context arrives. Saved JSON contains actual prototypes, feature means/scales, durations and accepted scalar/FIR coefficients; normal processing leaves weights unchanged. Application-specific movement/alert rules are configured separately.

The synthetic cases test a deliberately constructed signal family, including assumed additive coupling. That is useful numerical/workflow evidence, not real wrist-PPG recovery validation. The recorded PPG fixture has no clean optical target or expert artifact truth, and its suggested motion examples currently fail cleanup checks.

Assess generalization on independent participant/session data. Report false positives, misses and reviewed boundary errors, and disclose masked/excluded samples alongside any paired waveform error. Similarity, lower residual energy and smoother output are insufficient on their own.

[Implementation recipes](SIGNAL-RECIPES.md) · [Pipeline contract](SIGNAL-PIPELINE.md)
