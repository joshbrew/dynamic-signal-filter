import { filterLabeledArtifacts, type ArtifactSignal, type ArtifactInterval, type ArtifactFilterOptions, type ArtifactFilterResult } from './artifacts.js';

export interface AdaptiveArtifactOptions {
  referenceCount: number; taps?: number;
  /** Normalized LMS update, 0 < stepSize < 2; default .05. */
  stepSize?: number;
  /** Multiplicative weight retention on UPDATE steps only, default .99999. */
  leakage?: number; epsilon?: number;
  weights?: ArrayLike<number>;
}
/** Allocation-free per sample multichannel normalized LMS. All inputs must be
 * AC-coupled and already aligned on the same regular sampling grid. Coefficients
 * are channel-major: channel0 current..past, channel1 current..past, etc.
 * `step` returns the residual BEFORE any adaptation. Updates default OFF; enabling
 * adaptation in signal/reference-correlated physiology can erase that physiology.
 * Gaps clear history and return NaN; weights survive. reset(true) clears weights too.
 */
export function createAdaptiveArtifactFilter(options: AdaptiveArtifactOptions) {
  const channels = options.referenceCount, taps = options.taps ?? 9, mu = options.stepSize ?? .05, leakage = options.leakage ?? .99999, epsilon = options.epsilon ?? 1e-8;
  if (!Number.isInteger(channels) || channels < 1 || channels > 8 || !Number.isInteger(taps) || taps < 1 || taps > 64 || channels * taps > 256 || !Number.isFinite(mu) || mu <= 0 || mu >= 2 || !Number.isFinite(leakage) || leakage <= 0 || leakage > 1 || !Number.isFinite(epsilon) || epsilon <= 0) throw Error('Invalid adaptive artifact options');
  const weights = new Float64Array(channels * taps), history = new Float64Array(weights.length);
  if (options.weights) { if (options.weights.length !== weights.length || Array.from(options.weights).some(x => !Number.isFinite(x))) throw Error('Invalid adaptive weights');weights.set(options.weights); }
  let head = 0, seen = 0, updates = 0, prediction = NaN;
  return {
    step(value: number, references: ArrayLike<number>, adapt = false): number {
      if (references.length !== channels) throw Error('Reference dimension changed');
      let finite = Number.isFinite(value);for (let c = 0; c < channels; c++) if (!Number.isFinite(references[c])) finite = false;
      if (!finite) { history.fill(0);head = seen = 0;prediction = NaN;return NaN; }
      for (let c = 0; c < channels; c++) history[c * taps + head] = references[c];
      prediction = 0;let energy = epsilon;
      for (let c = 0; c < channels; c++) for (let k = 0; k < taps; k++) { const x = history[c * taps + (head - k + taps) % taps];prediction += weights[c * taps + k] * x;energy += x * x; }
      const residual = value - prediction;
      if (adapt && seen + 1 >= taps) {
        const scale = mu * residual / energy;
        for (let c = 0; c < channels; c++) for (let k = 0; k < taps; k++) weights[c * taps + k] = leakage * weights[c * taps + k] + scale * history[c * taps + (head - k + taps) % taps];
        updates++;
      }
      head = (head + 1) % taps;seen++;
      return seen >= taps && Number.isFinite(residual) ? residual : NaN;
    },
    get prediction() { return prediction; }, get updates() { return updates; },
    snapshot: () => weights.slice(),
    reset(clearWeights = false) { history.fill(0);head = seen = 0;prediction = NaN;if (clearWeights) { weights.fill(0);updates = 0; } },
  };
}

