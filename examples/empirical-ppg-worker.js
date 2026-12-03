import { createEmpiricalPpgSession } from './empirical-ppg-session.js';
const session = createEmpiricalPpgSession();
self.onmessage = async ({ data: { id, command } }) => {
  try {
    const result = await session.run(command), transfers = [];
    if (result.window) {
      for (const block of result.window.streams) for (const channel of block.channels) transfers.push(channel.values.buffer);
      transfers.push(result.cleaned.values.buffer, result.cleaned.mask.buffer);
    }
    // Transfer only owned view slices. Cached scan/cleanup arrays remain in this worker.
    self.postMessage({ id, result }, transfers);
  } catch (error) { self.postMessage({ id, error: error.message }); }
};
