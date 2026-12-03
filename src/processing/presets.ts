import type { FilterSpec } from './filters.js';
/** Inspectable starting points, never auto-applied. Each cutoff is validated against the actual rate. */
export const filterPresets = {
  eeg: ({ lowHz = 0.5, highHz = 40, mainsHz }: { lowHz?: number; highHz?: number; mainsHz?: 50 | 60 } = {}): FilterSpec[] => [
    { type: 'bandpass-range', lowHz, highHz, order: 4 }, ...(mainsHz ? [{ type: 'mains', frequencyHz: mainsHz, q: 30 } as const] : [])
  ],
  ppg: ({ lowHz = 0.5, highHz = 8 }: { lowHz?: number; highHz?: number } = {}): FilterSpec[] => [{ type: 'bandpass-range', lowHz, highHz, order: 2 }],
  emg: ({ lowHz = 20, highHz = 450, mainsHz }: { lowHz?: number; highHz?: number; mainsHz?: 50 | 60 } = {}): FilterSpec[] => [
    { type: 'bandpass-range', lowHz, highHz, order: 4 }, ...(mainsHz ? [{ type: 'mains', frequencyHz: mainsHz, q: 30 } as const] : [])
  ],
  emgEnvelope: ({ windowSamples = 50 }: { windowSamples?: number } = {}): FilterSpec[] => [{ type: 'moving-rms', samples: windowSamples }],
  accelerometer: ({ cutoffHz = 20 }: { cutoffHz?: number } = {}): FilterSpec[] => [{ type: 'butterworth-lowpass', frequencyHz: cutoffHz, order: 4 }]
};
