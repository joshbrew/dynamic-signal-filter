/** Banded multichannel DTW with two-row storage and optional explicit recency weighting.
 * Recency weighting here is a documented exponential policy, NOT a claimed reproduction of a paywalled paper.
 * Normalize channels explicitly first if different amplitudes/units should carry equal weight.
 */
export function dtwDistance(a: readonly ArrayLike<number>[], b: readonly ArrayLike<number>[], options: { radiusSamples?: number; recencyDecay?: number; maxCells?: number } = {}) {
  const n = a[0]?.length, m = b[0]?.length;
  if (!n || !m || !a.length || a.length !== b.length || a.length > 32 || a.some(ch => ch.length !== n) || b.some(ch => ch.length !== m)) throw new Error('Invalid DTW channel dimensions');
  for (const channels of [a, b]) for (const ch of channels) for (let i = 0; i < ch.length; i++) if (!Number.isFinite(ch[i])) throw new Error('DTW cannot cross missing samples');
  const radius = options.radiusSamples ?? Math.max(Math.abs(n - m), Math.ceil(Math.max(n, m) * .1)), decay = options.recencyDecay ?? 0, budget = options.maxCells ?? 10_000_000;
  if (!Number.isSafeInteger(radius) || radius < Math.abs(n - m) || !Number.isFinite(decay) || decay < 0 || decay > 20 || !Number.isSafeInteger(budget) || budget < 1 || m > 1_048_576) throw new RangeError('Invalid DTW radius, weighting or work budget');
  let previous = new Float64Array(m + 1).fill(Infinity), current = previous.slice(), oldWeights = new Float64Array(m + 1), weights = oldWeights.slice(), oldSteps = new Uint32Array(m + 1), steps = oldSteps.slice();previous[0] = 0;let cells = 0;
  for (let i = 1; i <= n; i++) {
    current.fill(Infinity);weights.fill(0);steps.fill(0);
    for (let j = Math.max(1, i - radius); j <= Math.min(m, i + radius); j++) {
      if (++cells > budget) throw new RangeError('DTW work budget exceeded');
      let cost = 0;for (let ch = 0; ch < a.length; ch++) cost += (a[ch][i - 1] - b[ch][j - 1]) ** 2;cost /= a.length;
      const weight = Math.exp(-decay * Math.max((n - i) / Math.max(1, n - 1), (m - j) / Math.max(1, m - 1)));
      let best = previous[j - 1], mass = oldWeights[j - 1], length = oldSteps[j - 1];
      if (previous[j] < best) { best = previous[j];mass = oldWeights[j];length = oldSteps[j]; }
      if (current[j - 1] < best) { best = current[j - 1];mass = weights[j - 1];length = steps[j - 1]; }
      current[j] = best + weight * cost;weights[j] = mass + weight;steps[j] = length + 1;
    }
    [previous, current] = [current, previous];[oldWeights, weights] = [weights, oldWeights];[oldSteps, steps] = [steps, oldSteps];
  }
  return { cost: previous[m], distance: Math.sqrt(previous[m] / oldWeights[m]), pathLength: oldSteps[m], cells };
}
