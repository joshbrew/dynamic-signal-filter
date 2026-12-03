import { normalizedShape } from './model.js';
import type { TemplateMatcher } from './scanner.js';

/** Two-pass window centering avoids catastrophic float32 cancellation from DC offsets.
 * One workgroup evaluates one window; 64 lanes cooperatively reduce each selected channel.
 */
export const eventMatchWgsl = `
struct Parameters { samples: u32, length: u32, channels: u32, windows: u32, rowWidth: u32, activeCount: u32, pad0: u32, pad1: u32 }
@group(0) @binding(0) var<storage, read> source: array<f32>;
@group(0) @binding(1) var<storage, read> present: array<u32>;
@group(0) @binding(2) var<storage, read> pattern: array<f32>;
@group(0) @binding(3) var<uniform> p: Parameters;
@group(0) @binding(4) var<storage, read_write> output: array<f32>;
@group(0) @binding(5) var<storage, read> enabled: array<u32>;
var<workgroup> sums: array<f32, 64>;
var<workgroup> energies: array<f32, 64>;
var<workgroup> dots: array<f32, 64>;
var<workgroup> missing: array<u32, 64>;
fn reduce(lane: u32) {
  var stride = 32u;
  loop {
    if (lane < stride) { sums[lane] += sums[lane + stride]; energies[lane] += energies[lane + stride]; dots[lane] += dots[lane + stride]; missing[lane] += missing[lane + stride]; }
    workgroupBarrier();
    if (stride == 1u) { break; } stride /= 2u;
  }
}
@compute @workgroup_size(64)
fn matchWindow(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let window = group.x + group.y * p.rowWidth;
  if (window >= p.windows) { return; }
  var score = 0.0; var invalid = 0u;
  for (var channel = 0u; channel < p.channels; channel++) {
    var sum = 0.0;var absent = 0u;
    for (var j = lane; j < p.length; j += 64u) { let pos = channel * p.samples + window + j;sum += source[pos];absent += 1u - present[pos]; }
    sums[lane] = sum;missing[lane] = absent;energies[lane] = 0.0;dots[lane] = 0.0;
    workgroupBarrier();reduce(lane);
    let mean = sums[0] / f32(p.length);let absentTotal = missing[0];
    // Every lane must read the reduced mean before another lane overwrites scratch.
    workgroupBarrier();
    var energy = 0.0;var dot = 0.0;
    for (var j = lane; j < p.length; j += 64u) { let centered = source[channel * p.samples + window + j] - mean;energy += centered * centered;dot += centered * pattern[channel * p.length + j]; }
    energies[lane] = energy;dots[lane] = dot;sums[lane] = 0.0;missing[lane] = 0u;
    workgroupBarrier();reduce(lane);
    if (lane == 0u) { invalid += absentTotal;if (enabled[channel] != 0u && energies[0] > 1e-20) { score += clamp(dots[0] / sqrt(energies[0]), -1.0, 1.0); } }
    workgroupBarrier();
  }
  if (lane == 0u) { if (invalid != 0u || p.activeCount == 0u) { output[window] = -2.0; } else { output[window] = score / f32(p.activeCount); } }
}`;

// Structural host contracts keep GPU globals/types out of the dependency-free processing entry.
interface BufferHandle { mapAsync(mode: number): Promise<void>; getMappedRange(): ArrayBuffer; unmap(): void; destroy(): void; }
interface PassHandle { setPipeline(pipeline: PipelineHandle): void; setBindGroup(index: number, group: unknown): void; dispatchWorkgroups(x: number, y?: number): void; end(): void; }
interface PipelineHandle { getBindGroupLayout(index: number): unknown; }
interface DeviceHandle {
  limits: { maxStorageBufferBindingSize: number; maxComputeWorkgroupsPerDimension: number };
  createBuffer(options: { size: number; usage: number }): BufferHandle;
  createShaderModule(options: { code: string }): unknown;
  createComputePipelineAsync(options: { layout: 'auto'; compute: { module: unknown; entryPoint: string } }): Promise<PipelineHandle>;
  createBindGroup(options: { layout: unknown; entries: { binding: number; resource: { buffer: BufferHandle } }[] }): unknown;
  createCommandEncoder(): { beginComputePass(): PassHandle; copyBufferToBuffer(a: BufferHandle, offsetA: number, b: BufferHandle, offsetB: number, size: number): void; finish(): unknown };
  queue: { writeBuffer(buffer: BufferHandle, offset: number, data: ArrayBufferView): void; submit(commands: unknown[]): void };
  lost: Promise<unknown>; destroy(): void;
}
interface GpuHost { requestAdapter(options: { forceFallbackAdapter?: boolean; powerPreference?: 'low-power' | 'high-performance' }): Promise<{ requestDevice(): Promise<DeviceHandle> } | null>; }

