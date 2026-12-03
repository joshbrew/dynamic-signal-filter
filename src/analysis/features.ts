import { signalStats } from '../processing/tools.js';
import { welchSpectrum } from '../processing/spectrum.js';
/** Small explicit feature catalog, computed in physical time, with no fitted/global normalization. */
export const eventFeatureNames = ['mean', 'standardDeviation', 'rms', 'peakToPeak', 'lineLengthPerSecond', 'derivativeRms', 'zeroCrossingsPerSecond', 'spectralCentroidHz', 'lowPowerFraction', 'middlePowerFraction', 'highPowerFraction'] as const;
export function eventFeatures(channels: readonly Float64Array[], sampleRateHz: number): Float64Array {
  const output = new Float64Array(channels.length * eventFeatureNames.length);
  for (let ch = 0; ch < channels.length; ch++) {
    const values = channels[ch], stats = signalStats(values);if (values.length < 8 || stats.invalid) throw new Error('Feature window contains gaps or is too short');
    let length = 0, derivatives = 0, crossings = 0;
    for (let i = 1; i < values.length; i++) { const d = values[i] - values[i - 1];length += Math.abs(d);derivatives += d * d;if ((values[i] - stats.mean >= 0) !== (values[i - 1] - stats.mean >= 0)) crossings++; }
    const spectrum = welchSpectrum(values, sampleRateHz), power = spectrum.density.reduce((s, v) => s + v, 0);
    let centroid = 0, low = 0, middle = 0, high = 0;
    for (let i = 0; i < spectrum.density.length; i++) {
      const f = spectrum.frequenciesHz[i], p = spectrum.density[i];centroid += f * p;
      if (f < 4) low += p;else if (f < 12) middle += p;else high += p;
    }
    const duration = values.length / sampleRateHz;
    output.set([stats.mean, Math.sqrt(stats.variance), stats.rms, stats.max - stats.min, length / duration,
      Math.sqrt(derivatives / Math.max(1, values.length - 1)) * sampleRateHz, crossings / duration, power > 1e-20 ? centroid / power : 0,
      power > 1e-20 ? low / power : 0, power > 1e-20 ? middle / power : 0, power > 1e-20 ? high / power : 0], ch * eventFeatureNames.length);
  }
  return output;
}
