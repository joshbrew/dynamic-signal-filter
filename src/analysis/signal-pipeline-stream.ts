import type { AnalysisRecording } from './types.js';
import type { SignalBlock } from '../processing/block.js';
import { validateBlock } from '../processing/block.js';
import { mappedBlock, sampleBudget } from './signal-pipeline-data.js';

interface Ring {
  block: SignalBlock;
  key: string;
  unit: string;
  identity: string;
  scale: number;
  offset: number;
  buffer: Float64Array;
  head: number;
  count: number;
  origin: number;
  firstIndex: number;
}
const sourceKey = (b: SignalBlock) =>
  JSON.stringify([
    b.source.targetUserId,
    b.source.connectionId,
    b.source.deviceId,
    b.source.transport,
    b.clockId,
    b.sampleRateHz,
  ]);
const headerKey = (r: AnalysisRecording) =>
  JSON.stringify([
    r.id,
    r.clockId,
    Object.entries(r.channels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, b]) => [role, b.streamId, b.key]),
    Object.entries(r.clockMappings || {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([clock, m]) => [clock, m.offsetMs, m.scale]),
  ]);
const firstTime = (r: Ring) => r.origin + (r.firstIndex * 1000) / r.block.sampleRateHz;
/** One bounded native ring per used physical channel. Appends are allocation-free
 * after setup; snapshots own their arrays. Missing acquisition intervals stay NaN.
 */
export function createPipelineStream(roles: readonly string[], historyMs: number) {
  let header: AnalysisRecording | undefined,
    signature = '',
    rings = new Map<string, Ring>(),
    allocated = 0;
  const append = (r: Ring, value: number) => {
    if (r.count < r.buffer.length) {
      r.buffer[(r.head + r.count++) % r.buffer.length] = value;
    } else {
      r.buffer[r.head] = value;
      r.head = (r.head + 1) % r.buffer.length;
      r.firstIndex++;
    }
  };
  return {
    clear() {
      header = undefined;
      signature = '';
      rings.clear();
      allocated = 0;
    },
    push(recording: AnalysisRecording, through = Infinity): AnalysisRecording {
      if (!Array.isArray(recording.streams) || recording.streams.length > 16384)
        throw Error('Invalid streaming packet budget');
      const key = headerKey(recording);
      if (header && key !== signature)
        throw Error('Stream recording, bindings or clock changed; call resetStream() first');
      const needed = new Set(
        roles.map((role) => {
          const b = recording.channels[role];
          if (!b) throw Error('Missing stream role: ' + role);
          return JSON.stringify([b.streamId, b.key]);
        }),
      );
      const commands: {
        ring: Ring;
        start: number;
        values: Float32Array | Float64Array;
        end: number;
        sequence: number;
      }[] = [];
      const drafts = new Map(rings),
        next = new Map<string, number>();
      let nextAllocated = allocated;
      for (const block of [...recording.streams].sort((a, b) => a.startTimeMs - b.startTimeMs)) {
        validateBlock(block);
        const mapped = mappedBlock(recording, block),
          { scale, offset } = mapped;
        for (const channel of block.channels) {
          const id = JSON.stringify([block.streamId, channel.key]);
          if (!needed.has(id)) continue;
          const end = Math.min(
            channel.values.length,
            Math.max(0, Math.floor(((through - mapped.start) * mapped.rate) / 1000 + 1e-7) + 1),
          );
          if (!end) continue;
          let ring = drafts.get(id);
          if (!ring) {
            const capacity = Math.ceil((historyMs * mapped.rate) / 1000) + 2;
            if (
              !Number.isSafeInteger(capacity) ||
              capacity < 1 ||
              (nextAllocated += capacity) > sampleBudget
            )
              throw Error('Stream capacity exceeds sample budget; reduce history or channels');
            ring = {
              block: { ...block, source: { ...block.source }, channels: [] },
              key: channel.key,
              unit: channel.unit,
              identity: sourceKey(block),
              scale,
              offset,
              buffer: new Float64Array(capacity),
              head: 0,
              count: 0,
              origin: block.startTimeMs,
              firstIndex: 0,
            };
            drafts.set(id, ring);
          }
          if (
            ring.identity !== sourceKey(block) ||
            ring.unit !== channel.unit ||
            ring.scale !== scale ||
            Math.abs(ring.offset - offset) > 1e-6
          )
            throw Error('Stream rate, unit, clock mapping or acquisition changed; reset first');
          const expected =
              next.get(id) ??
              ring.origin + ((ring.firstIndex + ring.count) * 1000) / block.sampleRateHz,
            gap = ((block.startTimeMs - expected) * block.sampleRateHz) / 1000;
          if (gap < -0.001 || Math.abs(gap - Math.round(gap)) > 0.001)
            throw Error('Stream packets overlap, arrive out of order or leave an off-grid gap');
          next.set(id, block.startTimeMs + (end * 1000) / block.sampleRateHz);
          commands.push({
            ring,
            start: block.startTimeMs,
            values: channel.values,
            end,
            sequence: block.sequence,
          });
        }
      }
      // Commit only after the entire packet has passed metadata/order/budget checks.
      header ||= {
        ...recording,
        channels: structuredClone(recording.channels),
        clockMappings: structuredClone(recording.clockMappings),
        streams: [],
      };
      signature = key;
      rings = drafts;
      allocated = nextAllocated;
      for (const { ring: r, start, values, end, sequence } of commands) {
        const dt = 1000 / r.block.sampleRateHz,
          gap = Math.round((start - (r.origin + (r.firstIndex + r.count) * dt)) / dt);
        if (gap >= r.buffer.length || end >= r.buffer.length) {
          r.head = r.count = r.firstIndex = 0;
          r.origin = start + Math.max(0, end - r.buffer.length) * dt;
        } else for (let i = 0; i < gap; i++) append(r, NaN);
        for (let i = Math.max(0, end - r.buffer.length); i < end; i++) append(r, values[i]);
        r.block.sequence = sequence;
      }
      const last = Math.max(
          -Infinity,
          ...[...rings.values()]
            .filter((r) => r.count)
            .map(
              (r) =>
                r.offset +
                r.scale * (r.origin + ((r.firstIndex + r.count - 1) * 1000) / r.block.sampleRateHz),
            ),
        ),
        cutoff = last - historyMs;
      const streams: SignalBlock[] = [];
      for (const r of rings.values()) {
        const remove = Math.min(
          r.count,
          Math.max(
            0,
            Math.ceil(
              (((cutoff - r.offset) / r.scale - firstTime(r)) * r.block.sampleRateHz) / 1000 - 1e-7,
            ),
          ),
        );
        r.head = (r.head + remove) % r.buffer.length;
        r.firstIndex += remove;
        r.count -= remove;
        if (!r.count) continue;
        const values = Float64Array.from(
          { length: r.count },
          (_, i) => r.buffer[(r.head + i) % r.buffer.length],
        );
        streams.push({
          ...r.block,
          source: { ...r.block.source },
          startTimeMs: firstTime(r),
          channels: [{ key: r.key, unit: r.unit, values }],
        });
      }
      return {
        ...header,
        channels: structuredClone(header.channels),
        clockMappings: structuredClone(header.clockMappings),
        streams,
      };
    },
  };
}
