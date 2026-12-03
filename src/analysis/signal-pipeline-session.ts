import { createSignalPipeline } from './signal-pipeline.js';
import type { AnalysisRecording } from './types.js';
import type { PipelineRunOptions, SignalLabel, SignalPipeline, SignalPipelineOptions } from './signal-pipeline-types.js';
export type SignalPipelineCommand =
  { kind: 'create'; options: SignalPipelineOptions } |
  { kind: 'fit'; recordings: AnalysisRecording | readonly AnalysisRecording[]; labels: readonly SignalLabel[] } |
  { kind: 'process' | 'push'; recording: AnalysisRecording; options?: PipelineRunOptions } |
  { kind: 'export' | 'reset' };
export function createSignalPipelineSession() {
  let pipeline: SignalPipeline | undefined;
  return {
    async run(command: SignalPipelineCommand): Promise<unknown> {
      if (command.kind === 'create') { pipeline?.close();pipeline = createSignalPipeline(command.options);return { ready: true }; }
      if (!pipeline) throw Error('Create the signal pipeline first');
      if (command.kind === 'fit') return pipeline.fit(command.recordings, command.labels);
      if (command.kind === 'process' || command.kind === 'push') return pipeline[command.kind](command.recording, command.options);
      if (command.kind === 'export') return pipeline.export();
      if (command.kind === 'reset') { await pipeline.resetStream();return { reset: true }; }
      throw Error('Unknown signal pipeline command');
    },
    close() { pipeline?.close();pipeline = undefined; },
  };
}
/** Only fresh result arrays are transferable. Worker caches and fitted weights are untouched. */
export function pipelineResultTransfers(result: unknown): ArrayBuffer[] {
  const value = result as { scan?: { score?: Float64Array }; raw?: { values?: Float64Array }; output?: { values?: Float64Array; mask?: Uint8Array } } | undefined;
  return [...new Set([value?.scan?.score?.buffer, value?.raw?.values?.buffer, value?.output?.values?.buffer, value?.output?.mask?.buffer].filter((buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer))];
}
