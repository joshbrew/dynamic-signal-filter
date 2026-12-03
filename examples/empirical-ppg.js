import './heart-rate-lab.css';
import './empirical-ppg.css';
import GpuPlot from 'uplot-webgpu/index.js';
import CanvasPlot from 'uplot';
import { empiricalRecording, empiricalMotionSuggestions, empiricalEcgRate, empiricalPreview } from './empirical-ppg-data.js';
const $ = id => document.getElementById(id), storageKey = 'health-codec-empirical-ppg-v1';
let dataset, recordings = new Map(), annotations = [], undo = [], events = [], through = 5000, playing = false, busy = false, checking = false, lastWall = 0, lastCheck = 0, trained = false, calibrationId = null, calibrationThroughMs = 0, trainedIds = [], worker, pending = null, requestId = 0, generation = 0;
let plots = [], plottedWindow, reviewId = null, reviewRange = null, returnView = null, latestResult, trainingKey, workerRevision = 0, pendingView = false, renderMs = 0, displayRecording, rendering = false, lastVisual = 0;
const workerRecords = new Map();
const clock = t => `${Math.floor(t / 60000)}:${String(Math.floor(t / 1000) % 60).padStart(2, '0')}`;
const status = (text, error = false) => { $('status').textContent = text;$('status').classList.toggle('error', error); };
function updateActions() {
  const detector = $('method').value === 'template' ? 'NCC template matching with duration search' : 'standardized nearest-centroid feature classification';
  const cleaner = { fir: 'NLMS-trained signed FIR subtraction', reference: 'fixed-gain scalar reference subtraction', mask: 'masking', interpolate: 'linear interpolation' }[$('cleanup').value];
  $('method-summary').textContent = `Detection: ${detector}. Artifact handling: ${$('run-mode').value === 'tag' ? 'tag only; readings unchanged' : cleaner + ' requested; rejected calibration leaves gaps'}. DTW is not used.`;

  $('stream').textContent = playing ? '■ Pause & label' : '▶ Start live replay';$('stream').classList.toggle('is-running', playing);$('stream').disabled = busy || !dataset;
  $('undo').disabled = busy || !undo.length;
  $('train').disabled = busy || playing || !annotations.some(a => !a.background && recordings.has(a.recordingId));
  $('save-prepared').disabled = busy || !trained;
  $('workflow-note').textContent = trained ? 'Prepared weights stay fixed during replay. Pause and label, then Prepare again to refine.' : '1. Label a range. 2. Prepare labels. 3. Start live replay. No active classifier.';
  const count = artifactExamples().length;$('review-examples').textContent = count ? `Review ${count} samples` : 'Review samples';$('review-examples').disabled = busy || !count;
  $('setup').hidden = count > 0;
}
function stop() { playing = false;updateActions(); }
function lock(value) { busy = value;for (const id of ['load', 'save-label', 'label-event', 'label-artifact', 'load-prepared', 'suggest', 'train', 'import-labels', 'inspect', 'restart', 'import-recording', 'keep-example', 'toss-example', 'previous-example', 'next-example', 'finish-review', 'kept-only', 'dataset', 'ppg', 'motion']) $(id).disabled = value;updateActions(); }
function request(command) {
  if (pending) return Promise.reject(Error('Wait for the current analysis.'));
  return new Promise((resolve, reject) => { const id = ++requestId;const timer = setTimeout(() => { pending = null;worker.terminate();trained = false;reject(Error('Analysis timed out. Reload this page to restart the worker.')); }, 30000);pending = { id, resolve, reject, timer };worker.postMessage({ id, command }); });
}
function saveLocal() { try { localStorage.setItem(storageKey, JSON.stringify({ version: 1, annotations, calibrationId, calibrationThroughMs, keptOnly: $('kept-only').checked })); } catch { status('Local storage unavailable; export your labels.'); } }
function checkpoint() { undo.push(structuredClone({ annotations, calibrationId, calibrationThroughMs, reviewId, keptOnly: $('kept-only').checked }));if (undo.length > 30) undo.shift(); }
const artifactExamples = () => annotations.filter(a => a.label === 'Motion').sort((a, b) => a.recordingId.localeCompare(b.recordingId) || a.startTimeMs - b.startTimeMs);
async function register(data) {
  const previous = workerRecords.get(data.id), ppg = $('ppg').value, motion = $('motion').value;
  if (previous?.data === data && previous.ppg === ppg && previous.motion === motion) return;
  await request({ kind: 'load', data, ppg, motion });workerRecords.set(data.id, { data, ppg, motion });workerRevision++;
  if (previous && (previous.ppg !== ppg || previous.motion !== motion)) await labelsChanged({ refresh: false });
}
function labelsView() {
  const holder = $('labels');holder.replaceChildren();
  for (const a of annotations.slice(-24).reverse()) {
    const row = document.createElement('div');row.className = 'example';const text = document.createElement('span');text.textContent = `${a.recordingId} · ${a.label} · ${clock(a.startTimeMs)}–${clock(a.endTimeMs)}${a.label === 'Motion' ? a.reviewStatus === 'kept' ? ' · kept' : ' · unreviewed' : ''}`;
    if (a.label === 'Motion') { const review = document.createElement('button');review.textContent = 'Review';review.setAttribute('aria-label', 'Review artifact ' + a.id);review.onclick = () => run(() => openExample(a.id));row.append(review); }
    const remove = document.createElement('button');remove.textContent = '×';remove.setAttribute('aria-label', 'Remove label ' + a.id);remove.onclick = () => run(async () => { checkpoint();annotations = annotations.filter(b => b.id !== a.id);saveLocal();await labelsChanged(); });row.append(text, remove);holder.append(row);
  }
  const artifacts = artifactExamples(), kept = artifacts.filter(a => a.reviewStatus === 'kept').length;
  $('review-summary').textContent = `${kept} kept · ${artifacts.length - kept} to review. ${$('kept-only').checked ? 'Only kept samples are used.' : 'Unreviewed suggestions are also used.'}`;
  $('model').textContent = `${annotations.length} saved examples. Training records: ${trainedIds.join(', ') || 'none'}.`;
  updateActions();
}
async function run(action) { if (busy) return;stop();lock(true);try { if (checking || rendering) await new Promise(resolve => { const poll = () => checking || rendering ? setTimeout(poll, 16) : resolve();poll(); });await action(); } catch (error) { status(error.message, true); } finally { lock(false); } }
async function load(data, { preserveReview = false } = {}) {
  if (!data || data.version !== 1) throw Error('Choose a prepared empirical recording JSON.');
  // Validate the typed grids before storing or passing data to the worker.
  displayRecording = empiricalRecording(data, $('ppg').value, $('motion').value);
  if (!preserveReview) { reviewId = reviewRange = returnView = null;$('sample-review').hidden = true; }
  dataset = data;recordings.set(data.id, data);generation++;through = Math.min(125000, data.durationMs - 5000);events = [];latestResult = null;
  await register(data);
  for (const id of new Set(annotations.map(a => a.recordingId))) if (id !== data.id && !recordings.has(id)) status('Load the other saved recording to use its examples.');
  $('source').textContent = `${data.id}: ${data.activity}, ${Math.round(data.durationMs / 1000)} seconds · PPG 100 Hz / ACC 50 Hz / ECG 125 Hz · source 500 Hz. Filtered view, no synthetic artifacts added.`;
  $('source-brief').textContent = `${Math.round(data.durationMs / 60000)} min · recorded PPG + movement`;$('dataset').value = data.id;
  $('attribution').textContent = `${data.source.authors}. ${data.source.name} v${data.source.version}. DOI ${data.source.doi}. Derived view under ${data.source.license}. ${data.source.transformations}`;
  $('seek').max = String(Math.floor(data.durationMs / 1000));$('seek').value = String(through / 1000);
  labelsView();await analyze();
}
async function fetchRecording(id) { const response = await fetch(`empirical-ppg-data/${id}.json`);if (!response.ok) throw Error('Recording not prepared. Run the explicit dataset download/preparation recipe or import a prepared JSON.');return response.json(); }
async function labelsChanged({ refresh = true } = {}) {
  trained = false;trainedIds = [];trainingKey = null;events = [];latestResult = null;
  await request({ kind: 'reset-model' });labelsView();
  $('cleanup-summary').textContent = 'Labels changed. Prepare them before filtering the next readings.';
  if (refresh) await analyze();
}
async function train({ refresh = true } = {}) {
  const valid = annotations.filter(a => recordings.has(a.recordingId) && (a.label !== 'Motion' || !$('kept-only').checked || a.reviewStatus === 'kept'));
  for (const data of recordings.values()) await register(data);
  if (!calibrationId || !recordings.has(calibrationId)) { calibrationId = valid.find(a => a.label === 'Motion')?.recordingId || dataset.id;calibrationThroughMs = Math.max(0, ...valid.filter(a => a.recordingId === calibrationId).map(a => a.endTimeMs + 1000)); }
  const key = JSON.stringify([workerRevision, calibrationId, calibrationThroughMs, $('cleanup').value, $('method').value, $('threshold').value, valid.map(a => [a.id, a.recordingId, a.startTimeMs, a.endTimeMs, a.label, a.background, a.channelKeys])]);
  if (trainingKey === key) { labelsView();if (refresh) await analyze();return; }
  trained = false;trainedIds = [];events = [];await request({ kind: 'reset-model' });
  if (valid.some(a => !a.background)) {
    const result = await request({ kind: 'train', annotations: valid, calibrationId, calibrationThroughMs, cleanup: $('cleanup').value, method: $('method').value, threshold: Number($('threshold').value) });trained = true;trainedIds = result.trainedRecordings;
    showPrepared(result);
  } else { $('calibration').textContent = 'Add isolated Motion examples to attempt reference calibration. No cleanup model is assumed.';$('fir-calibration').textContent = 'Need at least 6 usable Motion examples and 2 Background examples; kept-only excludes unreviewed artifacts.'; }
  trainingKey = key;labelsView();if (refresh) await analyze();
}
async function openExample(id) {
  const a = annotations.find(a => a.id === id && a.label === 'Motion');if (!a) throw Error('This artifact example was removed. Undo can restore it.');
  if (!returnView && dataset) returnView = { recordingId: dataset.id, through };
  reviewRange = null;
  if (dataset?.id !== a.recordingId) await load(recordings.get(a.recordingId) || await fetchRecording(a.recordingId), { preserveReview: true });
  reviewId = id;
  const known = Math.max(a.endTimeMs, a.receivedThroughTimeMs ?? 125000);
  through = Math.min(dataset.durationMs, a.endTimeMs + 3000, known);
  reviewRange = { start: Math.max(5000, a.startTimeMs - 3000), end: through };
  $('start').value = (a.startTimeMs / 1000).toFixed(2);$('end').value = (a.endTimeMs / 1000).toFixed(2);$('kind').value = 'Motion';
  const list = artifactExamples(), index = list.findIndex(b => b.id === id), samples = Math.round((a.endTimeMs - a.startTimeMs) * dataset.ppgRateHz / 1000);
  $('sample-review').hidden = false;
  $('review-title').textContent = `Sample ${index + 1} of ${list.length} · ${clock(a.startTimeMs)}–${clock(a.endTimeMs)}`;
  $('review-info').textContent = `${a.origin === 'starter' ? 'Suggested from movement' : 'Manually labeled'} · ${a.reviewStatus === 'kept' ? 'Kept' : 'Needs review'}. ${$('kept-only').checked && a.reviewStatus !== 'kept' ? 'Not used until kept.' : 'Currently used as an example.'}`;
  labelsView();await analyze();
}
async function leaveReview() {
  const previous = returnView;reviewId = reviewRange = returnView = null;$('sample-review').hidden = true;
  if (previous && dataset.id !== previous.recordingId) await load(recordings.get(previous.recordingId) || await fetchRecording(previous.recordingId), { preserveReview: true });
  if (previous) through = previous.through;
  await analyze();
}
async function reviewStep(direction) {
  const list = artifactExamples();if (!list.length) return leaveReview();
  const index = list.findIndex(a => a.id === reviewId);await openExample(list[(Math.max(0, index) + direction + list.length) % list.length].id);
}
async function decideExample(keep) {
  const list = artifactExamples(), index = list.findIndex(a => a.id === reviewId);if (index < 0) throw Error('Open an artifact sample first.');
  checkpoint();
  if (keep) annotations = annotations.map(a => a.id === reviewId ? { ...a, reviewStatus: 'kept' } : a);
  else annotations = annotations.filter(a => a.id !== reviewId);
  saveLocal();await labelsChanged({ refresh: false });
  const remaining = artifactExamples(), unreviewed = remaining.find(a => a.id !== reviewId && a.reviewStatus !== 'kept');
  if (unreviewed) await openExample(unreviewed.id);
  else if (remaining.length) { await leaveReview();status(`Review complete: ${remaining.length} samples kept. Press Prepare, then start live replay to check the results.`); }
  else { await leaveReview();status('No artifact examples remain. Undo can restore the last tossed sample.'); }
}
async function analyze({ throughMs = through } = {}) {
  if (!dataset) return;if (checking || rendering) { pendingView = true;return; }checking = true;pendingView = false;const runGeneration = generation;
  try {
    const included = annotations.filter(a => a.label !== 'Motion' || !$('kept-only').checked || a.reviewStatus === 'kept');
    const result = await request({ kind: 'analyze', recordingId: dataset.id, throughMs, viewStartMs: reviewRange?.start ?? Math.max(5000, throughMs - Number($('window').value) * 1000), showAxes: $('axis-details').open, mode: $('run-mode').value, annotations: included, cleanup: $('cleanup').value, method: $('method').value, threshold: Number($('threshold').value) });
    if (runGeneration !== generation) return;
    latestResult = result;events = [...events.filter(e => e.endTimeMs < throughMs - 60000), ...result.events].filter(e => e.endTimeMs >= throughMs - 300000);
    const renderStarted = performance.now();await draw(result);renderMs = performance.now() - renderStarted;const replacements = result.cleaned.replacements;
    $('cleanup-status').textContent = `${replacements.filter(r => r.status === 'estimated').length} estimated · ${replacements.filter(r => r.status === 'pending').length} waiting · ${replacements.filter(r => r.status === 'masked').length} left as gaps.`;
    const method = $('cleanup').value, ready = result.calibrated && ['fir', 'reference'].includes(method);
    $('cleanup-summary').textContent = $('run-mode').value === 'tag' ? 'Tag only: readings are untouched. Switch to Tag + filter to apply cleanup.' : method === 'mask' ? 'Marked ranges are left as gaps.' : method === 'interpolate' ? 'Marked ranges use a straight-line estimate.' : ready ? 'Cleanup is ready. Green shows its estimate.' : 'No accepted weights for this method. Marked artifacts are gaps; raw data stays visible in red.';
    $('cleanup-summary').classList.toggle('ready', ready);
    const p = result.performance;$('performance').textContent = `Analysis ${p.totalMs.toFixed(1)} ms · draw ${renderMs.toFixed(1)} ms · ${(p.transferBytes / 1024).toFixed(0)} KB transferred. ${p.scanCacheHit ? 'Reused scan.' : 'New scan.'}`;
    const heldOut = !trainedIds.includes(dataset.id);
    $('result-note').textContent = !trained ? 'No active classifier. Keep an artifact example or include the suggestions, then refine. Previous model predictions have been cleared.' : `${events.length} recent matches. ${heldOut ? 'This recording has no training examples.' : 'This recording contains training examples; this is not a participant-held-out result.'} Similarity is not artifact accuracy.`;
    renderResults();status(reviewId ? 'Keep a useful example, toss a bad one, or skip without deciding.' : `${playing ? 'Playing' : 'Paused'} at ${clock(throughMs)}. ${trained ? 'Matches update as readings arrive.' : 'Prepare examples or label a range to begin.'}`);
  } finally { checking = false;if (pendingView && !busy) { pendingView = false;queueMicrotask(() => void analyze({ throughMs: latestResult?.throughMs ?? through }).catch(e => status(e.message, true))); } }
}
async function makePlot(index, host, data, series, height, select = false) {
  if (plots[index]) { const plot = plots[index], width = Math.max(280, host.clientWidth);if (plot.width !== width || plot.height !== height) plot.setSize({ width, height });plot.setData(data);return plot; }
  const options = { cursor: { drag: { x: true, y: false, setScale: false } }, width: Math.max(280, host.clientWidth), height, legend: { show: false }, series: [{}, ...series], scales: { x: { time: false } }, axes: [{ values: (_u, values) => values.map(v => clock(v * 1000)), size: 28 }, { size: 54 }], hooks: select ? { setSelect: [u => { if (!u.select.width) return;stop();$('start').value = u.posToVal(u.select.left, 'x').toFixed(2);$('end').value = u.posToVal(u.select.left + u.select.width, 'x').toFixed(2);$('label-editor').open = true; }] } : {} };
  let plot;try { plot = new GpuPlot(options, data, host);await plot.ctx?.initPromise;if (plot.ctx?.failed) throw Error('GPU unavailable'); } catch { plot?.destroy();host.replaceChildren();plot = new CanvasPlot(options, data, host); }
  plots[index] = plot;return plot;
}
async function draw(result) {
  plottedWindow = result.window;for (const plot of plots) if (plot) for (const band of plot.over.querySelectorAll('.band')) band.remove();
  const seconds = Number($('window').value), observedThrough = result.throughMs, start = reviewRange?.start ?? Math.max(5000, observedThrough - seconds * 1000);
  const dataFor = (block, values) => { const first = Math.max(0, Math.ceil((start - block.startTimeMs) * block.sampleRateHz / 1000));const times = Array.from({ length: block.channels[0].values.length - first }, (_, i) => (block.startTimeMs + (first + i) * 1000 / block.sampleRateHz) / 1000);return [times, ...values.map(v => Array.from(v.slice(first), x => Number.isFinite(x) ? x : null))]; };
  const b = result.window.streams[0], estimatedOnly = Float64Array.from(result.cleaned.values, (x, i) => result.cleaned.mask[i] === 2 ? x : NaN), ppg = dataFor(b, [b.channels[0].values, estimatedOnly]);
  await makePlot(0, $('signal-chart'), ppg, [{ label: 'Recorded PPG', stroke: '#c94f3f', width: 1 }, { label: 'Cleanup estimate', stroke: '#168363', width: 1.5 }], 290, true);
  const plot = plots[0];for (const event of events.filter(e => !reviewId && e.startTimeMs < observedThrough && e.endTimeMs > start)) { const band = document.createElement('div');band.className = 'band' + (event.label === 'Motion' ? ' artifact-band' : '');band.style.left = Math.max(0, plot.valToPos(event.startTimeMs / 1000, 'x')) + 'px';band.style.width = Math.max(0, Math.min(plot.bbox.width / devicePixelRatio, plot.valToPos(event.endTimeMs / 1000, 'x')) - Math.max(0, plot.valToPos(event.startTimeMs / 1000, 'x'))) + 'px';band.title = event.label;plot.over.append(band); }
  const example = annotations.find(a => a.id === reviewId);
  const markExample = (p, text = false) => { if (!example) return;const band = document.createElement('div');band.className = 'band inspected';const left = Math.max(0, p.valToPos(example.startTimeMs / 1000, 'x')), right = p.valToPos(example.endTimeMs / 1000, 'x');band.style.left = left + 'px';band.style.width = Math.max(0, right - left) + 'px';band.setAttribute('aria-label', `Saved artifact example ${clock(example.startTimeMs)} to ${clock(example.endTimeMs)}`);if (text) for (const [edge, time] of [['start', example.startTimeMs], ['end', example.endTimeMs]]) { const label = document.createElement('span');label.className = 'boundary ' + edge;label.textContent = `Example ${edge} ${clock(time)}`;band.append(label); }p.over.append(band); };
  markExample(plot, true);
  const motion = result.window.streams[1], axes = result.window.streams.find(b => b.streamId === 'motion-axes');
  await makePlot(1, $('reference-chart'), dataFor(motion, [motion.channels[0].values]), [{ stroke: '#8d53b1', width: 1.5 }], 110);markExample(plots[1]);
  if ($('axis-details').open && axes) { await makePlot(3, $('axes-chart'), dataFor(axes, axes.channels.map(c => c.values)), [{ stroke: '#355fc3', width: 1 }, { stroke: '#c27922', width: 1 }, { stroke: '#168363', width: 1 }], 130);markExample(plots[3]); }
  if ($('ecg-details').open) {
    const first = Math.ceil(start * dataset.ecgRateHz / 1000), last = Math.min(dataset.channels.ecg.length, Math.floor(observedThrough * dataset.ecgRateHz / 1000) + 1);
    await makePlot(2, $('ecg-chart'), [Array.from({ length: last - first }, (_, i) => (first + i) / dataset.ecgRateHz), dataset.channels.ecg.slice(first, last)], [{ stroke: '#64748b', width: 1 }], 110);markExample(plots[2]);
    const hr = empiricalEcgRate(dataset, start, observedThrough);$('ecg-summary').textContent = hr ? `ECG reference: ${hr.toFixed(1)} bpm. Used for comparison only.` : 'Not enough ECG beats in this range.';
  }
  $('time').textContent = reviewId ? `${clock(start)}–${clock(observedThrough)} · sample context` : `${clock(observedThrough)} / ${clock(dataset.durationMs)}`;
}
function renderResults() {
  if (!$('results').parentElement.open) return;
  $('results').replaceChildren();for (const event of events.slice(-24).reverse()) { const row = document.createElement('div');row.className = 'example';const text = document.createElement('span');text.textContent = `${event.label} · ${clock(event.startTimeMs)}–${clock(event.endTimeMs)} · ${(event.score * 100).toFixed(0)}/100`;const review = document.createElement('button');review.textContent = 'Review / label';review.onclick = () => { stop();$('start').value = (event.startTimeMs / 1000).toFixed(2);$('end').value = (event.endTimeMs / 1000).toFixed(2);$('kind').value = event.label === 'Motion' ? 'Motion' : 'Event';$('event-name').value = event.label; };row.append(text, review);$('results').append(row); }
}
function download(value, name = 'empirical-ppg-labels.json') { const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));const a = document.createElement('a');a.href = url;a.download = name;a.click();setTimeout(() => URL.revokeObjectURL(url), 1000); }
function validateLabels(value) {
  if (!value || value.version !== 1 || !Array.isArray(value.annotations) || value.annotations.length > 4096) throw Error('Invalid label file');
  const ids = new Set();for (const a of value.annotations) {
    if (typeof a.id !== 'string' || ids.has(a.id) || !/^s\d+_(sit|walk|run)$/.test(a.recordingId) || a.clockId !== a.recordingId + ':clock' || !Number.isFinite(a.startTimeMs) || !Number.isFinite(a.endTimeMs) || a.startTimeMs < 5000 || a.endTimeMs > 600000 || a.endTimeMs - a.startTimeMs < 500 || a.endTimeMs - a.startTimeMs > 30000 || !['human', 'starter'].includes(a.origin) || typeof a.label !== 'string' || !a.label.trim() || a.label.length > 80 || !!a.background !== (a.label === 'Background') || !Array.isArray(a.channelKeys) || !['ppg', 'motion'].every(k => a.channelKeys.includes(k))) throw Error('Invalid label interval or identity');ids.add(a.id);
    if (a.reviewStatus !== undefined && a.reviewStatus !== 'kept') throw Error('Invalid sample review status');
  }return value;
}
$('stream').onclick = async () => { if (!dataset || busy) return;if (playing) { await run(analyze);return; }if (reviewId) await run(leaveReview);if (through >= dataset.durationMs - 1000) { through = 5000;events = []; }playing = true;lastWall = performance.now();lastCheck = 0;updateActions(); };
$('load').onclick = () => run(async () => load(await fetchRecording($('dataset').value)));
$('dataset').onchange = () => run(async () => load(recordings.get($('dataset').value) || await fetchRecording($('dataset').value)));
$('restart').onclick = () => run(async () => { through = 5000;events = [];await analyze(); });
$('inspect').onclick = () => run(async () => { const t = Number($('seek').value) * 1000;if (t < 5000 || t > dataset.durationMs || !Number.isFinite(t)) throw Error('Choose a time within the recording.');through = t;events = [];await analyze(); });
$('suggest').onclick = () => run(async () => { if (through < 125000) through = Math.min(125000, dataset.durationMs - 1000);checkpoint();const proposed = empiricalMotionSuggestions(displayRecording, through);annotations.push(...proposed.filter(a => !annotations.some(b => b.id === a.id)));calibrationId = dataset.id;calibrationThroughMs = Math.min(125000, through);saveLocal();await labelsChanged({ refresh: false });const next = artifactExamples().find(a => a.reviewStatus !== 'kept') || artifactExamples()[0];if (next) await openExample(next.id); });
$('save-label').onclick = () => run(async () => { const start = Number($('start').value) * 1000, end = Number($('end').value) * 1000, label = $('kind').value === 'Event' ? $('event-name').value.trim() : $('kind').value;const item = { id: crypto.randomUUID(), recordingId: dataset.id, clockId: dataset.id + ':clock', startTimeMs: start, endTimeMs: end, label, background: label === 'Background', channelKeys: ['ppg', 'motion'], origin: 'human', receivedThroughTimeMs: through };validateLabels({ version: 1, annotations: [item] });if (end > through) throw Error('Only received data can be labeled.');if (annotations.some(a => a.recordingId === item.recordingId && a.label === item.label && a.startTimeMs === start && a.endTimeMs === end)) throw Error('That exact interval is already an example. Use Keep to review it.');checkpoint();annotations.push(item);if (!calibrationId && label === 'Motion') calibrationId = dataset.id;if (dataset.id === calibrationId) calibrationThroughMs = Math.max(calibrationThroughMs, end);saveLocal();await labelsChanged(); });
function showPrepared(result) {
  $('calibration').textContent = result.calibration ? `Fixed scalar gain ${result.calibration.gain.toPrecision(4)} from ${result.calibration.calibrationEpisodes} isolated examples.` : 'No scalar coefficients prepared.';
  const c = result.cleanup, f = c?.fir;
  $('fir-calibration').textContent = `${c?.status || 'not configured'}: ${c?.reason || 'tag only'}. ${f ? `${f.trainingEpisodes} fit / ${f.validationEpisodes} validation episodes.` : ''} These checks do not establish physiological recovery.`;
}
$('label-event').onclick = () => { $('kind').value = 'Event';$('event-name-field').hidden = false;$('save-label').click(); };
$('label-artifact').onclick = () => { $('kind').value = 'Motion';$('event-name-field').hidden = true;$('save-label').click(); };
$('save-prepared').onclick = () => run(async () => download(await request({ kind: 'export' }), 'ppg-prepared-filter.json'));
$('load-prepared').onclick = () => $('prepared-file').click();
$('prepared-file').onchange = () => run(async () => {
  const file = $('prepared-file').files[0];if (!file || file.size > 16777216) throw Error('Choose a prepared pipeline JSON under 16 MB.');
  const prepared = JSON.parse(await file.text());
  if (JSON.stringify(prepared.fitOptions?.channelKeys) !== JSON.stringify(['ppg', 'motion']) || prepared.cleanup?.options.signalChannel !== 'ppg' || prepared.cleanup.units.ppg !== 'NU') throw Error('Choose a prepared recorded-PPG filter for these channel roles and units.');
  const result = await request({ kind: 'import', prepared });
  trained = true;trainedIds = result.trainedRecordings;trainingKey = null;events = [];latestResult = null;
  if (prepared.cleanup) $('cleanup').value = prepared.cleanup.options.method;
  if (prepared.scan.method) $('method').value = prepared.scan.method;
  if (prepared.scan.threshold !== undefined) $('threshold').value = String(prepared.scan.threshold);
  showPrepared(result);labelsView();await analyze();status('Prepared weights loaded. Your saved labels have not changed. Start live replay to use the filter.');
});
$('train').onclick = () => run(async () => { if (reviewId) await leaveReview();await train(); });
$('undo').onclick = () => run(async () => { const previous = undo.pop();if (!previous) return;({ annotations, calibrationId, calibrationThroughMs } = previous);$('kept-only').checked = previous.keptOnly ?? false;saveLocal();const reviewing = previous.reviewId && annotations.some(a => a.id === previous.reviewId);await labelsChanged({ refresh: !reviewing });if (reviewing) await openExample(previous.reviewId); });
$('review-examples').onclick = () => run(async () => { const list = artifactExamples(), next = list.find(a => a.reviewStatus !== 'kept') || list[0];if (!next) throw Error('No artifact examples yet. Save a Motion label or accept the motion suggestions.');await openExample(next.id); });
$('keep-example').onclick = () => run(() => decideExample(true));$('toss-example').onclick = () => run(() => decideExample(false));
$('previous-example').onclick = () => run(() => reviewStep(-1));$('next-example').onclick = () => run(() => reviewStep(1));$('finish-review').onclick = () => run(leaveReview);
$('kept-only').onchange = () => run(async () => { checkpoint();undo.at(-1).keptOnly = !$('kept-only').checked;saveLocal();await labelsChanged({ refresh: !reviewId });if (reviewId) await openExample(reviewId); });
for (const id of ['run-mode', 'cleanup', 'method', 'threshold']) $(id).onchange = () => run(analyze);
const refreshView = () => { void analyze({ throughMs: latestResult?.throughMs ?? through }).catch(e => status(e.message, true)); };
$('window').onchange = refreshView;$('axis-details').ontoggle = refreshView;$('ecg-details').ontoggle = refreshView;
$('kind').onchange = () => { $('event-name-field').hidden = $('kind').value !== 'Event'; };
$('add-example').onclick = () => { stop();$('label-editor').open = true;$('start').focus(); };
$('export').onclick = () => download({ version: 1, annotations, calibrationId, calibrationThroughMs, keptOnly: $('kept-only').checked, ppg: $('ppg').value, motion: $('motion').value, sources: [...recordings.values()].map(d => ({ id: d.id, source: d.source })) });
$('import-labels').onclick = () => $('labels-file').click();$('labels-file').onchange = () => run(async () => { const file = $('labels-file').files[0];if (!file || file.size > 2097152) throw Error('Choose a label JSON under 2 MB.');const input = validateLabels(JSON.parse(await file.text()));checkpoint();annotations = input.annotations;calibrationId = input.calibrationId || null;calibrationThroughMs = Number(input.calibrationThroughMs) || 0;$('kept-only').checked = input.keptOnly ?? false;reviewId = reviewRange = null;$('sample-review').hidden = true;saveLocal();await labelsChanged(); });
$('import-recording').onclick = () => $('data-file').click();$('data-file').onchange = () => run(async () => { const file = $('data-file').files[0];if (!file || file.size > 16777216) throw Error('Choose a prepared recording JSON under 16 MB.');await load(JSON.parse(await file.text())); });
async function frame(now) {
  if (playing && dataset) { through = Math.min(dataset.durationMs - 1000 / dataset.ppgRateHz, through + Math.min(250, Math.max(0, now - lastWall)) * Number($('speed').value));lastWall = now;
    if (through >= dataset.durationMs - 1000 / dataset.ppgRateHz) stop();
    if (!checking && !rendering && !busy && now - lastCheck >= 500) { lastCheck = now;void analyze().catch(error => { stop();status(error.message, true); }); }
    else if (!checking && !rendering && !busy && now - lastVisual >= Math.max(100, renderMs * 4)) {
      lastVisual = now;rendering = true;const begin = performance.now();
      void draw(empiricalPreview(displayRecording, through, Number($('window').value) * 1000, latestResult, $('axis-details').open)).catch(error => { stop();status(error.message, true); }).finally(() => { renderMs = performance.now() - begin;rendering = false;if (pendingView && !busy) { pendingView = false;refreshView(); } });
    }
  }requestAnimationFrame(frame);
}
try {
  const url = URL.createObjectURL(new Blob([EMPIRICAL_WORKER_SOURCE], { type: 'text/javascript' }));worker = new Worker(url);URL.revokeObjectURL(url);
  worker.onmessage = ({ data }) => { if (!pending || pending.id !== data.id) return;const job = pending;pending = null;clearTimeout(job.timer);data.error ? job.reject(Error(data.error)) : job.resolve(data.result); };
  worker.onerror = () => { stop();if (pending) { clearTimeout(pending.timer);pending.reject(Error('Analysis worker failed; reload to restart.'));pending = null; } };
  const saved = localStorage.getItem(storageKey);if (saved) { const value = validateLabels(JSON.parse(saved));annotations = value.annotations;calibrationId = value.calibrationId;calibrationThroughMs = value.calibrationThroughMs;$('kept-only').checked = value.keptOnly ?? false; }
  const response = await fetch('empirical-ppg-data/index.json');if (!response.ok) throw Error('Dataset is optional and has not been prepared. Use fetch-empirical-ppg.py then prepare-empirical-ppg.mjs, or import a prepared JSON.');
  const index = await response.json();for (const row of index.records) { const o = document.createElement('option');o.value = row.id;o.textContent = `Person ${row.subject.replace(/^s/, '')} · ${{sit:'Sitting',walk:'Walking',run:'Running'}[row.activity] || row.activity}`;$('dataset').append(o); }$('dataset').value = 's1_walk';
  await run(async () => load(await fetchRecording('s1_walk')));
} catch (error) { status(error.message); }
requestAnimationFrame(frame);document.addEventListener('visibilitychange', () => { if (document.hidden && playing) { stop();status('Paused while this tab is hidden. Press Play to continue.'); } });
$('results').parentElement.ontoggle = () => { if ($('results').parentElement.open) renderResults(); };
window.addEventListener('pagehide', () => { worker?.terminate();for (const plot of plots) plot?.destroy(); });