export interface ArtifactFirModel {
  version: 1; kind: 'signed-reference-fir'; signalChannel: string;
  referenceChannels: string[]; referenceScales: number[];
  labels: string[]; sampleRateHz: number; taps: number; coefficients: number[];
  trainingEpisodes: number; validationEpisodes: number;
}
export interface ArtifactFirCalibrationOptions {
  labels: readonly string[]; backgroundLabels?: readonly string[];
  /** References must be pre-bandlimited. Default minimum native rate, <=250 Hz. */
  sampleRateHz?: number; taps?: number; epochs?: number; stepSize?: number;
  /** Proxy criterion: improvement predicting the contaminated signal, NOT clean recovery. Default .05. */
  minimumValidationReduction?: number;
  /** Predicted component RMS / recorded RMS on background examples; default .25. */
  maximumBackgroundChangeRatio?: number;
  receivedThroughTimeMs?: number;
}
export interface ArtifactFirCalibration {
  model: ArtifactFirModel | null;
  reason: 'accepted' | 'insufficient-episodes' | 'insufficient-data' | 'failed-validation' | 'background-distortion';
  trainingEpisodes: number; validationEpisodes: number; trainingSamples: number;
  validationReduction: number | null; backgroundChangeRatio: number | null;
}
function validateSignals(signal: ArtifactSignal, references: readonly ArtifactSignal[], through?: number) {
  if (!references.length || references.length > 8 || new Set(references.map(r => r.channelKey)).size !== references.length) throw Error('Invalid FIR reference channels');
  for (const s of [signal, ...references]) {
    if (s.recordingId !== signal.recordingId || s.clockId !== signal.clockId) throw Error('FIR references need a shared recording and clock');
    if (!Number.isFinite(s.sampleRateHz) || s.sampleRateHz <= 0 || !Number.isFinite(s.startTimeMs) || !Number.isInteger(s.values.length) || s.values.length < 1 || s.values.length > 1048576) throw Error('Invalid FIR signal or sample budget');
  }
  const arrival = through ?? Math.min(...[signal, ...references].map(s => s.startTimeMs + (s.values.length - 1) * 1000 / s.sampleRateHz));
  if (!Number.isFinite(arrival)) throw Error('Invalid FIR arrival boundary');return arrival;
}
/** Past-only zero-order hold. No right/future reference sample is consulted. */
function past(s: ArtifactSignal, time: number, through: number) {
  const i = Math.floor((time - s.startTimeMs) * s.sampleRateHz / 1000 + 1e-7);
  return time > through + 1e-7 || i < 0 || i >= s.values.length ? NaN : s.values[i];
}
function selected(signal: ArtifactSignal, intervals: readonly ArtifactInterval[], labels: readonly string[], through: number) {
  if (intervals.length > 16384) throw Error('FIR interval budget exceeded');
  const rows = intervals.filter(e => e.recordingId === signal.recordingId && e.clockId === signal.clockId && e.channelKeys.includes(signal.channelKey) && labels.includes(e.label)).sort((a, b) => a.startTimeMs - b.startTimeMs);
  const merged: ArtifactInterval[] = [];
  for (const e of rows) {
    if (!Number.isFinite(e.startTimeMs) || !Number.isFinite(e.endTimeMs) || e.endTimeMs <= e.startTimeMs) throw Error('Invalid FIR interval');
    if (e.endTimeMs > through || e.startTimeMs < signal.startTimeMs) continue;
    const previous = merged.at(-1);
    if (previous && e.startTimeMs <= previous.endTimeMs) previous.endTimeMs = Math.max(previous.endTimeMs, e.endTimeMs);
    else merged.push({ ...e });
  }
  return merged;
}

/** Fit signed lagged coupling with explicit episode-level validation. Last third of
 * nonoverlapping motion episodes is NEVER adapted on; at least 4 train +2 validation
 * episodes and 2 background episodes are required. Coefficients remain frozen after
 * validation. Only caller-approved labels drive adaptation; no ECG/clean target API.
 * Validation reduction measures reference predictability, not artifact truth.
 */
