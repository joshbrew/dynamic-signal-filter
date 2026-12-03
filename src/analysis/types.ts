import type { SignalBlock } from '../processing/block.js';
import type { FilterSpec } from '../processing/filters.js';
export interface AnalysisRecording {
  id: string;
  /** Analysis/annotation clock. Other device clocks require an explicit affine mapping. */
  clockId: string;
  streams: readonly SignalBlock[];
  /** Logical roles let two devices/sessions have different stream and native channel names. */
  channels: Readonly<Record<string, { streamId: string; key: string }>>;
  clockMappings?: Readonly<Record<string, { offsetMs: number; scale: number }>>;
}
export interface EventAnnotation {
  id: string; recordingId: string; clockId: string; startTimeMs: number; endTimeMs: number; label: string;
  /** Negative/background examples participate in training but are never emitted as events. */
  background?: boolean;
  channelKeys: readonly string[];
  origin: 'human' | 'starter';
}
export interface AnalysisRecipe {
  channelKeys: readonly string[];
  analysisRateHz: number;
  /** Required physical passband; rejects lower-rate sources that cannot support it. */
  lowpassHz: number;
  /** Default 'missing' leaves filter edges invalid. 'extend' holds the endpoint value
   * beyond a segment boundary for filtering, useful for provisional live windows.
   * This does not supply actual future readings; results may change as readings arrive.
   */
  resamplingEdge?: 'missing' | 'extend';
  detrend?: 'constant' | 'linear' | 'none';
  filters?: Readonly<Record<string, readonly FilterSpec[]>>;
}
export interface AlignedRecording {
  recordingId: string; clockId: string; startTimeMs: number; endTimeMs: number; sampleRateHz: number;
  channels: { key: string; unit: string; values: Float64Array; nativeRatesHz: readonly number[] }[];
}
export interface EventClass {
  label: string; background: boolean; exampleCount: number; durationMs: number;
  /** Quantile coverage of observed durations, with a modest search margin around the median. */
  durationCandidatesMs: readonly number[];
  prototypes: { count: number; channels: Float64Array[] }[];
  featureMean: Float64Array;
}
export interface EventModel {
  version: 1; id: string; recipe: AnalysisRecipe; units: readonly string[];
  /** All human/starter examples are used. No annotation-count truncation. */
  annotationCount: number; trainingRecordingIds: readonly string[];
  classes: EventClass[]; featureMean: Float64Array; featureScale: Float64Array;
}
export interface TrainEventOptions extends AnalysisRecipe {
  id?: string;
  /** Bounded multi-prototype aggregation; more examples improve these prototypes without linear scan cost. */
  prototypesPerLabel?: number;
  /** Duration search budget per label, default 25, range 3..65. Wider duration ranges need denser coverage. */
  durationCandidatesPerLabel?: number;
  maxAlignedSamples?: number;
  maxModelSamples?: number;
}
export interface DetectedEvent {
  recordingId: string; clockId: string; modelId: string; label: string;
  startTimeMs: number; endTimeMs: number;
  /** Similarity, not a calibrated probability or diagnostic confidence. */
  score: number;
  channelKeys: readonly string[];
}
export interface ScanEventOptions {
  method?: 'template' | 'features'; threshold?: number; minMargin?: number;
  durationScales?: readonly number[]; refractoryMs?: number; stepMs?: number;
  /** Same-label proposals sharing more than this fraction of their shorter interval are duplicates.
   * Default .5; 1 disables interval suppression. Different event labels may still overlap.
   */
  maxOverlapFraction?: number;
  /** Allow simultaneous positive classes (e.g. physiology plus motion). Each still
   * competes with background examples. Default false compares all classes.
   */
  allowConcurrentLabels?: boolean;
  maxAlignedSamples?: number;
}
export interface EventScan {
  recordingId: string; modelId: string; method: 'template' | 'features';
  events: DetectedEvent[];
  /** Each score refers to a window START. NaN means an incomplete/invalid window, not background. */
  startTimeMs: number; sampleRateHz: number; score: Float64Array;
  invalidWindows: number; scannedWindows: number; elapsedMs: number;
}
