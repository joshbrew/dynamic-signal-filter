import { trainEventModel } from './model.js';
import { scanEventModel } from './scanner.js';
import { evaluateEvents } from './simulator.js';
import { filterLabeledArtifacts } from './artifacts.js';
import { fitArtifactReferenceModel, filterReferenceArtifacts } from './artifact-subtraction.js';
import { fitArtifactFirModel, filterFirArtifacts } from './artifact-fir.js';
import {
  pipelineLabels,
  pipelineSignal,
  pipelineWindow,
  portableDetector,
  restoreDetector,
  sampleBudget,
} from './signal-pipeline-data.js';
import { createPipelineStream } from './signal-pipeline-stream.js';
import type { AnalysisRecording, EventModel } from './types.js';
import type {
  PipelineCalibration,
  PipelineConfiguration,
  PipelineResult,
  PipelineRunOptions,
  SignalMatch,
  PreparedSignalPipeline,
  SignalLabel,
  SignalPipeline,
  SignalPipelineOptions,
} from './signal-pipeline-types.js';
export type * from './signal-pipeline-types.js';

function configuration(config: PipelineConfiguration) {
  const recipe = config.recipe,
    cleanup = config.cleanup;
  if (
    !recipe ||
    !Array.isArray(recipe.channelKeys) ||
    !recipe.channelKeys.length ||
    recipe.channelKeys.length > 32 ||
    new Set(recipe.channelKeys).size !== recipe.channelKeys.length ||
    recipe.channelKeys.some((k) => typeof k !== 'string' || !k) ||
    !Number.isFinite(recipe.analysisRateHz) ||
    recipe.analysisRateHz <= 0 ||
    !Number.isFinite(recipe.lowpassHz) ||
    recipe.lowpassHz <= 0 ||
    recipe.lowpassHz > 0.45 * recipe.analysisRateHz
  )
    throw Error('Supply explicit channel roles, analysis rate and supported passband');
  if (
    config.historyMs !== undefined &&
    (!Number.isFinite(config.historyMs) || config.historyMs < 1 || config.historyMs > 86400000)
  )
    throw Error('Invalid pipeline history');
  if (
    recipe.maxModelSamples !== undefined &&
    (!Number.isSafeInteger(recipe.maxModelSamples) ||
      recipe.maxModelSamples < 1 ||
      recipe.maxModelSamples > 2 * sampleBudget)
  )
    throw Error('Pipeline model budget must be within 1..2097152 samples');
  if (
    cleanup &&
    (!cleanup.signalChannel ||
      !['mask', 'interpolate', 'reference', 'fir'].includes(cleanup.method) ||
      (cleanup.referenceChannels &&
        (new Set(cleanup.referenceChannels).size !== cleanup.referenceChannels.length ||
          cleanup.referenceChannels.includes(cleanup.signalChannel))) ||
      (cleanup.method === 'reference' && cleanup.referenceChannels?.length !== 1) ||
      (cleanup.method === 'fir' &&
        (!cleanup.referenceChannels?.length || cleanup.referenceChannels.length > 8)))
  )
    throw Error('Invalid cleanup method/reference roles');
}
const emptyCalibration = (): PipelineCalibration => ({
  status: 'not-configured',
  reason: 'tag-only',
  excludedEventOverlaps: 0,
});
const overlap = (
  a: { recordingId: string; clockId: string; startTimeMs: number; endTimeMs: number },
  b: typeof a,
) =>
  a.recordingId === b.recordingId &&
  a.clockId === b.clockId &&
  a.startTimeMs < b.endTimeMs &&
  a.endTimeMs > b.startTimeMs;
