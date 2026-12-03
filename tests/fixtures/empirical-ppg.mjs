export function empiricalFixture(durationMs = 140000) {
  const signal = (rate, fn) => Array.from({ length: durationMs * rate / 1000 }, (_, i) => fn(i / rate));
  return { version: 1, id: 's1_walk', durationMs, ppgRateHz: 100, accelerationRateHz: 50, ecgRateHz: 125,
    channels: { pleth_1: signal(100, t => Math.sin(2 * Math.PI * t)), pleth_2: signal(100, t => Math.sin(2 * Math.PI * t)), pleth_3: signal(100, t => Math.sin(2 * Math.PI * t)), a_x: signal(50, t => .1 * Math.sin(t) * (1 + t / 60)), a_y: signal(50, () => .01), a_z: signal(50, () => .01), ecg: signal(125, () => 0) }, evaluation: { ecgRPeaksMs: Array.from({ length: 139 }, (_, i) => 1000 * (i + 1)) } };
}
