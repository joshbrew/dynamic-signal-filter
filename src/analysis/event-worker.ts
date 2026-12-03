import { createEventAnalysisSession, type AnalysisCommand } from './session.js';
const session = createEventAnalysisSession();let busy = false;
globalThis.addEventListener('message', async (event: MessageEvent<{ id: number; command: AnalysisCommand }>) => {
  const { id, command } = event.data;
  if (busy) { globalThis.postMessage({ id, error: 'Analyzer busy' });return; }busy = true;
  try { const result = await session.run(command);globalThis.postMessage({ id, result }); }
  catch (error) { globalThis.postMessage({ id, error: error instanceof Error ? error.message : 'Analysis failed' }); }
  finally { busy = false; }
});