export function fitArtifactFirModel(signal: ArtifactSignal, references: readonly ArtifactSignal[], intervals: readonly ArtifactInterval[], options: ArtifactFirCalibrationOptions): ArtifactFirCalibration {
  const through = validateSignals(signal, references, options.receivedThroughTimeMs), rate = options.sampleRateHz ?? Math.min(signal.sampleRateHz, ...references.map(r => r.sampleRateHz));
  const taps = options.taps ?? 9, epochs = options.epochs ?? 6, minimum = options.minimumValidationReduction ?? .05, backgroundLimit = options.maximumBackgroundChangeRatio ?? .25;
  if (!Number.isFinite(rate) || rate < 1 || rate > 250 || rate > Math.min(signal.sampleRateHz, ...references.map(r => r.sampleRateHz)) || !Number.isInteger(epochs) || epochs < 1 || epochs > 32 || !Number.isFinite(minimum) || minimum < 0 || minimum >= 1 || !Number.isFinite(backgroundLimit) || backgroundLimit < 0 || backgroundLimit > 1) throw Error('Invalid FIR calibration options');
  // Validate dimensions before any episode allocations.
  createAdaptiveArtifactFilter({ referenceCount: references.length, taps, stepSize: options.stepSize });
  const episodes = selected(signal, intervals, options.labels, through), background = selected(signal, intervals, options.backgroundLabels ?? [], through);
  const validationCount = Math.max(2, Math.ceil(episodes.length / 3)), split = episodes.length - validationCount;
  const result: ArtifactFirCalibration = { model: null, reason: 'insufficient-episodes', trainingEpisodes: Math.max(0, split), validationEpisodes: Math.min(episodes.length, validationCount), trainingSamples: 0, validationReduction: null, backgroundChangeRatio: null };
  if (split < 4 || background.length < 2) return result;
  // No background/validation label may overlap a fitted motion interval.
  if (background.some(b => episodes.some(e => b.startTimeMs < e.endTimeMs && b.endTimeMs > e.startTimeMs))) throw Error('FIR motion and background labels overlap');
  const dt = 1000 / rate, train = episodes.slice(0, split), validation = episodes.slice(split);
  const count = [...episodes, ...background].reduce((s, e) => s + Math.ceil((e.endTimeMs - e.startTimeMs) / dt), 0);
  if (count * references.length * taps * epochs > 16000000) throw Error('FIR calibration work budget exceeded');
  const scales = references.map(r => {
    let energy = 0, n = 0;for (const e of train) for (let t = e.startTimeMs; t < e.endTimeMs; t += dt) { const x = past(r, t, through);if (Number.isFinite(x)) { energy += x * x;n++; } }
    return n ? Math.sqrt(energy / n) : 0;
  });
  if (scales.some(s => !Number.isFinite(s) || s < 1e-10)) { result.reason = 'insufficient-data';return result; }
  const filter = createAdaptiveArtifactFilter({ referenceCount: references.length, taps, stepSize: options.stepSize }), vector = new Float64Array(references.length);
  function visit(e: ArtifactInterval, adapt: boolean) {
    filter.reset();let rawEnergy = 0, residualEnergy = 0, predictionEnergy = 0, n = 0;
    // The warm-up buffer is entirely inside this episode to avoid train/validation leakage.
    for (let i = 0, t = e.startTimeMs; t < e.endTimeMs - 1e-7; i++, t = e.startTimeMs + i * dt) {
      references.forEach((r, c) => { vector[c] = past(r, t, through) / scales[c]; });
      const y = past(signal, t, through), residual = filter.step(y, vector, adapt);
      if (i < taps - 1 || !Number.isFinite(residual)) continue;
      rawEnergy += y * y;residualEnergy += residual * residual;predictionEnergy += filter.prediction ** 2;n++;
    }
    return { rawEnergy, residualEnergy, predictionEnergy, n };
  }
  for (let epoch = 0; epoch < epochs; epoch++) for (const e of train) { const v = visit(e, true);if (epoch === 0) result.trainingSamples += v.n; }
  if (result.trainingSamples < 10 * references.length * taps) { result.reason = 'insufficient-data';return result; }
  let rawEnergy = 0, residualEnergy = 0, valid = 0;
  for (const e of validation) { const v = visit(e, false);rawEnergy += v.rawEnergy;residualEnergy += v.residualEnergy;valid += v.n; }
  if (!valid || !Number.isFinite(rawEnergy) || !Number.isFinite(residualEnergy) || rawEnergy < 1e-12) { result.reason = 'insufficient-data';return result; }
  result.validationReduction = 1 - residualEnergy / rawEnergy;
  let backgroundRaw = 0, backgroundPrediction = 0, backgroundSamples = 0;
  for (const e of background) { const v = visit(e, false);backgroundRaw += v.rawEnergy;backgroundPrediction += v.predictionEnergy;backgroundSamples += v.n; }
  result.backgroundChangeRatio = backgroundSamples && backgroundRaw > 1e-12 ? Math.sqrt(backgroundPrediction / backgroundRaw) : null;
  if (result.validationReduction < minimum) { result.reason = 'failed-validation';return result; }
  if (result.backgroundChangeRatio === null || !Number.isFinite(result.backgroundChangeRatio) || result.backgroundChangeRatio > backgroundLimit) { result.reason = 'background-distortion';return result; }
  result.reason = 'accepted';result.model = { version: 1, kind: 'signed-reference-fir', signalChannel: signal.channelKey, referenceChannels: references.map(r => r.channelKey), referenceScales: scales, labels: [...options.labels], sampleRateHz: rate, taps, coefficients: Array.from(filter.snapshot()), trainingEpisodes: split, validationEpisodes: validation.length };
  return result;
}

