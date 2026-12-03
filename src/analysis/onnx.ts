import type { EventModel } from './types.js';
import type { EventFeatureClassifier } from './scanner.js';
import { eventFeatureNames } from './features.js';

// A writer for ONE standard ONNX graph. It is not a general protobuf implementation.
const concat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));let at = 0;for (const p of parts) { out.set(p, at);at += p.length; }return out; };
function vint(n: number) { const out: number[] = [];do { const b = n % 128;n = Math.floor(n / 128);out.push(b | (n ? 128 : 0)); } while (n);return Uint8Array.from(out); }
const num = (key: number, n: number) => concat(vint(key * 8), vint(n));
const bytes = (key: number, data: Uint8Array) => concat(vint(key * 8 + 2), vint(data.length), data);
const text = (key: number, value: string) => bytes(key, new TextEncoder().encode(value));
function tensor(name: string, dims: number[], values: ArrayLike<number>, int64 = false) {
  if (values.length !== dims.reduce((a, b) => a * b, 1)) throw new Error('ONNX tensor dimensions differ');
  const raw = new Uint8Array(values.length * (int64 ? 8 : 4)), view = new DataView(raw.buffer);
  for (let i = 0; i < values.length; i++) { if (!Number.isFinite(values[i]) || (!int64 && !Number.isFinite(Math.fround(values[i])))) throw new Error('Nonfinite or overflowing ONNX weight');if (int64) view.setBigInt64(i * 8, BigInt(values[i]), true);else view.setFloat32(i * 4, values[i], true); }
  return concat(...dims.map(d => num(1, d)), num(2, int64 ? 7 : 1), text(8, name), bytes(9, raw));
}
function value(name: string, dims: (number | string)[]) {
  const shape = concat(...dims.map(d => bytes(1, typeof d === 'number' ? num(1, d) : text(2, d))));
  return concat(text(1, name), bytes(2, bytes(1, concat(num(1, 1), bytes(2, shape)))));
}
function node(op: string, input: string[], output: string, attributes: Uint8Array[] = []) {
  return concat(...input.map(i => text(1, i)), text(2, output), text(3, output), text(4, op), ...attributes.map(a => bytes(5, a)));
}
export interface OnnxEventMetadata { version: 1; inputName: 'features'; outputName: 'scores'; featureNames: string[]; labels: string[]; model: EventModel; }
/** Read the embedded recipe, units, labels and learned durations from an exported .onnx.
 * Bounded protobuf field traversal only; this does not execute or validate arbitrary model graphs.
 */
export function readEventOnnxMetadata(modelBytes: Uint8Array): OnnxEventMetadata {
  if (!modelBytes.length || modelBytes.length > 64 * 1024 * 1024) throw new Error('Invalid ONNX file size');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function fields(data: Uint8Array, visit: (field: number, value: Uint8Array) => void) {
    let at = 0;
    const integer = () => { let result = 0, factor = 1;for (let i = 0; i < 8 && at < data.length; i++) { const b = data[at++];result += (b & 127) * factor;if (!Number.isSafeInteger(result)) throw new Error('Oversized ONNX integer');if (!(b & 128)) return result;factor *= 128; }throw new Error('Truncated ONNX integer'); };
    while (at < data.length) {
      const tag = integer(), field = Math.floor(tag / 8), wire = tag % 8;if (!field) throw new Error('Invalid ONNX field');
      if (wire === 0) { integer();continue; }
      const length = wire === 2 ? integer() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (length < 0 || length > data.length - at) throw new Error('Truncated or unsupported ONNX field');
      if (wire === 2) visit(field, data.subarray(at, at + length));at += length;
    }
  }
  let json: string | undefined;
  fields(modelBytes, (field, value) => {
    if (field !== 14) return;let key: string | undefined, entry: Uint8Array | undefined;
    fields(value, (k, v) => { if (k === 1) key = decoder.decode(v);if (k === 2) entry = v; });
    if (key === 'health-codec.events') { if (json !== undefined || !entry || entry.length > 4 * 1024 * 1024) throw new Error('Duplicate or oversized event metadata');json = decoder.decode(entry); }
  });
  if (json === undefined) throw new Error('ONNX file has no health-codec event metadata');
  const metadata = JSON.parse(json) as OnnxEventMetadata, model = metadata.model;
  if (metadata.version !== 1 || metadata.inputName !== 'features' || metadata.outputName !== 'scores' || !Array.isArray(metadata.labels) || !metadata.labels.length || metadata.labels.length > 256 || metadata.labels.some(x => typeof x !== 'string' || !x) || new Set(metadata.labels).size !== metadata.labels.length || !Array.isArray(metadata.featureNames) || !model || model.version !== 1 || !Array.isArray(model.classes) || model.classes.length !== metadata.labels.length || !model.recipe || !Array.isArray(model.recipe.channelKeys) || !model.recipe.channelKeys.length || model.recipe.channelKeys.length > 32 || !Array.isArray(model.units) || model.units.length !== model.recipe.channelKeys.length) throw new Error('Invalid embedded event contract');
  const f = model.recipe.channelKeys.length * eventFeatureNames.length;
  if (metadata.featureNames.length !== f || metadata.featureNames.some((name, i) => name !== model.recipe.channelKeys[Math.floor(i / eventFeatureNames.length)] + '.' + eventFeatureNames[i % eventFeatureNames.length])) throw new Error('ONNX feature order differs from recipe');
  const vector = (input: unknown, positive = false) => { if (!Array.isArray(input) || input.length !== f || input.some(x => typeof x !== 'number' || !Number.isFinite(x) || (positive && x <= 0))) throw new Error('Invalid embedded feature vector');return Float64Array.from(input); };
  model.featureMean = vector(model.featureMean);model.featureScale = vector(model.featureScale, true);
  model.classes.forEach((cls, i) => {
    if (cls.label !== metadata.labels[i] || typeof cls.background !== 'boolean' || !Number.isFinite(cls.durationMs) || cls.durationMs <= 0 || !Array.isArray(cls.durationCandidatesMs) || !cls.durationCandidatesMs.length || cls.durationCandidatesMs.length > 65 || cls.durationCandidatesMs.some(x => !Number.isFinite(x) || x <= 0) || !Array.isArray(cls.prototypes) || cls.prototypes.length) throw new Error('Invalid embedded event class');
    cls.featureMean = vector(cls.featureMean);
  });
  return metadata;
}
/** Export fitted centroid-distance inference as standard ONNX IR8/opset13 tensor ops.
 * The small model needs no tree-ensemble extension or Python. Scores exactly follow the JS feature classifier
 * within float32 precision: 1/(1+sqrt(mean(((x-classMean)/trainingScale)^2))). Scores are NOT probabilities.
 */