function validatePrepared(state: PreparedSignalPipeline, model: EventModel) {
  if (
    !Number.isFinite(state.historyMs) ||
    state.historyMs <
      Math.max(...model.classes.flatMap((c) => [...c.durationCandidatesMs])) + 1000 ||
    state.historyMs > 86400000 ||
    !Array.isArray(state.labels) ||
    state.labels.length > 16384 ||
    !state.scan ||
    typeof state.scan !== 'object'
  )
    throw Error('Invalid prepared pipeline settings');
  const recipeKey = (r: PipelineConfiguration['recipe']) =>
    JSON.stringify([
      r.channelKeys,
      r.analysisRateHz,
      r.lowpassHz,
      r.detrend,
      r.resamplingEdge,
      r.filters,
    ]);
  if (recipeKey(state.fitOptions) !== recipeKey(model.recipe))
    throw Error('Prepared fitting and detector recipes differ');
  const cleanup = state.cleanup;
  if (!cleanup) return;
  if (
    !cleanup.calibration ||
    !['ready', 'unavailable'].includes(cleanup.calibration.status) ||
    typeof cleanup.calibration.reason !== 'string' ||
    !Number.isSafeInteger(cleanup.calibration.excludedEventOverlaps) ||
    cleanup.calibration.excludedEventOverlaps < 0 ||
    [cleanup.options.signalChannel, ...(cleanup.options.referenceChannels || [])].some(
      (k) => typeof cleanup.units[k] !== 'string' || !cleanup.units[k],
    )
  )
    throw Error('Invalid prepared calibration metadata');
  const ref = cleanup.referenceModel,
    fir = cleanup.firModel;
  if (
    ref &&
    (cleanup.options.method !== 'reference' ||
      ref.version !== 1 ||
      ref.signalChannel !== cleanup.options.signalChannel ||
      ref.referenceChannel !== cleanup.options.referenceChannels?.[0] ||
      !Number.isFinite(ref.gain) ||
      ref.gain <= 0 ||
      !Number.isSafeInteger(ref.calibrationEpisodes) ||
      ref.calibrationEpisodes < 3 ||
      !Number.isFinite(ref.maxLagMs) ||
      ref.maxLagMs < 0 ||
      ref.maxLagMs > 10000 ||
      !Array.isArray(ref.labels) ||
      ref.labels.some((k) => state.labelTypes[k] !== 'artifact'))
  )
    throw Error('Invalid prepared reference weights');
  if (
    fir &&
    (cleanup.options.method !== 'fir' ||
      fir.version !== 1 ||
      fir.kind !== 'signed-reference-fir' ||
      fir.signalChannel !== cleanup.options.signalChannel ||
      JSON.stringify(fir.referenceChannels) !== JSON.stringify(cleanup.options.referenceChannels) ||
      !Number.isSafeInteger(fir.taps) ||
      fir.taps < 1 ||
      fir.taps > 64 ||
      !Number.isFinite(fir.sampleRateHz) ||
      fir.sampleRateHz < 1 ||
      fir.sampleRateHz > 250 ||
      fir.referenceScales.length !== fir.referenceChannels.length ||
      fir.referenceScales.some((x) => !Number.isFinite(x) || x <= 0) ||
      fir.coefficients.length !== fir.taps * fir.referenceChannels.length ||
      fir.coefficients.length > 256 ||
      fir.coefficients.some((x) => !Number.isFinite(x)) ||
      fir.labels.some((k) => state.labelTypes[k] !== 'artifact'))
  )
    throw Error('Invalid prepared FIR weights');
  if (
    ((ref || fir) && cleanup.calibration.status !== 'ready') ||
    (cleanup.calibration.status === 'ready' &&
      ((cleanup.options.method === 'reference' && !ref) ||
        (cleanup.options.method === 'fir' && !fir)))
  )
    throw Error('Prepared calibration status and coefficients disagree');
}

/** Portable, bounded label → fit → tag/filter pipeline. Uses the existing classifier
 * and reference filters; imports no GPU, ONNX, device or server runtime. For background
 * computation use the same handle from analysis/browser or analysis/node.
 */
