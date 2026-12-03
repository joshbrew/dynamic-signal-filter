import type { AnalysisRecording, DetectedEvent, EventAnnotation, EventClass, EventModel, EventScan, ScanEventOptions, TrainEventOptions } from './types.js';
import type { ArtifactFilterOptions, ArtifactFilterResult, ArtifactSignal } from './artifacts.js';
import type { ArtifactReferenceModel, ArtifactReferenceCalibrationOptions } from './artifact-subtraction.js';
import type { ArtifactFirCalibration, ArtifactFirModel, ArtifactFirCalibrationOptions } from './artifact-fir.js';

export type SignalLabelType = 'event' | 'artifact' | 'background';
/** Label times are in the recording's analysis clock. No prediction is accepted implicitly. */
export interface SignalLabel {
  /** Optional for a single fit recording; required when fitting several recordings. */
  recordingId?: string;
  startTimeMs: number; endTimeMs: number; label: string; type: SignalLabelType;
}
export interface SignalMatch extends DetectedEvent { type: 'event' | 'artifact' }
export interface PipelineSignal extends ArtifactSignal { unit: string; values: Float64Array }
export interface PipelineCleanupOptions {
  /** Native logical role to return/filter. Defaults to the first detector role. */
  signalChannel: string;
  /** Mask never invents readings. Interpolation and reference methods return estimates. */
  method: 'mask' | 'interpolate' | 'reference' | 'fir';
  /** One role for scalar reference, one to eight signed axes for FIR. */
  referenceChannels?: readonly string[];
  /** Required when fitting multiple recordings; coefficients are not mixed between devices. */
  calibrationRecordingId?: string;
  reference?: Omit<ArtifactReferenceCalibrationOptions, 'labels' | 'receivedThroughTimeMs'>;
  fir?: Omit<ArtifactFirCalibrationOptions, 'labels' | 'backgroundLabels' | 'receivedThroughTimeMs'>;
  application?: Pick<ArtifactFilterOptions, 'contextSamples' | 'maxInterpolationMs'>;
}
export interface PipelineCalibration {
  status: 'not-configured' | 'ready' | 'unavailable';
  reason: string;
  excludedEventOverlaps: number;
  /** Validation energy/background checks are proxies, not reconstruction accuracy. */
  fir?: Omit<ArtifactFirCalibration, 'model'>;
}
export interface PreparedPipelineCleanup {
  options: PipelineCleanupOptions;
  units: Record<string, string>;
  referenceModel?: ArtifactReferenceModel;
  firModel?: ArtifactFirModel;
  calibration: PipelineCalibration;
}
export type PortableEventModel = Omit<EventModel, 'featureMean' | 'featureScale' | 'classes'> & {
  featureMean: number[]; featureScale: number[];
  classes: (Omit<EventClass, 'featureMean' | 'prototypes'> & { featureMean: number[]; prototypes: { count: number; channels: number[][] }[] })[];
};
/** JSON-safe fitted state. Contains prototypes/scales and accepted filter coefficients;
 * no source arrays, runtime objects or live filter history. Import starts a fresh stream.
 */
