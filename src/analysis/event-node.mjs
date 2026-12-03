import { parentPort } from 'node:worker_threads';
import { createEventAnalysisSession } from './session.js';
const session = createEventAnalysisSession();let busy = false;
parentPort.on('message', async ({ id, command }) => {
  if (busy) { parentPort.postMessage({ id, error: 'Analyzer busy' });return; }busy = true;
  try { parentPort.postMessage({ id, result: await session.run(command) }); }
  catch (error) { parentPort.postMessage({ id, error: error instanceof Error ? error.message : 'Analysis failed' }); }
  finally { busy = false; }
});