/** Apply a frozen multiaxis FIR only inside approved artifact intervals. Does not
 * adapt on the test recording. Reference histories use past-only native timestamps;
 * the model tap spacing stays physical when signal/reference rates differ. Missing
 * references, incomplete context and excessive predicted removal leave explicit gaps.
 * AC-couple/band-limit inputs first, with the same units/placement as calibration.
 */
export function filterFirArtifacts(signal: ArtifactSignal, references: readonly ArtifactSignal[], intervals: readonly ArtifactInterval[], model: ArtifactFirModel, options: Omit<ArtifactFilterOptions, 'method'> & { maximumChangeRatio?: number; minimumResidualRatio?: number }): ArtifactFilterResult {
  const through = validateSignals(signal, references, options.receivedThroughTimeMs), maximum = options.maximumChangeRatio ?? .8, minimum = options.minimumResidualRatio ?? .1;
  if (model.version !== 1 || model.kind !== 'signed-reference-fir' || model.signalChannel !== signal.channelKey || model.referenceChannels.length !== references.length || model.referenceChannels.some((key, c) => key !== references[c].channelKey) || model.referenceScales.length !== references.length || model.referenceScales.some(s => !Number.isFinite(s) || s <= 0) || !Number.isFinite(model.sampleRateHz) || model.sampleRateHz < 1 || model.sampleRateHz > Math.min(signal.sampleRateHz, ...references.map(r => r.sampleRateHz)) || !Number.isFinite(maximum) || maximum <= 0 || maximum > 2 || !Number.isFinite(minimum) || minimum < 0 || minimum > 1) throw Error('Invalid FIR model, rates or removal limits');
  createAdaptiveArtifactFilter({ referenceCount: references.length, taps: model.taps, weights: model.coefficients });
  if (model.coefficients.length !== model.taps * references.length || !Array.isArray(model.labels)) throw Error('Invalid FIR coefficient dimensions');
  const result = filterLabeledArtifacts(signal, intervals, { ...options, method: 'interpolate', receivedThroughTimeMs: through }), dt = 1000 / model.sampleRateHz;
  let work = 0;
  for (const replacement of result.replacements) {
    if (replacement.status !== 'estimated') continue;
    const begin = Math.round((replacement.startTimeMs - signal.startTimeMs) * signal.sampleRateHz / 1000), end = Math.round((replacement.endTimeMs - signal.startTimeMs) * signal.sampleRateHz / 1000);
    work += (end - begin) * model.coefficients.length;if (work > 16000000) throw Error('FIR filtering work budget exceeded');
    let rawEnergy = 0, predictedEnergy = 0, residualEnergy = 0, usable = replacement.labels.every(l => model.labels.includes(l));
    const residuals = new Float64Array(end - begin);
    for (let i = begin; usable && i < end; i++) {
      const t = signal.startTimeMs + i * 1000 / signal.sampleRateHz;let prediction = 0;
      for (let c = 0; usable && c < references.length; c++) for (let k = 0; k < model.taps; k++) { const x = past(references[c], t - k * dt, through) / model.referenceScales[c];if (!Number.isFinite(x)) { usable = false;break; }prediction += model.coefficients[c * model.taps + k] * x; }
      const raw = signal.values[i], residual = raw - prediction;
      if (!Number.isFinite(residual)) usable = false;
      residuals[i - begin] = residual;rawEnergy += raw * raw;predictedEnergy += prediction * prediction;residualEnergy += residual * residual;
    }
    if (!usable || !Number.isFinite(rawEnergy + predictedEnergy + residualEnergy) || rawEnergy < 1e-12 || Math.sqrt(predictedEnergy / rawEnergy) > maximum || Math.sqrt(residualEnergy / rawEnergy) < minimum) {
      result.values.fill(NaN, begin, end);result.mask.fill(1, begin, end);replacement.status = 'masked';replacement.reason = usable ? 'excessive-removal' : 'missing-reference';continue;
    }
    result.values.set(residuals, begin);replacement.referenceMethod = 'signed-fir';
  }
  return result;
}
