import { createSignalPipelineSession, pipelineResultTransfers, type SignalPipelineCommand } from './signal-pipeline-session.js';
const session = createSignalPipelineSession();let busy = false;
globalThis.addEventListener('message', async (event: MessageEvent<{ id: number; command: SignalPipelineCommand }>) => {
  const { id, command } = event.data;if (busy) { globalThis.postMessage({ id, error: 'Signal pipeline busy' });return; }busy = true;
  try { const result = await session.run(command);globalThis.postMessage({ id, result }, { transfer: pipelineResultTransfers(result) }); }
  catch (error) { globalThis.postMessage({ id, error: error instanceof Error ? error.message : 'Signal analysis failed' }); }
  finally { busy = false; }
});