export interface PreparedSignalPipeline {
  version: 1; kind: 'signal-pipeline';
  detector: PortableEventModel;
  labelTypes: Record<string, SignalLabelType>;
  labels: SignalLabel[];
  fitOptions: TrainEventOptions;
  scan: ScanEventOptions;
  historyMs: number;
  cleanup?: PreparedPipelineCleanup;
}
export interface PipelineConfiguration {
  recipe: TrainEventOptions;
  scan?: ScanEventOptions;
  cleanup?: PipelineCleanupOptions;
  /** Rolling sample retention, default max(60 seconds, twice the longest learned window +2s). */
  historyMs?: number;
}
export type SignalPipelineOptions = PipelineConfiguration | { prepared: PreparedSignalPipeline };
export interface PipelineEvaluation {
  /** Independently reviewed test intervals. Only evaluated; never fitted or applied as cleanup masks. */
  labels?: readonly SignalLabel[];
  /** Known clean measurements/simulation truth. Units and timestamps must match;
   * missing or noncoincident samples are excluded from BOTH waveform error scores.
   */
  clean?: ArtifactSignal & { unit: string };
}
export interface PipelineRunOptions {
  /** Default tag: leave all readings untouched. Filter affects artifact classes only. */
  mode?: 'tag' | 'filter';
  /** Crop before scanning/filtering; no sample later than this boundary is accessible. */
  receivedThroughTimeMs?: number;
  evaluation?: PipelineEvaluation;
  /** Optional per-run sensitivity/backend-independent scanner settings; never refits weights. */
  scan?: ScanEventOptions;
  /** Return the native score trace for an advanced inspection view. Omitted by default. */
  includeScan?: boolean;
  /** Reviewed intervals or domain-refined matches. Skips classification, never trains.
   * Identity, clock and label type must agree with this recording and fitted label set.
   */
  matches?: readonly SignalMatch[];
  /** Switch presentation/cleanup without refitting. Unavailable fitted methods leave gaps. */
  cleanupMethod?: PipelineCleanupOptions['method'];
}
export interface PipelineMetrics {
  analysisMs: number; bufferedSamples: number; scannedWindows: number; invalidWindows: number;
  /** ID-level provenance only; false does not prove participant/dataset independence. */
  usedForTraining: boolean;
  /** True when the caller supplied intervals instead of running the classifier. */
  usedSuppliedMatches: boolean;
  detection: { available: false; reason: 'no-reviewed-truth' } | { available: true; evaluatedTruth: number; excludedTruth: number; truePositives: number; falsePositives: number; falseNegatives: number; precision: number; recall: number };
  waveform: { available: false; reason: 'no-clean-reference' } | { available: true; pairedSamples: number; excludedSamples: number; rawRmse: number | null; outputRmse: number | null };
}
export interface PipelineResult {
  status: 'warming' | 'ready';
  recordingId: string; window: { startTimeMs: number; endTimeMs: number } | null;
  /** Complete replacement snapshot for this window. Boundaries can change as more readings arrive. */
  matches: SignalMatch[];
  scan?: EventScan;
  raw: PipelineSignal | null;
  /** Null in tag mode. Masks distinguish original(0), unavailable(1), estimated(2). */
  output: ArtifactFilterResult | null;
  cleanup: PipelineCalibration;
  metrics: PipelineMetrics;
}
export interface SignalPipeline {
  /** Fits only these explicitly supplied recordings/labels. No automatic test-time adaptation. */
  fit(recordings: AnalysisRecording | readonly AnalysisRecording[], labels: readonly SignalLabel[]): Promise<PipelineCalibration>;
  /** Stateless window/recording analysis. Use push for rolling chunks. */
  process(recording: AnalysisRecording, options?: PipelineRunOptions): Promise<PipelineResult>;
  /** Append canonical chunks, retain bounded history, then analyze the received window.
   * A recording/clock/binding/acquisition change requires resetStream(). Gaps remain NaN.
   */
  push(chunk: AnalysisRecording, options?: PipelineRunOptions): Promise<PipelineResult>;
  /** Backpressure-aware convenience: await each result callback before reading the next chunk. */
  read(source: AsyncIterable<AnalysisRecording> | Iterable<AnalysisRecording>, onResult: (result: PipelineResult) => void | Promise<void>, options?: PipelineRunOptions & { signal?: AbortSignal }): Promise<void>;
  /** Fresh JSON-safe weights/settings. Save with JSON.stringify; source recordings are not embedded. */
  export(): Promise<PreparedSignalPipeline>;
  /** Drop streaming samples while keeping fitted weights. */
  resetStream(): Promise<void>;
  close(): void;
}
export type CanonicalPipelineLabel = EventAnnotation & { type: SignalLabelType };
