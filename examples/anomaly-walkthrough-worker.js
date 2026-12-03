import { createAnomalyWalkthroughSession } from './anomaly-walkthrough-session.js';
const session = createAnomalyWalkthroughSession();let busy = false;
self.onmessage = async ({ data: { id, command } }) => {
  if (busy) { self.postMessage({ id, error: 'Wait for the current action.' });return; }busy = true;
  try { const result = await session.run(command);const transfers = command.kind === 'view' ? [...result.signal, ...result.motion].map(values => values.buffer) : [];self.postMessage({ id, result }, transfers); }
  catch (error) { self.postMessage({ id, error: error.message }); }
  finally { busy = false; }
};
