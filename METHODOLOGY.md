# Actual detection and filtering methods

This project performs supervised matching of labeled signal intervals, followed by optional artifact filtering. Detection and reconstruction are separate operations.

The detector is **multi-duration normalized cross-correlation** (`template`) or **standardized nearest-centroid classification** (`features`). Cleanup is masking, interpolation, scalar reference subtraction or an NLMS-trained signed FIR filter.

**DTW** means dynamic time warping. A DTW utility is included, but the current scanner and demos do not call it. Calling the current detector a DTW classifier would be inaccurate.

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