/** Optional WGSL backend, usable in a browser MODULE WORKER. No GPU is acquired until this factory is called.
 * Output matches the CPU kernel's semantics within float32 tolerance, not bit-for-bit float64 equivalence.
 */
export async function createWebGpuEventMatcher(options: { forceFallbackAdapter?: boolean; powerPreference?: 'low-power' | 'high-performance' } = {}): Promise<TemplateMatcher | null> {
  const gpu = (globalThis as unknown as { navigator?: { gpu?: GpuHost } }).navigator?.gpu;if (!gpu) return null;
  const adapter = await gpu.requestAdapter({ powerPreference: 'low-power', ...options });if (!adapter) return null;
  const device = await adapter.requestDevice();let closed = false;
  const activeBuffers = new Set<BufferHandle>();void device.lost.then(() => { closed = true; });
  let pipeline: PipelineHandle;
  try { pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: device.createShaderModule({ code: eventMatchWgsl }), entryPoint: 'matchWindow' } }); }
  catch (error) { device.destroy();throw error; }
  return {
    backend: 'webgpu-wgsl',
    async match(channels, template) {
      if (closed) throw new Error('WebGPU matcher is closed or its device was lost');
      const n = channels[0]?.length, m = template[0]?.length, c = channels.length;
      if (!n || !m || !c || c > 32 || template.length !== c || channels.some(ch => ch.length !== n) || template.some(ch => ch.length !== m)) throw new Error('Invalid GPU matching dimensions');
      if (m > n) return new Float64Array(0);
      if (n * m * c > 200_000_000 || m > 65536) throw new RangeError('GPU matching work budget exceeded');
      const windows = n - m + 1, source = new Float32Array(n * c), present = new Uint32Array(n * c), pattern = new Float32Array(m * c), enabled = new Uint32Array(c);
      let activeCount = 0;
      for (let ch = 0; ch < c; ch++) {
        const shape = normalizedShape(template[ch]);pattern.set(shape, ch * m);if (shape.some(x => x !== 0)) { enabled[ch] = 1;activeCount++; }
        let mean = 0, count = 0;for (const x of channels[ch]) if (Number.isFinite(x)) { count++;mean += (x - mean) / count; }
        let scale = 0;for (const x of channels[ch]) if (Number.isFinite(x)) scale = Math.max(scale, Math.abs(x - mean));scale ||= 1;
        for (let i = 0; i < n; i++) { const x = channels[ch][i];if (Number.isFinite(x)) { source[ch * n + i] = (x - mean) / scale;present[ch * n + i] = 1; } }
      }
      if (!activeCount) return new Float64Array(windows).fill(NaN);
      const own: BufferHandle[] = [];
      const allocate = (bytes: number, usage: number) => {
        if (bytes > device.limits.maxStorageBufferBindingSize) throw new RangeError('GPU storage binding limit exceeded');
        const buffer = device.createBuffer({ size: Math.max(4, bytes), usage });own.push(buffer);activeBuffers.add(buffer);return buffer;
      };
      try {
        const input = allocate(source.byteLength, 128 | 8), mask = allocate(present.byteLength, 128 | 8), example = allocate(pattern.byteLength, 128 | 8), parameters = allocate(32, 64 | 8), output = allocate(windows * 4, 128 | 4), flags = allocate(enabled.byteLength, 128 | 8), readback = allocate(windows * 4, 1 | 8);
        const rowWidth = Math.min(windows, device.limits.maxComputeWorkgroupsPerDimension), rows = Math.ceil(windows / rowWidth);
        if (rows > device.limits.maxComputeWorkgroupsPerDimension) throw new RangeError('GPU dispatch limit exceeded');
        device.queue.writeBuffer(input, 0, source);device.queue.writeBuffer(mask, 0, present);device.queue.writeBuffer(example, 0, pattern);device.queue.writeBuffer(flags, 0, enabled);
        device.queue.writeBuffer(parameters, 0, new Uint32Array([n, m, c, windows, rowWidth, activeCount, 0, 0]));
        const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [input, mask, example, parameters, output, flags].map((buffer, binding) => ({ binding, resource: { buffer } })) });
        const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0, group);pass.dispatchWorkgroups(rowWidth, rows);pass.end();encoder.copyBufferToBuffer(output, 0, readback, 0, windows * 4);device.queue.submit([encoder.finish()]);
        await readback.mapAsync(1);if (closed) throw new Error('WebGPU matcher closed during readback');
        const result = Float64Array.from(new Float32Array(readback.getMappedRange()), x => x < -1.5 ? NaN : Math.max(-1, Math.min(1, x)));readback.unmap();return result;
      } finally { for (const buffer of own) { activeBuffers.delete(buffer);buffer.destroy(); } }
    },
    close() { if (!closed) { closed = true;for (const b of activeBuffers) b.destroy();activeBuffers.clear();device.destroy(); } },
  };
}
