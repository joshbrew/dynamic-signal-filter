import { signalLabels, pipelineSummary } from './signal-workflow.js';
import GpuPlot from 'uplot-webgpu/index.js';
import 'uplot-webgpu/scripts/uPlot.css';
import { createBrowserEventAnalyzer, createBrowserSignalPipeline } from '../src/analysis/browser.js';
import { evaluateEvents } from '../src/analysis/simulator.js';

const $ = id => document.getElementById(id);
const state = { configurations: [], annotations: [], recordings: new Map(), truth: [], selected: '', summary: null, scan: null, preview: null, annotationLimit: 20, busy: false, generation: 0, ready: false, undo: [] };
let pipeline, analyzer, database, signalPlot, scorePlot, plotClass, resizeObserver, playing = false, animation, playStart, playOffset = 0;
const newAnalyzer = () => createBrowserEventAnalyzer({ workerUrl: new URL('../analysis/event-worker.js', import.meta.url) });
const selectedChannels = () => $('channels').value === 'both' ? ['fast', 'slow'] : [$('channels').value];
const status = (message, error = false) => { $('status').textContent = message;$('status').classList.toggle('error', error); };
const text = (tag, value, className) => { const node = document.createElement(tag);node.textContent = value;if (className) node.className = className;return node; };
function openStore() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('health-codec-event-lab-v1', 1);
    request.onupgradeneeded = () => { for (const name of ['recordings', 'annotations']) request.result.createObjectStore(name, { keyPath: 'id' }); };
    request.onsuccess = () => resolve(request.result);request.onerror = () => reject(request.error);
  });
}
function allRows(name) { return new Promise((resolve, reject) => { const request = database.transaction(name).objectStore(name).getAll();request.onsuccess = () => resolve(request.result);request.onerror = () => reject(request.error); }); }
function writeRows(configurations = [], annotations = [], deleted = []) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(['recordings', 'annotations'], 'readwrite');
    for (const row of configurations) transaction.objectStore('recordings').put(row);
    for (const row of annotations) transaction.objectStore('annotations').put(row);
    for (const id of deleted) transaction.objectStore('annotations').delete(id);
    transaction.oncomplete = resolve;transaction.onerror = () => reject(transaction.error);transaction.onabort = () => reject(transaction.error || Error('Local save aborted'));
  });
}
async function worker() {
  if (state.cancelled) throw Error('Analysis cancelled; saved labels are retained.');
  if (!analyzer) { analyzer = newAnalyzer();state.ready = false; }
  if (!state.ready) {
    for (const options of state.configurations) remember(await analyzer.simulate(options));
    state.ready = true;
  }
  return analyzer;
}
function remember(simulation) {
  for (const recording of simulation.recordings) state.recordings.set(recording.id, recording);
  state.truth = state.truth.filter(t => !simulation.recordings.some(r => r.id === t.recordingId)).concat(simulation.truth);
}
function setBusy(busy) {
  state.busy = busy;
  for (const id of ['save-prepared', 'load-prepared', 'generate', 'train', 'add-label', 'export-onnx', 'import-labels', 'recording', 'undo', 'channels', 'backend', 'method', 'analysis-rate', 'passband']) $(id).disabled = busy;
  $('cancel').hidden = !busy;$('undo').disabled = busy || !state.undo.length;
  $('method').disabled = busy || $('backend').value === 'onnx';
  for (const button of document.querySelectorAll('[data-review]')) button.disabled = busy;
}
async function run(work) {
  if (state.busy) return;state.cancelled = false;stopPlayback();setBusy(true);const generation = state.generation;
  try { await work(); } catch (error) { if (generation === state.generation) status(error.message || 'Could not finish; saved labels are retained.', true); }
  finally { setBusy(false); }
}
function renderRecordings() {
  const select = $('recording');select.replaceChildren();
  let index = 0;for (const [id, recording] of state.recordings) {
    const option = text('option', `${Math.floor(index / 2) + 1}${id.endsWith(':B') ? 'B · changed rates/duration' : 'A · base recording'}`);option.value = id;select.append(option);index++;
  }
  if (!state.recordings.has(state.selected)) state.selected = [...state.recordings.keys()].at(-1) || '';
  select.value = state.selected;
}
function renderAnnotations() {
  $('annotation-count').textContent = String(state.annotations.length);$('examples').textContent = String(state.annotations.length);
  $('labels').textContent = `${new Set(state.annotations.map(a => a.label)).size} labels across ${new Set(state.annotations.map(a => a.recordingId)).size} recordings`;
  $('annotations').replaceChildren();
  for (const a of state.annotations.slice(-state.annotationLimit).reverse()) {
    const row = text('div', '', 'annotation'), detail = document.createElement('div');detail.append(text('strong', a.label + (a.background ? ' · background' : '')),
      text('small', `${(a.startTimeMs / 1000).toFixed(2)}–${(a.endTimeMs / 1000).toFixed(2)} s · ${a.recordingId.endsWith(':B') ? 'B' : 'A'} · ${a.origin}`));
    const remove = text('button', 'Remove');remove.setAttribute('aria-label', 'Remove annotation ' + a.id);remove.onclick = () => run(async () => {
      await writeRows([], [], [a.id]);state.annotations = state.annotations.filter(row => row.id !== a.id);state.undo.push({ action: 'removed', annotation: a });renderAnnotations();await labelsChanged();
    });row.append(detail, remove);$('annotations').append(row);
  }
  $('more-labels').hidden = state.annotations.length <= state.annotationLimit;
  $('label-names').replaceChildren(...[...new Set(state.annotations.map(a => a.label))].map(label => { const option = document.createElement('option');option.value = label;return option; }));
  $('undo').disabled = state.busy || !state.undo.length;
}
async function saveAnnotation(annotation) {
  const recording = state.recordings.get(annotation.recordingId), duration = recording?.streams[0].channels[0].values.length / recording?.streams[0].sampleRateHz * 1000;
  if (!recording || annotation.clockId !== recording.clockId || !annotation.label.trim() || annotation.label.length > 120 || !Number.isFinite(annotation.startTimeMs) || !Number.isFinite(annotation.endTimeMs) || annotation.startTimeMs < 0 || annotation.endTimeMs > duration || annotation.endTimeMs - annotation.startTimeMs < 8000 / Number($('analysis-rate').value)) throw Error('Choose a valid interval with at least eight analysis samples and a short label.');
  if (state.annotations.some(a => a.label === annotation.label && !!a.background !== !!annotation.background)) throw Error('Use a separate label name for background examples.');
  if (state.annotations.some(a => a.recordingId === annotation.recordingId && a.label === annotation.label && a.startTimeMs === annotation.startTimeMs && a.endTimeMs === annotation.endTimeMs)) throw Error('This interval is already labeled. Select a different occurrence.');
  await writeRows([], [annotation]);state.annotations.push(annotation);state.undo.push({ action: 'added', annotation });renderAnnotations();
}
async function labelsChanged() {
  pipeline?.close();pipeline = undefined;state.summary = null;
  if (state.scan) state.scan = { ...state.scan, events: [], score: new Float64Array(state.scan.score.length).fill(NaN) };
  renderRecordings();renderAnnotations();await renderPlots();renderDetections();
  $('model-summary').textContent = 'Labels changed. Prepare them before processing new data.';
  $('detected').textContent = '—';$('quality').textContent = '—';
  status('Label saved. Press Prepare labels to update the pipeline. No prediction is trained automatically.');
}
async function trainAndScan() {
  const client = await worker();renderRecordings();renderAnnotations();
  if (!state.annotations.length) { state.summary = null;state.scan = null;status('Label an event interval to train. Existing labels and recordings remain saved.');return; }
  status('Aligning native clocks/rates and learning from every labeled interval…');
  const recipe = { channelKeys: selectedChannels(), analysisRateHz: Number($('analysis-rate').value), lowpassHz: Number($('passband').value), detrend: 'constant', prototypesPerLabel: 4 };
  const next = await createBrowserSignalPipeline({ recipe, scan: { method: $('backend').value === 'onnx' ? 'features' : $('method').value, threshold: Number($('threshold').value), stepMs: $('backend').value === 'onnx' || $('method').value === 'features' ? 50 : 1000 / recipe.analysisRateHz } }, { workerUrl: new URL('../analysis/signal-worker.js', import.meta.url) });
  try {
    await next.fit([...state.recordings.values()], signalLabels(state.annotations));
    const prepared = await next.export();await client.loadPrepared(prepared);
    pipeline?.close();pipeline = next;state.summary = pipelineSummary(prepared);
  } catch (error) { next.close();throw error; }
  $('model-summary').textContent = state.summary.labels.map(cls => `${cls.label}: ${cls.examples} examples · ${cls.prototypes} prototypes · ${Math.min(...cls.durationsMs).toFixed(0)}–${Math.max(...cls.durationsMs).toFixed(0)} ms`).join('\n');
  await scanSelected();
}
async function scanSelected() {
  const client = await worker();if (!state.summary) { status('Prepare your labels before processing this recording.');return; }
  status('Scanning windows in the analysis worker…');
  const backend = $('backend').value, method = backend === 'onnx' ? 'features' : $('method').value;
  const options = { backend, method, threshold: Number($('threshold').value), stepMs: method === 'features' ? 50 : 1000 / Number($('analysis-rate').value),
    ortModuleUrl: new URL('./ort/ort.wasm.min.mjs', import.meta.url).href };
  // Optional accelerated adapters consume the same prepared weights. CPU is the minimal path.
  const result = backend === 'cpu' ? { scans: [(await pipeline.process(state.recordings.get(state.selected), { scan: options, includeScan: true })).scan], backend: method === 'features' ? 'cpu-features' : 'cpu-fft' } : await client.scan([state.selected], options);
  state.scan = result.scans[0];state.preview = await client.preview(state.selected, [...selectedChannels(), 'background']);
  const raw = state.recordings.get(state.selected), rates = raw.streams.map(b => b.sampleRateHz.toFixed(1).replace('.0', '')).join(' / ');
  $('rates').textContent = `Native ${rates} Hz → analysis ${state.preview.sampleRateHz} Hz · ${$('passband').value} Hz anti-alias passband · a.u.`;
  $('timing').textContent = Math.round(state.scan.elapsedMs) + ' ms';$('compute').textContent = result.backend;
  const truth = state.truth.filter(t => t.recordingId === state.selected), events = state.scan.events, evaluation = evaluateEvents(events.filter(e => e.label === 'event'), truth);
  $('detected').textContent = String(events.length);$('truth-count').textContent = `${truth.length} generated “event” intervals`;
  $('quality').textContent = `${Math.round(evaluation.precision * 100)} / ${Math.round(evaluation.recall * 100)}%`;
  const training = state.summary.trainingRecordingIds.includes(state.selected);
  $('split').textContent = training ? 'Training data · descriptive metrics' : 'Unlabeled recording · interval IoU ≥ 0.4';
  $('split-pill').textContent = training ? 'Includes training examples' : 'No training examples in this recording';$('split-pill').classList.toggle('test', !training);
  await renderPlots();renderDetections();
  status(`${state.annotations.length} saved examples used · ${events.length} candidate events · ${result.backend}${result.gpuError ? ' · ' + result.gpuError : ''}. ${backend === 'onnx' ? 'Portable ONNX feature inference; add diverse/background examples to improve it.' : 'Add labels or review detections to retrain.'}`);
  window.dispatchEvent(new Event('event-lab-ready'));
}
function bandOverlay(chart) {
  if (!chart?.over || !state.preview) return;
  chart.over.querySelectorAll('.event-band').forEach(node => node.remove());
  const groups = [[$('show-truth').checked ? state.truth.filter(t => t.recordingId === state.selected) : [], ''], [state.scan?.events || [], ' prediction']];
  for (const [events, type] of groups) for (const event of events) {
    const begin = chart.valToPos(event.startTimeMs / 1000, 'x'), end = chart.valToPos(event.endTimeMs / 1000, 'x');
    const band = text('div', '', 'event-band' + type);Object.assign(band.style, { left: begin + 'px', width: Math.max(1, end - begin) + 'px' });chart.over.append(band);
  }
}
async function createPlot(target, data, series, height, select = false) {
  const options = { width: Math.max(240, target.clientWidth), height, legend: { show: false }, scales: { x: { time: false } },
    cursor: { drag: { x: select, y: false, setScale: false } },
    axes: [{ stroke: '#8991a5', font: '11px system-ui', grid: { stroke: '#f0f0f6' }, values: (_u, ticks) => ticks.map(t => t.toFixed(1) + 's') }, { stroke: '#8991a5', font: '11px system-ui', grid: { stroke: '#f0f0f6' }, size: 48 }],
    series: [{}, ...series.map(s => ({ ...s, points: { show: false } }))], hooks: { draw: [bandOverlay], setSelect: select ? [chart => {
      if (chart.select.width < 2) return;const begin = chart.posToVal(chart.select.left, 'x'), end = chart.posToVal(chart.select.left + chart.select.width, 'x');$('start').value = Math.max(0, begin).toFixed(3);$('end').value = Math.max(0, end).toFixed(3);
    }] : [] } };
  let plot;
  try {
    if (!plotClass) plotClass = navigator.gpu ? GpuPlot : (await import('uplot')).default;
    plot = new plotClass(options, data, target);await plot.ctx?.initPromise;if (plot.ctx?.failed) throw Error('GPU renderer unavailable');
    $('renderer').textContent = plotClass === GpuPlot ? 'uplot-webgpu' : 'uPlot · Canvas fallback';return plot;
  } catch (error) {
    plot?.destroy();target.replaceChildren();if (plotClass !== GpuPlot) throw error;plotClass = (await import('uplot')).default;
    $('renderer').textContent = 'uPlot · Canvas fallback';return new plotClass(options, data, target);
  }
}
const nullable = values => Array.from(values, value => Number.isFinite(value) ? value : null);
async function renderPlots() {
  const preview = state.preview, scan = state.scan;if (!preview || !scan) return;
  const time = Float64Array.from({ length: preview.channels[0].values.length }, (_, i) => (preview.startTimeMs + i * 1000 / preview.sampleRateHz) / 1000);
  const byKey = key => preview.channels.find(c => c.key === key)?.values || new Float64Array(time.length).fill(NaN);
  const data = [time, nullable(byKey('background')), nullable(byKey('fast')), nullable(byKey('slow'))];
  if (!signalPlot) signalPlot = await createPlot($('signal-chart'), data, [{ label: 'Background', stroke: '#bdc2ce', width: 1 }, { label: 'Mixed fast', stroke: '#795bda', width: 1.5 }, { label: 'Mixed slow', stroke: '#34a38e', width: 1 }], 270, true);
  else signalPlot.setData(data);
  const scoreData = [Float64Array.from({ length: scan.score.length }, (_, i) => (scan.startTimeMs + i * 1000 / scan.sampleRateHz) / 1000), nullable(scan.score), new Float64Array(scan.score.length).fill(Number($('threshold').value))];
  if (!scorePlot) scorePlot = await createPlot($('score-chart'), scoreData, [{ label: 'Match score', stroke: '#795bda', width: 1.7 }, { label: 'Threshold', stroke: '#c18e67', width: 1, dash: [5, 4] }], 170);
  else scorePlot.setData(scoreData);
  if (!resizeObserver) { resizeObserver = new ResizeObserver(() => { signalPlot?.setSize({ width: Math.max(240, $('signal-chart').clientWidth), height: 270 });scorePlot?.setSize({ width: Math.max(240, $('score-chart').clientWidth), height: 170 }); });resizeObserver.observe($('signal-chart')); }
  bandOverlay(signalPlot);bandOverlay(scorePlot);
}
function renderDetections() {
  $('detections').replaceChildren();
  for (const event of (state.scan?.events || []).slice(0, 200)) {
    const row = document.createElement('tr');row.append(text('td', event.label), text('td', `${(event.startTimeMs / 1000).toFixed(2)}–${(event.endTimeMs / 1000).toFixed(2)} s`), text('td', ((event.endTimeMs - event.startTimeMs) / 1000).toFixed(2) + ' s'), text('td', event.score.toFixed(3)));
    const actions = document.createElement('td');
    for (const background of [false, true]) { const button = text('button', background ? 'Not an event' : 'Use example');button.dataset.review = 'true';button.onclick = () => run(async () => {
      await saveAnnotation({ id: crypto.randomUUID(), recordingId: event.recordingId, clockId: event.clockId, startTimeMs: event.startTimeMs, endTimeMs: event.endTimeMs, label: background ? 'background' : event.label, background, channelKeys: selectedChannels(), origin: 'human' });await labelsChanged();
    });actions.append(button, document.createTextNode(' ')); }row.append(actions);$('detections').append(row);
  }
  if (!state.scan?.events.length) { const row = document.createElement('tr'), cell = text('td', 'No candidates passed this threshold. Add examples, adjust the threshold or inspect the selected channels.');cell.colSpan = 5;row.append(cell);$('detections').append(row); }
}
function setWindow(start, end) { signalPlot?.setScale('x', { min: start, max: end });scorePlot?.setScale('x', { min: start, max: end }); }
function stopPlayback() { playing = false;cancelAnimationFrame(animation);$('play').textContent = 'Replay 12 s'; }
function download(name, data, type) { const url = URL.createObjectURL(new Blob([data], { type })), a = document.createElement('a');a.href = url;a.download = name;a.click();setTimeout(() => URL.revokeObjectURL(url), 1000); }
$('train').onclick = () => run(trainAndScan);
$('recording').onchange = () => { state.selected = $('recording').value;run(scanSelected); };
$('threshold').oninput = () => { $('threshold-value').textContent = Number($('threshold').value).toFixed(2); };
$('backend').onchange = () => { if ($('backend').value === 'onnx') $('method').value = 'features';$('method').disabled = $('backend').value === 'onnx'; };
$('add-label').onclick = () => run(async () => {
  const r = state.recordings.get(state.selected);await saveAnnotation({ id: crypto.randomUUID(), recordingId: r.id, clockId: r.clockId, startTimeMs: Number($('start').value) * 1000, endTimeMs: Number($('end').value) * 1000,
    label: $('label').value.trim(), background: $('background').checked, channelKeys: selectedChannels(), origin: 'human' });await labelsChanged();
});
$('label').onkeydown = event => { if (event.key === 'Enter') { event.preventDefault();$('add-label').click(); } };
$('undo').onclick = () => run(async () => { const item = state.undo.pop();if (!item) return;
  if (item.action === 'added') { await writeRows([], [], [item.annotation.id]);state.annotations = state.annotations.filter(a => a.id !== item.annotation.id); }
  else { await writeRows([], [item.annotation]);state.annotations.push(item.annotation); }renderAnnotations();await labelsChanged();
});
$('more-labels').onclick = () => { state.annotationLimit += 20;renderAnnotations(); };
$('generate').onclick = () => run(async () => {
  const client = await worker(), options = { id: crypto.randomUUID(), seed: (state.configurations.at(-1)?.seed ?? 41) + 1, waveform: $('waveform').value, fastRateHz: Number($('fast-rate').value), slowRateHz: Number($('slow-rate').value), eventDurationSeconds: Number($('event-duration').value), periodSeconds: Number($('period').value), noiseAmplitude: Number($('noise').value), testDurationScale: Number($('duration-scale').value) };
  const simulation = await client.simulate(options);await writeRows([options]);state.configurations.push(options);remember(simulation);state.selected = simulation.recordings[1].id;renderRecordings();await trainAndScan();
});
$('cancel').onclick = () => { state.cancelled = true;state.generation++;analyzer?.close();pipeline?.close();pipeline = undefined;analyzer = undefined;state.ready = false;state.summary = null;status('Cancelled. All saved labels are retained. Train again to restart the worker.'); };
$('export-labels').onclick = () => download('event-labels.json', JSON.stringify({ version: 1, configurations: state.configurations, annotations: state.annotations }, null, 2), 'application/json');
$('import-labels').onclick = () => $('label-file').click();
$('label-file').onchange = () => run(async () => {
  const file = $('label-file').files[0];if (!file || file.size > 20 * 1024 * 1024) throw Error('Choose a label project under 20 MB.');
  const project = JSON.parse(await file.text());if (project.version !== 1 || !Array.isArray(project.configurations) || !Array.isArray(project.annotations)) throw Error('Invalid event project.');
  const configs = project.configurations.filter(c => !state.configurations.some(old => old.id === c.id));
  for (const config of configs) { if (typeof config.id !== 'string' || config.id.length > 120) throw Error('Invalid recording ID');remember(await (await worker()).simulate(config)); }
  const annotations = project.annotations.filter(a => !state.annotations.some(old => old.id === a.id));
  for (const a of annotations) if (typeof a.id !== 'string' || typeof a.label !== 'string' || a.id.length > 120 || a.label.length > 120 || !state.recordings.has(a.recordingId) || !['human', 'starter'].includes(a.origin) || !Array.isArray(a.channelKeys) || !Number.isFinite(a.startTimeMs) || !Number.isFinite(a.endTimeMs) || a.endTimeMs <= a.startTimeMs) throw Error('Invalid annotation; predictions must be reviewed first.');
  await writeRows(configs, annotations);state.configurations.push(...configs);state.annotations.push(...annotations);renderRecordings();renderAnnotations();await labelsChanged();$('label-file').value = '';
});
$('load-prepared').onclick = () => $('prepared-file').click();
$('prepared-file').onchange = () => run(async () => {
  const file = $('prepared-file').files[0];if (!file || file.size > 16777216) throw Error('Choose a prepared pipeline JSON under 16 MB.');
  const saved = JSON.parse(await file.text()), roles = saved.fitOptions?.channelKeys;
  const channels = JSON.stringify(roles) === JSON.stringify(['fast', 'slow']) ? 'both' : roles?.length === 1 && ['fast', 'slow'].includes(roles[0]) ? roles[0] : null;
  if (!channels || ![64, 128, 256].includes(saved.fitOptions?.analysisRateHz)) throw Error('Choose a prepared event-lab pipeline with fast/slow roles and a supported analysis rate.');
  const next = await createBrowserSignalPipeline({ prepared: saved }, { workerUrl: new URL('../analysis/signal-worker.js', import.meta.url) });
  try {
    const client = await worker();await next.process(state.recordings.get(state.selected));await client.loadPrepared(saved);
    pipeline?.close();pipeline = next;state.summary = pipelineSummary(saved);
    if (saved.scan.method) $('method').value = saved.scan.method;if (saved.scan.threshold !== undefined) { $('threshold').value = String(saved.scan.threshold);$('threshold-value').textContent = saved.scan.threshold.toFixed(2); }
    $('channels').value = channels;$('analysis-rate').value = String(saved.fitOptions.analysisRateHz);$('passband').value = String(saved.fitOptions.lowpassHz);
    await scanSelected();status('Prepared weights loaded. Saved labels are unchanged; processing does not refit them.');
  } catch (error) { if (pipeline !== next) next.close();throw error; }
});
$('save-prepared').onclick = () => run(async () => { if (!pipeline) throw Error('Prepare labels first.');download('event-prepared-pipeline.json', JSON.stringify(await pipeline.export()), 'application/json'); });
$('export-onnx').onclick = () => run(async () => { const result = await (await worker()).exportOnnx();download('health-codec-events.onnx', result.bytes, 'application/octet-stream');status(`Exported ${result.bytes.length.toLocaleString()} bytes: standard ONNX tensor operations, fitted feature scaling and event metadata. No runtime is required to export.`); });
$('show-truth').onchange = () => { bandOverlay(signalPlot);bandOverlay(scorePlot); };
$('zoom').onclick = () => setWindow(Number($('start').value), Number($('end').value));
$('full').onclick = () => { stopPlayback();if (state.preview) setWindow(state.preview.startTimeMs / 1000, state.preview.endTimeMs / 1000); };
$('play').onclick = () => {
  if (playing) { stopPlayback();return; }if (!state.preview) return;playing = true;playStart = performance.now();$('play').textContent = 'Pause replay';
  const frame = now => { if (!playing) return;const length = state.preview.endTimeMs / 1000, start = ((now - playStart) / 1000 + playOffset) % Math.max(1, length - 12);setWindow(start, Math.min(length, start + 12));animation = requestAnimationFrame(frame); };animation = requestAnimationFrame(frame);
};
document.addEventListener('visibilitychange', () => { if (document.hidden) stopPlayback(); });
window.addEventListener('pagehide', () => { stopPlayback();analyzer?.close();pipeline?.close();resizeObserver?.disconnect();signalPlot?.destroy();scorePlot?.destroy();database?.close(); });

await run(async () => {
  database = await openStore();state.configurations = await allRows('recordings');state.annotations = await allRows('annotations');
  if (!state.configurations.length) {
    analyzer = newAnalyzer();state.ready = true;
    const simulation = await analyzer.simulate({ id: crypto.randomUUID(), seed: 42 });remember(simulation);
    await writeRows([simulation.options], [simulation.starter]);state.configurations.push(simulation.options);state.annotations.push(simulation.starter);state.selected = simulation.recordings[1].id;
  } else await worker();
  renderRecordings();renderAnnotations();await trainAndScan();
});