export function exportEventOnnx(model: EventModel): { bytes: Uint8Array; metadata: OnnxEventMetadata } {
  const f = model.featureScale.length, c = model.classes.length;
  if (!f || !c || model.classes.some(cls => cls.featureMean.length !== f) || model.featureScale.some(x => !Number.isFinite(x) || x <= 0)) throw new Error('Invalid feature model');
  const centers = new Float64Array(c * f);model.classes.forEach((cls, i) => centers.set(cls.featureMean, i * f));
  const axes = concat(text(1, 'axes'), num(20, 7), num(8, 2)), keep = concat(text(1, 'keepdims'), num(20, 2), num(3, 0));
  const graph = concat(...[
    node('Unsqueeze', ['features', 'axis'], 'expanded'), node('Sub', ['expanded', 'centers'], 'difference'), node('Div', ['difference', 'scale'], 'normalized'), node('Mul', ['normalized', 'normalized'], 'squared'),
    node('ReduceMean', ['squared'], 'distanceSquared', [axes, keep]), node('Sqrt', ['distanceSquared'], 'distance'), node('Add', ['distance', 'one'], 'denominator'), node('Reciprocal', ['denominator'], 'scores'),
  ].map(n => bytes(1, n)), text(2, 'health-codec-events'),
  ...[tensor('axis', [1], [1], true), tensor('centers', [1, c, f], centers), tensor('scale', [1, 1, f], model.featureScale), tensor('one', [1], [1])].map(t => bytes(5, t)),
  bytes(11, value('features', ['batch', f])), bytes(12, value('scores', ['batch', c])));
  const portable = structuredClone(model);portable.classes.forEach(cls => { cls.prototypes = []; });
  const metadata: OnnxEventMetadata = { version: 1, inputName: 'features', outputName: 'scores', featureNames: model.recipe.channelKeys.flatMap(key => eventFeatureNames.map(name => key + '.' + name)), labels: model.classes.map(cls => cls.label), model: portable };
  const json = JSON.stringify(metadata, (_key, value) => value instanceof Float64Array ? [...value] : value);
  return { bytes: concat(num(1, 8), text(2, 'health-codec'), text(3, '0.1.0'), bytes(7, graph), bytes(8, num(2, 13)), bytes(14, concat(text(1, 'health-codec.events'), text(2, json)))), metadata };
}
/** Host-injected ORT contract: no runtime is imported or downloaded by this package. */
export interface OnnxEventRuntime {
  Tensor: new(type: 'float32', values: Float32Array, dims: readonly number[]) => unknown;
  InferenceSession: { create(model: Uint8Array, options?: Record<string, unknown>): Promise<{ run(input: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number>; dims: readonly number[] }>>; release(): Promise<void> | void }> };
}
export async function createOnnxEventClassifier(runtime: OnnxEventRuntime, modelBytes: Uint8Array, metadata: OnnxEventMetadata = readEventOnnxMetadata(modelBytes), options: Record<string, unknown> = { executionProviders: ['wasm'] }): Promise<EventFeatureClassifier> {
  if (metadata.version !== 1 || !metadata.labels.length || !metadata.featureNames.length || modelBytes.length > 64 * 1024 * 1024) throw new Error('Invalid ONNX event contract');
  const session = await runtime.InferenceSession.create(modelBytes, options);let closed = false;
  return { labels: [...metadata.labels],
    async predictBatch(features, rows, featureCount) {
      if (closed || !Number.isSafeInteger(rows) || rows < 1 || rows > 4096 || featureCount !== metadata.featureNames.length || features.length !== rows * featureCount || features.some(x => !Number.isFinite(x))) throw new Error('Invalid ONNX input or closed classifier');
      const input = Float32Array.from(features);if (input.some(x => !Number.isFinite(x))) throw new Error('ONNX input exceeds float32 range');
      const result = await session.run({ [metadata.inputName]: new runtime.Tensor('float32', input, [rows, featureCount]) });if (closed) throw new Error('Classifier closed during inference');
      const output = result[metadata.outputName];if (!output || output.dims.length !== 2 || output.dims[0] !== rows || output.dims[1] !== metadata.labels.length) throw new Error('ONNX output shape differs from labels');
      const scores = Float64Array.from(output.data);if (scores.some(x => !Number.isFinite(x) || x < 0 || x > 1)) throw new Error('Invalid ONNX scores');return scores;
    },
    async close() { if (!closed) { closed = true;await session.release(); } },
  };
}