export function createSignalPipeline(options: SignalPipelineOptions): SignalPipeline {
  let prepared: PreparedSignalPipeline | undefined, detector: EventModel | undefined;
  let config: PipelineConfiguration;
  if ('prepared' in options) {
    detector = restoreDetector(options.prepared);
    prepared = structuredClone(options.prepared);
    config = {
      recipe: prepared.fitOptions,
      scan: prepared.scan,
      cleanup: prepared.cleanup?.options,
      historyMs: prepared.historyMs,
    };
  } else config = structuredClone(options);
  configuration(config);
  if (prepared) validatePrepared(prepared, detector!);
  let stream: ReturnType<typeof createPipelineStream> | undefined,
    busy = false,
    closed = false;
  const check = () => {
    if (closed) throw Error('Signal pipeline is closed');
  };
  const owned = async <T>(action: () => T | Promise<T>): Promise<T> => {
    check();
    if (busy) throw Error('Signal pipeline busy; await the current operation');
    busy = true;
    try {
      const result = await action();
      check();
      return result;
    } finally {
      busy = false;
    }
  };
  const roles = () => [
    ...new Set([
      ...config.recipe.channelKeys,
      config.cleanup?.signalChannel || config.recipe.channelKeys[0],
      ...(config.cleanup?.referenceChannels || []),
    ]),
  ];
  function requirePrepared() {
    if (!prepared || !detector) throw Error('Fit labels or load a prepared pipeline first');
    return prepared;
  }
  const throughOf = (r: AnalysisRecording) =>
    Math.max(
      -Infinity,
      ...r.streams.map((b) => {
        const mapping =
          b.clockId === r.clockId ? { offsetMs: 0, scale: 1 } : r.clockMappings?.[b.clockId];
        if (!mapping) throw Error('Missing clock mapping');
        return (
          mapping.offsetMs +
          mapping.scale *
            (b.startTimeMs + ((b.channels[0].values.length - 1) * 1000) / b.sampleRateHz)
        );
      }),
    );
  async function process(
    input: AnalysisRecording,
    run: PipelineRunOptions = {},
  ): Promise<PipelineResult> {
    const state = requirePrepared(),
      started = performance.now(),
      mode = run.mode ?? 'tag';
    if (
      !['tag', 'filter'].includes(mode) ||
      (run.receivedThroughTimeMs !== undefined && !Number.isFinite(run.receivedThroughTimeMs))
    )
      throw Error('Invalid pipeline mode or received boundary');
    if (mode === 'filter' && !state.cleanup)
      throw Error('Configure a cleanup method before using filter mode');
    const recording = pipelineWindow(input, -Infinity, run.receivedThroughTimeMs ?? Infinity),
      through = throughOf(recording);
    const result: PipelineResult = {
      status: 'warming',
      recordingId: recording.id,
      window: null,
      matches: [],
      raw: null,
      output: null,
      cleanup: structuredClone(state.cleanup?.calibration || emptyCalibration()),
      metrics: {
        analysisMs: 0,
        bufferedSamples: recording.streams.reduce(
          (n, b) => n + b.channels.reduce((m, c) => m + c.values.length, 0),
          0,
        ),
        scannedWindows: 0,
        invalidWindows: 0,
        usedForTraining: detector!.trainingRecordingIds.includes(recording.id),
        usedSuppliedMatches: run.matches !== undefined,
        detection: { available: false, reason: 'no-reviewed-truth' },
        waveform: { available: false, reason: 'no-clean-reference' },
      },
    };
    if (
      !recording.streams.length ||
      [
        ...config.recipe.channelKeys,
        state.cleanup?.options.signalChannel || config.recipe.channelKeys[0],
      ].some(
        (key) =>
          !recording.streams.some(
            (b) =>
              b.streamId === recording.channels[key]?.streamId &&
              b.channels.some((c) => c.key === recording.channels[key]?.key),
          ),
      )
    ) {
      result.metrics.analysisMs = performance.now() - started;
      return result;
    }
    const raw = pipelineSignal(
      recording,
      state.cleanup?.options.signalChannel || config.recipe.channelKeys[0],
    );
    result.raw = raw;
    result.window = {
      startTimeMs: raw.startTimeMs,
      endTimeMs: raw.startTimeMs + (raw.values.length * 1000) / raw.sampleRateHz,
    };
    if (state.cleanup && state.cleanup.units[raw.channelKey] !== raw.unit)
      throw Error('Signal units differ from the prepared cleanup');
    // Very short received windows cannot yet contain any valid classification window.
    const signals = config.recipe.channelKeys.map((key) =>
      key === raw.channelKey ? raw : pipelineSignal(recording, key),
    );
    const overlapStart = Math.max(...signals.map((s) => s.startTimeMs));
    const overlapEnd = Math.min(
      ...signals.map((s) => s.startTimeMs + (s.values.length * 1000) / s.sampleRateHz),
    );
    if (((overlapEnd - overlapStart) * config.recipe.analysisRateHz) / 1000 >= 8) {
      const scan =
        run.matches === undefined
          ? await scanEventModel(detector!, recording, {
              allowConcurrentLabels: true,
              ...state.scan,
              ...run.scan,
            })
          : undefined;
      if (scan) {
        result.matches = scan.events.map((e) => ({
          ...e,
          type: state.labelTypes[e.label] as 'event' | 'artifact',
        }));
        result.status = scan.score.some(Number.isFinite) ? 'ready' : 'warming';
        result.metrics.scannedWindows = scan.scannedWindows;
        result.metrics.invalidWindows = scan.invalidWindows;
        if (run.includeScan) result.scan = scan;
      }
    }
    if (run.matches !== undefined) {
      if (!Array.isArray(run.matches) || run.matches.length > 16384)
        throw Error('Invalid supplied match list');
      result.matches = run.matches
        .map((e: SignalMatch) => {
          if (
            e.recordingId !== recording.id ||
            e.clockId !== recording.clockId ||
            !['event', 'artifact'].includes(e.type) ||
            state.labelTypes[e.label] !== e.type ||
            !Number.isFinite(e.startTimeMs) ||
            !Number.isFinite(e.endTimeMs) ||
            e.endTimeMs <= e.startTimeMs ||
            !Number.isFinite(e.score) ||
            e.score < 0 ||
            e.score > 1 ||
            typeof e.modelId !== 'string' ||
            !Array.isArray(e.channelKeys) ||
            e.channelKeys.some((k) => !recording.channels[k])
          )
            throw Error(
              'Supplied match identity, interval or label type differs from the prepared pipeline',
            );
          return structuredClone(e);
        })
        .filter((e) => e.endTimeMs > raw.startTimeMs && e.startTimeMs <= through);
      result.status = 'ready';
    }
    if (
      run.cleanupMethod !== undefined &&
      !['mask', 'interpolate', 'reference', 'fir'].includes(run.cleanupMethod)
    )
      throw Error('Invalid cleanup override');
    if (mode === 'filter') {
      const cleanup = state.cleanup!,
        labels = Object.keys(state.labelTypes).filter((k) => state.labelTypes[k] === 'artifact'),
        intervals = result.matches.filter((e) => e.type === 'artifact');
      const method = run.cleanupMethod ?? cleanup.options.method;
      const referenceLimit = ['reference', 'fir'].includes(method)
        ? Math.max(
            2000,
            ...detector!.classes
              .filter((c) => labels.includes(c.label))
              .flatMap((c) => [...c.durationCandidatesMs]),
          )
        : 2000;
      const apply = {
        maxInterpolationMs: referenceLimit,
        ...cleanup.options.application,
        labels,
        receivedThroughTimeMs: through,
      };
      let references: ReturnType<typeof pipelineSignal>[] = [],
        missingReference = false;
      if (
        (method === 'reference' && cleanup.referenceModel) ||
        (method === 'fir' && cleanup.firModel)
      )
        for (const key of cleanup.options.referenceChannels || []) {
          const binding = recording.channels[key];
          if (
            !binding ||
            !recording.streams.some(
              (b) =>
                b.streamId === binding.streamId && b.channels.some((c) => c.key === binding.key),
            )
          ) {
            missingReference = true;
            break;
          }
          const reference = pipelineSignal(recording, key);
          if (reference.unit !== cleanup.units[key])
            throw Error('Reference units differ from the prepared cleanup');
          references.push(reference);
        }
      if (missingReference)
        result.cleanup = { ...result.cleanup, status: 'unavailable', reason: 'missing-reference' };
      if (!missingReference && method === 'reference' && cleanup.referenceModel)
        result.output = filterReferenceArtifacts(
          raw,
          references[0],
          intervals,
          cleanup.referenceModel,
          apply,
        );
      else if (!missingReference && method === 'fir' && cleanup.firModel)
        result.output = filterFirArtifacts(raw, references, intervals, cleanup.firModel, apply);
      else
        result.output = filterLabeledArtifacts(raw, intervals, {
          ...apply,
          method: method === 'interpolate' ? 'interpolate' : 'mask',
        });
      if (
        (method === 'reference' && !cleanup.referenceModel) ||
        (method === 'fir' && !cleanup.firModel)
      )
        result.cleanup = {
          ...result.cleanup,
          status: 'unavailable',
          reason: 'method-not-prepared',
        };
      if (missingReference)
        for (const r of result.output.replacements) r.reason = 'missing-reference';
    }
    if (run.evaluation?.labels !== undefined) {
      const allTruth = run.evaluation.labels.length
        ? pipelineLabels([recording], run.evaluation.labels, config.recipe.channelKeys).filter(
            (a) => !a.background,
          )
        : [];
      const truth = allTruth.filter(
        (a) => a.startTimeMs >= overlapStart && a.endTimeMs <= overlapEnd,
      );
      const keyed = <T extends { label: string; type: string }>(a: T) => ({
        ...a,
        label: JSON.stringify([a.type, a.label]),
      });
      result.metrics.detection = {
        available: true,
        evaluatedTruth: truth.length,
        excludedTruth: allTruth.length - truth.length,
        ...evaluateEvents(result.matches.map(keyed), truth.map(keyed)),
      };
    }
    const clean = run.evaluation?.clean;
    if (clean) {
      if (
        clean.recordingId !== raw.recordingId ||
        clean.clockId !== raw.clockId ||
        clean.channelKey !== raw.channelKey ||
        clean.unit !== raw.unit ||
        !Number.isFinite(clean.startTimeMs) ||
        !Number.isFinite(clean.sampleRateHz) ||
        clean.sampleRateHz <= 0 ||
        !Number.isSafeInteger(clean.values.length) ||
        clean.values.length < 1 ||
        clean.values.length > sampleBudget
      )
        throw Error('Clean evaluation reference identity, units or grid is invalid');
      let n = 0,
        rawError = 0,
        outputError = 0;
      for (let i = 0; i < raw.values.length; i++) {
        const t = raw.startTimeMs + (i * 1000) / raw.sampleRateHz,
          position = ((t - clean.startTimeMs) * clean.sampleRateHz) / 1000,
          j = Math.round(position),
          target = clean.values[j],
          y = result.output?.values[i] ?? raw.values[i];
        if (
          Math.abs(position - j) > 1e-5 ||
          !Number.isFinite(target) ||
          !Number.isFinite(raw.values[i]) ||
          !Number.isFinite(y)
        )
          continue;
        rawError += (raw.values[i] - target) ** 2;
        outputError += (y - target) ** 2;
        n++;
      }
      result.metrics.waveform = {
        available: true,
        pairedSamples: n,
        excludedSamples: raw.values.length - n,
        rawRmse: n ? Math.sqrt(rawError / n) : null,
        outputRmse: result.output && n ? Math.sqrt(outputError / n) : null,
      };
    }
    result.metrics.analysisMs = performance.now() - started;
    return result;
  }
  const api: SignalPipeline = {
    fit(recordings, labels) {
      return owned(() => {
        const sources = Array.isArray(recordings) ? recordings : [recordings as AnalysisRecording];
        if (!sources.length || sources.length > 128) throw Error('Supply 1..128 fit recordings');
        const ownedSources = sources.map((r) => pipelineWindow(r)),
          channelKeys = [
            ...new Set([
              ...config.recipe.channelKeys,
              ...(config.cleanup ? [config.cleanup.signalChannel] : []),
            ]),
          ],
          rows = pipelineLabels(ownedSources, labels, channelKeys);
        if (
          ownedSources.reduce(
            (n, r) =>
              n +
              r.streams.reduce(
                (m, b) => m + b.channels.reduce((k, c) => k + c.values.length, 0),
                0,
              ),
            0,
          ) >
          8 * sampleBudget
        )
          throw Error('Pipeline training sample budget exceeded');
        const model = trainEventModel(ownedSources, rows, config.recipe),
          next: PreparedSignalPipeline = {
            version: 1,
            kind: 'signal-pipeline',
            detector: portableDetector(model),
            fitOptions: structuredClone(config.recipe),
            labelTypes: Object.fromEntries(rows.map((a) => [a.label, a.type])),
            labels: rows.map((a) => ({
              recordingId: a.recordingId,
              startTimeMs: a.startTimeMs,
              endTimeMs: a.endTimeMs,
              label: a.label,
              type: a.type,
            })),
            scan: structuredClone(config.scan || {}),
            historyMs:
              config.historyMs ??
              Math.max(
                60000,
                2000 + 2 * Math.max(...model.classes.flatMap((c) => [...c.durationCandidatesMs])),
              ),
          };
        if (
          next.historyMs <
          Math.max(...model.classes.flatMap((c) => [...c.durationCandidatesMs])) + 1000
        )
          throw Error('History is too short for the learned event windows and context');
        if (config.cleanup) {
          const options = config.cleanup,
            source = options.calibrationRecordingId
              ? ownedSources.find((r) => r.id === options.calibrationRecordingId)
              : ownedSources.length === 1
                ? ownedSources[0]
                : undefined;
          if (!source) throw Error('Choose a calibrationRecordingId when fitting multiple sources');
          const signal = pipelineSignal(source, options.signalChannel),
            references = (options.referenceChannels || []).map((key) =>
              pipelineSignal(source, key),
            ),
            calibration: PipelineCalibration = {
              status: 'ready',
              reason: options.method,
              excludedEventOverlaps: 0,
            };
          const genuine = rows.filter((a) => a.type === 'event'),
            isolated = rows.filter(
              (a) => a.type !== 'artifact' || !genuine.some((b) => overlap(a, b)),
            );
          calibration.excludedEventOverlaps = rows.filter(
            (a) => a.recordingId === source.id && a.type === 'artifact' && !isolated.includes(a),
          ).length;
          const artifactLabels = Object.keys(next.labelTypes).filter(
              (k) => next.labelTypes[k] === 'artifact',
            ),
            backgroundLabels = Object.keys(next.labelTypes).filter(
              (k) => next.labelTypes[k] === 'background',
            );
          next.cleanup = {
            options: structuredClone(options),
            units: Object.fromEntries([signal, ...references].map((s) => [s.channelKey, s.unit])),
            calibration,
          };
          if (options.method === 'reference') {
            const fit = fitArtifactReferenceModel(signal, references[0], isolated, {
              ...options.reference,
              labels: artifactLabels,
            });
            if (fit) next.cleanup.referenceModel = fit;
            else {
              calibration.status = 'unavailable';
              calibration.reason = 'insufficient-consistent-isolated-examples';
            }
          }
          if (options.method === 'fir') {
            const { model: fit, ...diagnostics } = fitArtifactFirModel(
              signal,
              references,
              isolated,
              { ...options.fir, labels: artifactLabels, backgroundLabels },
            );
            calibration.fir = diagnostics;
            calibration.reason = diagnostics.reason;
            if (fit) next.cleanup.firModel = fit;
            else calibration.status = 'unavailable';
          }
        }
        validatePrepared(next, model);
        prepared = next;
        detector = model;
        stream = undefined;
        return structuredClone(next.cleanup?.calibration || emptyCalibration());
      });
    },
    process(recording, options) {
      return owned(() => process(recording, options));
    },
    push(chunk, options) {
      return owned(() => {
        const state = requirePrepared();
        if (
          (options?.receivedThroughTimeMs !== undefined &&
            !Number.isFinite(options.receivedThroughTimeMs)) ||
          (options?.mode !== undefined && !['tag', 'filter'].includes(options.mode))
        )
          throw Error('Invalid stream boundary or mode');
        stream ||= createPipelineStream(roles(), state.historyMs);
        return process(stream.push(chunk, options?.receivedThroughTimeMs), options);
      });
    },
    async read(source, onResult, options = {}) {
      for await (const chunk of source) {
        if (options.signal?.aborted) break;
        await onResult(await api.push(chunk, options));
      }
    },
    export() {
      return owned(() => JSON.parse(JSON.stringify(requirePrepared())) as PreparedSignalPipeline);
    },
    resetStream() {
      return owned(() => {
        stream?.clear();
      });
    },
    close() {
      closed = true;
      stream?.clear();
      stream = undefined;
      prepared = undefined;
      detector = undefined;
    },
  };
  return api;
}
