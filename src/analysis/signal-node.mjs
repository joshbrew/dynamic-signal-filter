import { parentPort } from 'node:worker_threads';
import { createSignalPipelineSession, pipelineResultTransfers } from './signal-pipeline-session.js';
const session = createSignalPipelineSession();let busy = false;
parentPort.on('message', async ({ id, command }) => {
  if (busy) { parentPort.postMessage({ id, error: 'Signal pipeline busy' });return; }busy = true;
  try { const result = await session.run(command);parentPort.postMessage({ id, result }, pipelineResultTransfers(result)); }
  catch (error) { parentPort.postMessage({ id, error: error instanceof Error ? error.message : 'Signal analysis failed' }); }
  finally { busy = false; }
});
