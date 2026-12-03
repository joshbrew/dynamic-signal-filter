import './heart-rate-lab.css';
import GpuPlot from 'uplot-webgpu/index.js';
import CanvasPlot from 'uplot';
import { createSignalPipelineClient } from '../src/analysis/signal-pipeline-client.js';
import { createSignalPipeline } from '../src/analysis/signal-pipeline.js';
import { signalLabels, pipelineSummary, suppliedMatches } from './signal-workflow.js';
import { corroborateHeartRateArtifacts } from './heart-rate-artifacts.js';
import { evaluateEvents } from '../src/analysis/simulator.js';
import { createHeartRateSimulation, applyHeartRateRiseGate, estimateHeartRateRiseStarts } from './heart-rate-simulation.js';
import { heartRateLiveWindow, reconcileHeartRateLiveEvents, bestHeartRateLabels, isLiveCapture, heartRateCaptureRecordings, heartRatePlaybackStep } from './heart-rate-live.js';

// The builder embeds code + chart styles + the real analysis worker in one offline HTML.
const appSnapshot = '<!doctype html>\n' + document.documentElement.outerHTML;
const $ = id => document.getElementById(id), storeKey = 'health-codec-pulse-lab-v1', presetBackupKey = storeKey + '-before-presets';
const recipe = { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', prototypesPerLabel: 4, durationCandidatesPerLabel: 33 };
const liveRecipe = { ...recipe, resamplingEdge: 'extend' };
const state = { settings: {}, annotations: [], selected: 'pulse:B', threshold: .72, rise: 12, includeRise: true, artifactLabels: [], events: [], truth: [], busy: false, undo: [], limit: 8, summary: null, scan: null, inspected: null,
  live: { active: false, through: 0, checkedThrough: 0, pending: null, generation: 0, lastCheckWall: 0, lastDrawWall: 0, maximumDurationMs: 100000, historyMs: 320000 } };
let simulation, analyzer, chart, overviewChart, motionChart, observer, workerUrl, presetBackup, playing = false, playTime = 0, lastFrame = 0, frameId, replayCursor, chartRenderer = 'uPlot';
let fitSources, prepared, plotPipeline, renderJob;
const referenceCalibration = () => prepared?.cleanup?.referenceModel;
async function preparePipeline(examples, fitRecipe = liveRecipe, sources = fitSources) {
  await resetWorker(sources, fitRecipe);
  await analyzer.fit(sources, signalLabels(examples, state.artifactLabels));
  prepared = await analyzer.export();plotPipeline?.close();plotPipeline = createSignalPipeline({ prepared });
  return pipelineSummary(prepared);
}
const timeLabel = seconds => { const n = Math.max(0, Math.round(seconds));return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0'); };
const selectedRecording = () => simulation.recordings.find(r => r.id === state.selected);
const message = (value, error = false) => { $('status').textContent = value;$('status').classList.toggle('error', error); };
const node = (tag, value, className) => { const n = document.createElement(tag);n.textContent = value;if (className) n.className = className;return n; };
const labelText = label => label === 'spike' ? 'Spike' : label === 'background' ? 'Normal / not an event' : label;
function eventLabel(value) { const label = value.trim();if (!label || label.length > 80 || label.toLowerCase() === 'background') throw Error('Enter an event name up to 80 characters, or choose “Normal / not an event.”');return label.toLowerCase() === 'spike' ? 'spike' : label; }
const scanOptions = () => ({ method: 'template', threshold: state.threshold, minMargin: (state.summary?.labels.filter(c => !c.background).length || 0) > 1 ? 0 : .02, stepMs: 500, refractoryMs: simulation.settings.scenario === 'clean' ? 8000 : 3000, allowConcurrentLabels: state.artifactLabels.length > 0 });
const rangeStart = event => event.riseStartTimeMs ?? event.startTimeMs;
function heartRateMatches(events, recording, throughTimeMs = 720000) {
  const matches = bestHeartRateLabels(applyHeartRateRiseGate(events, recording, state.rise, throughTimeMs), { allowConcurrentLabels: state.artifactLabels.length > 0 });
  const refined = corroborateHeartRateArtifacts(matches, recording, { artifactLabels: state.artifactLabels, throughTimeMs, refineBoundaries: $('motion-boundaries').checked, minimumRise: state.rise });
  return refined.map(e => !state.artifactLabels.includes(e.label) && state.includeRise ? estimateHeartRateRiseStarts([e], recording, throughTimeMs)[0] : e);
}
const baseLiveRecording = () => simulation.recordings.find(r => r.id === 'pulse:B');
const trainingRecordings = (annotations = state.annotations) => [...simulation.recordings, ...heartRateCaptureRecordings(baseLiveRecording(), annotations)];
const onSelectedRecording = annotation => annotation.recordingId === state.selected || state.selected === 'pulse:B' && isLiveCapture(annotation.recordingId);
function persist() {
  try { localStorage.setItem(storeKey, JSON.stringify(project()));$('persistence').textContent = 'Examples are saved in this browser.'; }
  catch { $('persistence').textContent = 'Browser storage is unavailable. Export a session to keep your labels.'; }
}
function project() { return { version: 1, settings: simulation.settings, annotations: state.annotations, selected: state.selected, threshold: state.threshold, rise: state.rise, includeRise: state.includeRise, artifactLabels: state.artifactLabels }; }
function checkpoint() { state.undo.push(structuredClone(project()));if (state.undo.length > 50) state.undo.shift(); }
function setupSimulation(settings, annotations) {
  simulation = createHeartRateSimulation(settings);state.settings = simulation.settings;state.truth = simulation.truth;
  state.annotations = annotations === undefined ? simulation.starters : structuredClone(annotations);state.events = [];state.summary = null;state.scan = null;state.inspected = null;
  if (annotations === undefined) state.artifactLabels = simulation.artifactLabels;
  playTime = 0;syncInputs();
}
function validateProject(input) {
  if (!input || input.version !== 1 || !Array.isArray(input.annotations) || !input.settings || !['pulse:A', 'pulse:B'].includes(input.selected)) throw Error('Choose an exported session JSON file.');
  const sim = createHeartRateSimulation(input.settings), ids = new Set(), intervals = new Set();
  for (const a of input.annotations) {
    const capture = isLiveCapture(a.recordingId), recording = sim.recordings.find(r => r.id === (capture ? 'pulse:B' : a.recordingId));
    if (!recording || typeof a.id !== 'string' || !a.id || a.id.length > 256 || capture && a.recordingId !== 'pulse:capture:' + a.id || ids.has(a.id) || a.clockId !== recording.clockId || !['human', 'starter'].includes(a.origin) || typeof a.label !== 'string' || !a.label.trim() || a.label.length > 80 || !!a.background !== (a.label === 'background') || !Array.isArray(a.channelKeys) || a.channelKeys.length !== 1 || a.channelKeys[0] !== 'heartRate' || !Number.isFinite(a.startTimeMs) || !Number.isFinite(a.endTimeMs) || a.startTimeMs < 3000 || !capture && a.endTimeMs > 717000 || a.endTimeMs > Number.MAX_SAFE_INTEGER || a.endTimeMs - a.startTimeMs < 4000 || a.endTimeMs - a.startTimeMs > 32768000) throw Error('The session contains an invalid or duplicate example.');
    ids.add(a.id);const key = [a.recordingId, a.label, a.startTimeMs, a.endTimeMs].join(':');if (intervals.has(key)) throw Error('The session repeats a labeled interval.');intervals.add(key);
  }
  if (!Number.isFinite(input.threshold) || input.threshold < .4 || input.threshold > .98 || !Number.isFinite(input.rise) || input.rise < 0 || input.rise > 40) throw Error('Invalid detector settings in session.');
  if (input.includeRise !== undefined && typeof input.includeRise !== 'boolean') throw Error('Invalid leading-rise setting.');
  if (input.artifactLabels !== undefined && (!Array.isArray(input.artifactLabels) || input.artifactLabels.length > 256 || input.artifactLabels.some(label => typeof label !== 'string' || !label.trim() || label.length > 80 || label === 'background'))) throw Error('Invalid artifact labels.');
  return input;
}
async function applyProject(input) {
  const next = validateProject(input);state.selected = next.selected;state.threshold = next.threshold;state.rise = next.rise;state.includeRise = next.includeRise ?? true;state.artifactLabels = next.artifactLabels ?? [];
  setupSimulation(next.settings, next.annotations);await resetWorker();persist();await labelsChanged();
}
function syncInputs() {
  for (const [id, key] of [['baseline', 'baseline'], ['height', 'spikeHeight'], ['noise', 'noise'], ['variation', 'variation']]) $(id).value = String(state.settings[key]);
  $('threshold').value = String(state.threshold);$('rise').value = String(state.rise);$('recording').value = state.selected;updateOutputs();
  $('include-rise').checked = state.includeRise;
  if (!state.live.active) $('window-range').textContent = 'Full recording · 12 minutes';
  updateScenarioControls();
}
function updateScenarioControls() {
  const scenario = simulation.settings.scenario;
  for (const mode of ['clean', 'motion', 'both']) $('sim-' + mode).setAttribute('aria-pressed', String(!!presetBackup && scenario === mode));
  $('restore-session').hidden = !presetBackup;
  for (const id of ['new-artifacts', 'score-test']) $(id).hidden = !presetBackup || scenario === 'clean';
  $('motion-panel').hidden = scenario === 'clean';$('benchmark-panel').hidden = scenario === 'clean';
  $('scenario-note').textContent = !presetBackup ? 'Choose a preset to start a live run. Your current session can be restored.' : scenario === 'clean' ? 'Clean signal: genuine heart-rate pulses, no motion artifacts. Cleanup off.' : scenario === 'motion' ? 'Motion artifacts only: steady baseline plus short, multi-peaked artifacts. Cleanup off.' : 'Both: genuine pulses plus motion artifacts. Red = raw, green = cleanup, dashed gray = known clean reference.';
}
function updateOutputs() {
  $('baseline-value').value = $('baseline').value + ' bpm';$('height-value').value = $('height').value + ' bpm';$('noise-value').value = Number($('noise').value).toFixed(2).replace(/0$/, '');
  $('variation-value').value = Number($('variation').value).toFixed(1);$('threshold-value').value = Math.round(Number($('threshold').value) * 100) + ' / 100';$('rise-value').value = $('rise').value + ' bpm';
}
async function resetWorker(recordings = trainingRecordings(), fitRecipe = liveRecipe) {
  fitSources = recordings;prepared = undefined;plotPipeline?.close();plotPipeline = undefined;
  analyzer?.close();plotPipeline?.close();if (workerUrl) URL.revokeObjectURL(workerUrl);
  workerUrl = URL.createObjectURL(new Blob([HEART_RATE_WORKER_SOURCE], { type: 'text/javascript' }));
  // Classic Blob workers work from file://; module workers are blocked by some browsers there.
  const worker = new Worker(workerUrl, { name: 'pulse-lab-analysis' });
  analyzer = await createSignalPipelineClient({ post: message => worker.postMessage(message), terminate: () => worker.terminate(),
    listen(received, failed) {
      const message = event => received(event.data), error = () => failed(Error('Analysis worker failed'));
      worker.addEventListener('message', message);worker.addEventListener('error', error);worker.addEventListener('messageerror', error);
      return () => { worker.removeEventListener('message', message);worker.removeEventListener('error', error);worker.removeEventListener('messageerror', error); };
    },
  }, { recipe: fitRecipe, scan: scanOptions(), cleanup: { signalChannel: 'heartRate', method: 'reference', referenceChannels: ['motion'], calibrationRecordingId: 'pulse:A', reference: { contextSamples: 3, maxLagMs: 1000 }, application: { contextSamples: 5, maxInterpolationMs: 120000 } } });
}
function setBusy(value) {
  state.busy = value;document.body.classList.toggle('busy', value);
  for (const id of ['detect', 'generate', 'add', 'recording', 'undo', 'clear', 'import', 'threshold', 'rise', 'confirm-spike', 'confirm-normal']) $(id).disabled = value;
  for (const b of document.querySelectorAll('[data-mutation], [data-inspect]')) b.disabled = value;
  $('undo').disabled = value || !state.undo.length;
  const live = state.live.active, locked = value || live && playing;
  if (live) for (const id of ['generate', 'recording', 'clear', 'import']) $(id).disabled = true;
  for (const id of ['prepare-main', 'label-event', 'label-artifact', 'load-prepared', 'save-prepared', 'detect', 'add', 'save-resume', 'threshold', 'rise', 'include-rise', 'motion-boundaries', 'confirm-spike', 'confirm-normal', 'start', 'end', 'kind']) $(id).disabled = locked;
  $('label-name').disabled = locked || $('kind').value === 'background';
  $('undo').disabled = locked || state.undo.length <= (live ? state.live.undoFloor : 0);
  for (const b of document.querySelectorAll('[data-mutation]')) { b.disabled = locked;b.title = live && playing ? 'Pause live input to save or remove examples.' : ''; }
  $('start-live').disabled = value;$('exit-live').disabled = value;$('restart-live').disabled = value;
  for (const id of ['sim-clean', 'sim-motion', 'sim-both', 'restore-session', 'new-artifacts', 'score-test']) $(id).disabled = value;
  $('review-artifact').disabled = value;
  $('save-resume').hidden = !live;
  updateLiveAction();
}
async function run(work) {
  if (state.busy) return;pause();setBusy(true);
  try { await flushLiveInput();if (renderJob) await renderJob;await work(); } catch (error) { message(error.message || 'Could not finish. Your saved examples are retained.', true); }
  finally { setBusy(false); }
}
async function labelsChanged() {
  if (renderJob) await renderJob;
  prepared = undefined;plotPipeline?.close();plotPipeline = undefined;
  state.summary = null;state.scan = null;state.events = [];clearInspection();renderExamples();
  await renderChart();renderResults();renderReadouts();
  message('Labels saved. Press Prepare labels, then start or resume live. Automatic matches never add training examples.');
}
async function trainAndScan() {
  if (state.live.active) return refineLiveModel();
  clearInspection();renderExamples();
  if (!state.annotations.some(a => !a.background)) {
    plotPipeline?.close();plotPipeline = undefined;prepared = undefined;state.events = [];state.summary = null;state.scan = null;await renderChart();renderResults();renderReadouts();
    $('duration-note').textContent = 'Save at least one example marked “Spike” before running detection.';
    message('Select a spike interval and save its label.');return;
  }
  message('Comparing your saved examples…');state.summary = await preparePipeline(state.annotations, state.annotations.some(a => isLiveCapture(a.recordingId)) ? liveRecipe : recipe, trainingRecordings());
  await scan();
}
async function scan() {
  if (!state.summary) { await renderChart();renderResults();renderReadouts();message('Prepare your saved labels before running detection.');return; }
  clearInspection();message('Looking for similar rises, both short and long…');
  const result = await analyzer.process(selectedRecording(), { scan: scanOptions(), includeScan: true });
  state.scan = result.scan;state.events = heartRateMatches(state.scan.events, selectedRecording());
  await renderChart();renderResults();renderReadouts();
  const cls = state.summary.labels.find(c => !c.background), lengths = cls?.durationsMs || [];
  $('duration-note').textContent = `Checks ${lengths.length} possible spike lengths, from ${Math.round(Math.min(...lengths) / 1000)} to ${Math.round(Math.max(...lengths) / 1000)} seconds. Uses all ${state.annotations.length} saved examples.`;
  $('backend-note').textContent = `${chartRenderer} · analysis in a worker · ${Math.round(state.scan.elapsedMs)} ms`;
  message(`Finished: ${state.events.length} possible spikes. Use “Show on chart” to check a result.`);
}
function renderReadouts() {
  const block = selectedRecording().streams[0], values = state.live.active ? heartRateLiveWindow(baseLiveRecording(), state.live.through * 1000, Math.min(300000, Math.max(1000, state.live.through * 1000))).streams[0].channels[0].values : block.channels[0].values.subarray(60 * block.sampleRateHz, 780 * block.sampleRateHz);
  $('average').textContent = Math.round(values.reduce((sum, x) => sum + x, 0) / values.length);$('found').textContent = state.events.length;
  $('received-note').textContent = state.live.active ? `${timeLabel(state.live.through)} elapsed · average over recent data` : 'Recording duration: 12 min';$('example-caption').textContent = state.live.active ? 'Examples used' : 'Saved examples';
  $('example-count').textContent = state.live.active ? state.summary?.annotations ?? 0 : state.annotations.length;$('model-note').textContent = state.live.active ? 'Saved examples from earlier and current data' : state.annotations.some(onSelectedRecording) ? 'Includes saved examples from this recording' : 'No saved examples from this recording';
  $('found-note').textContent = `Shape match at least ${Math.round(state.threshold * 100)}/100; rise at least ${state.rise} bpm`;
  if ($('show-truth').checked) {
    const truth = state.truth.filter(t => t.recordingId === state.selected), comparable = state.events.map(e => ({ ...e, label: 'event' })), targets = truth.map(t => ({ ...t, label: 'event' }));
    const quality = evaluateEvents(comparable, targets);
    $('evaluation').textContent = state.live.active ? `${state.events.length} recent matches · repeating fake data` : truth.length ? `Found ${quality.truePositives} of ${truth.length} added spikes · ${quality.falsePositives} extra matches` : `No fake spikes added · ${state.events.length} matches`;
  } else $('evaluation').textContent = 'Added spikes hidden';
}
function renderInspection() {
  const event = state.inspected === null ? undefined : state.events[state.inspected];
  $('inspection').hidden = !event;
  $('chart-title').textContent = event ? `Heart rate — result ${state.inspected + 1}` : 'Heart rate';
  const view = state.live.active ? state.live.detailRange : event ? { min: Math.max(0, rangeStart(event) / 1000 - 20), max: Math.min(720, event.endTimeMs / 1000 + 20) } : null;
  $('view-note').textContent = event && view ? `Detail: ${timeLabel(view.min)}–${timeLabel(view.max)}. Blue shading is the matched interval; orange marks its highest reading.` : state.live.active ? 'Overview: the last 5 minutes. Detail: up to 30 seconds. Blue shading is a matched interval; the blue outline selects the detail view.' : 'Red line: heart rate. Blue shading: an interval resembling a saved example. Orange marker: its highest reading.';
  $('close-inspection').textContent = state.live.active ? 'Back to latest 30 seconds' : 'Back to full recording';
  for (const row of $('results').querySelectorAll('[data-detection]')) {
    const selected = event && Number(row.dataset.detection) === state.inspected;
    row.classList.toggle('is-inspected', !!selected);row.setAttribute('aria-selected', String(!!selected));
    row.querySelector('[data-inspect]')?.setAttribute('aria-pressed', String(!!selected));
  }
  if (!event) return;
  $('inspection-context').textContent = 'The blue shaded area is the interval that matched your example, not a guarantee of the whole pulse’s exact beginning and end. Hatching extends back toward the rise when enough stable baseline and sustained-rise samples are available; the original matching window and score stay unchanged. Saving this result includes the hatched part. To label a whole pulse, also check the return to the usual rate.' + (state.live.active ? ' The overview shows the whole range; the detail view shows up to 30 seconds. The start/end fields include the estimated leading rise, when available.' : ' Context on either side shows what happened before and after the range.') + ' Viewing does not save a label.';
  $('inspection-title').textContent = `Result ${state.inspected + 1}: ${timeLabel(event.startTimeMs / 1000)}–${timeLabel(event.endTimeMs / 1000)} (${Math.round((event.endTimeMs - event.startTimeMs) / 1000)} seconds) · ${labelText(event.label)}`;
  $('confirm-spike').textContent = event.label === 'spike' ? 'Label as spike' : `Save as ${labelText(event.label)}`;
  $('inspection-summary').textContent = (event.riseStartTimeMs !== undefined ? `Estimated leading rise: ${timeLabel(event.riseStartTimeMs / 1000)} (${event.onsetBaselineSamples} baseline readings and ${event.onsetRiseSamples} sustained-rise readings). ` : '') + `Matched interval: ${timeLabel(event.startTimeMs / 1000)}–${timeLabel(event.endTimeMs / 1000)}. Peak within that interval: ${timeLabel(event.peakTimeMs / 1000)}, at ${Math.round(event.peakBpm)} beats per minute (about ${Math.round(event.riseBpm)} above the usual rate just before the match).`;
  $('inspection-score').textContent = `Shape match: ${(event.score * 100).toFixed(1)} / 100. The model matched your saved “${labelText(event.label)}” examples. The score describes shape similarity, not the chance that an event is real.` + (event.firstSeenAtMs !== undefined ? ` First noticed when incoming time reached ${timeLabel(event.firstSeenAtMs / 1000)}. ${event.liveStatus === 'updating' ? 'The estimated range can still change as more readings arrive.' : 'The range was rechecked with more readings.'}` : '');
  if (event.motionEvidence) { const m = event.motionEvidence;$('inspection-score').textContent += ` Accelerometer: ${m.confirmed ? 'corroborates motion' : m.reason.replaceAll('-', ' ')}; correlation ${m.correlation?.toFixed(2) ?? '—'}, RMS ${m.rms?.toFixed(2) ?? '—'} g, lag ${m.lagMs ?? '—'} ms (${m.samples} paired readings). This is supporting evidence, not proof.`; }
  if (event.matchingWindow) $('inspection-score').textContent += ` Shape was matched at ${timeLabel(event.matchingWindow.startTimeMs / 1000)}–${timeLabel(event.matchingWindow.endTimeMs / 1000)}; the displayed artifact range follows the connected motion episode (${event.motionBoundaryStatus}).`;
  if (state.artifactLabels.includes(event.label)) $('inspection-context').textContent = 'Brown shading is the proposed artifact range. With motion refinement enabled, it follows the connected movement until the accelerometer becomes quiet. The original shape-matching window is listed above. Review both traces, then save this interval as an artifact or label it normal to correct the model. Saving is explicit; inspection never trains automatically.';
}
function clearInspection() { state.inspected = null;renderInspection();overlay(); }
function showFullRecording() {
  if (state.live.active) { void pauseForLabels();return; }
  pause();clearInspection();chart?.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);chart?.setScale('x', { min: 0, max: 720 });
  void renderMotionChart([0, 720]).catch(error => message(error.message, true));
  if (state.live.active) void flushLiveInput();
}
async function inspectDetection(index) {
  let event = state.events[index];if (!event || !chart || state.busy) return;
  pause();const id = event.liveId;
  await flushLiveInput();index = id ? state.events.findIndex(item => item.liveId === id) : index;event = state.events[index];if (!event) return;
  pause();state.inspected = index;playTime = Math.max(0, rangeStart(event) / 1000 - 20);
  $('start').value = (rangeStart(event) / 1000).toFixed(1);$('end').value = (event.endTimeMs / 1000).toFixed(1);$('kind').value = state.artifactLabels.includes(event.label) ? 'artifact' : 'spike';$('label-name').value = labelText(event.label);setBusy(state.busy);
  $('live').textContent = `Replay starts at ${timeLabel(playTime)}`;
  chart.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
  if (state.live.active) {
    const end = Math.min(state.live.through, (event.endTimeMs - event.startTimeMs > 28000 ? (event.peakTimeMs ?? event.startTimeMs + 15000) / 1000 + 15 : event.endTimeMs / 1000 + 1)), start = Math.max(0, Math.min(event.startTimeMs / 1000 - 1, end - 30));
    state.live.detailRange = { min: Math.max(start, end - 30), max: end };$('follow-live').checked = false;await renderChart();
  } else { const end = Math.min(720, event.endTimeMs / 1000 + 20);chart.setScale('x', { min: playTime, max: end });await renderMotionChart([playTime, end]); }
  renderInspection();overlay();
  $('chart-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });$('inspection-title').focus({ preventScroll: true });
}
function overlay() {
  $('truth-legend').hidden = !$('show-truth').checked;
  if (chart) drawBands(chart);if (overviewChart && state.live.active) drawBands(overviewChart, true);
  moveReplayCursor();
}
function drawBands(plot, overview = false) {
  plot.over.querySelectorAll('.band, .peak-marker').forEach(n => n.remove());
  const truth = [];
  if ($('show-truth').checked) {
    if (state.live.active) {
      const firstCycle = Math.max(0, Math.floor((state.live.through - 360) / 720)), lastCycle = Math.floor(state.live.through / 720);
      for (let cycle = firstCycle; cycle <= lastCycle; cycle++) for (const e of state.truth.filter(t => t.recordingId === 'pulse:B')) truth.push({ ...e, startTimeMs: e.startTimeMs + cycle * 720000, endTimeMs: e.endTimeMs + cycle * 720000 });
    } else truth.push(...state.truth);
  }
  const groups = [[state.events, 'detected'], [state.annotations.filter(a => !a.background), 'label'], [truth, 'truth']];
  for (const [events, cls] of groups) for (const e of events) {
    if (cls === 'detected' && state.artifactLabels.includes(e.label) && !e.motionEvidence?.confirmed && e !== state.events[state.inspected]) continue;
    if (!(e.recordingId === state.selected || cls === 'label' && onSelectedRecording(e)) || state.live.active && (e.startTimeMs > state.live.through * 1000 || cls === 'label' && e.endTimeMs > state.live.through * 1000)) continue;
    const endTimeMs = state.live.active ? Math.min(e.endTimeMs, state.live.through * 1000) : e.endTimeMs;
    const left = plot.valToPos(e.startTimeMs / 1000, 'x'), right = plot.valToPos(endTimeMs / 1000, 'x');
    const riseLeft = cls === 'detected' ? plot.valToPos(rangeStart(e) / 1000, 'x') : left;
    if (right < 0 || riseLeft > plot.over.clientWidth) continue;
    if (cls === 'detected' && e.riseStartTimeMs !== undefined && left >= 0 && riseLeft <= plot.over.clientWidth) {
      const riseBand = node('div', '', 'band leading-rise');riseBand.style.left = riseLeft + 'px';riseBand.style.width = Math.max(0, left - riseLeft) + 'px';riseBand.setAttribute('aria-label', 'Estimated leading rise at ' + timeLabel(e.riseStartTimeMs / 1000));
      if (!overview && state.inspected !== null && e === state.events[state.inspected]) riseBand.append(node('span', 'Rise ' + timeLabel(e.riseStartTimeMs / 1000), 'boundary rise-boundary'));
      plot.over.append(riseBand);
    }
    const inspected = !overview && cls === 'detected' && state.inspected !== null && e === state.events[state.inspected];
    const band = node('div', '', 'band ' + cls + (state.artifactLabels.includes(e.label) ? e.motionEvidence?.confirmed ? ' artifact-band' : ' unconfirmed-artifact' : '') + (e.liveStatus === 'updating' ? ' updating' : '') + (inspected ? ' inspected' : state.inspected !== null && cls === 'detected' ? ' dimmed' : ''));band.style.left = left + 'px';band.style.width = Math.max(0, right - left) + 'px';
    if (cls === 'detected') band.setAttribute('aria-label', `${labelText(e.label)} matched interval ${timeLabel(e.startTimeMs / 1000)} to ${timeLabel(e.endTimeMs / 1000)}${e.liveStatus === 'updating' ? ', still updating' : ''}`);
    if (inspected) band.append(node('span', 'Match start ' + timeLabel(e.startTimeMs / 1000), 'boundary start'), node('span', 'Match end ' + timeLabel(e.endTimeMs / 1000), 'boundary end'));
    else if (cls === 'detected' && Math.min(right, plot.over.clientWidth) - Math.max(left, 0) >= 70) { const label = node('span', labelText(e.label) + ' · match' + (e.liveStatus === 'updating' ? ' (updating)' : ''), 'event-name');label.style.left = Math.max(3, 3 - left) + 'px';label.style.maxWidth = Math.max(0, Math.min(right, plot.over.clientWidth) - Math.max(left, 0) - 8) + 'px';band.append(label); }
    plot.over.append(band);
    if (cls === 'detected' && Number.isFinite(e.peakTimeMs)) {
      const peakLeft = plot.valToPos(e.peakTimeMs / 1000, 'x');
      if (peakLeft >= 0 && peakLeft <= plot.over.clientWidth) {
        const marker = node('div', '', 'peak-marker' + (state.inspected !== null && e !== state.events[state.inspected] ? ' dimmed' : ''));marker.style.left = peakLeft + 'px';marker.setAttribute('aria-label', 'Highest reading in matched interval at ' + timeLabel(e.peakTimeMs / 1000));
        if (inspected) marker.append(node('span', 'Peak ' + timeLabel(e.peakTimeMs / 1000), 'peak-caption'));
        plot.over.append(marker);
      }
    }
  }
  if (overview && state.live.detailRange) {
    const r = state.live.detailRange, left = plot.valToPos(r.min, 'x'), right = plot.valToPos(r.max, 'x'), selected = node('div', '', 'band detail-window');selected.style.left = left + 'px';selected.style.width = Math.max(1, right - left) + 'px';plot.over.append(selected);
  }
}
function renderChart() { return renderJob ||= drawChart().finally(() => { renderJob = undefined; }); }
async function drawChart() {
  const recording = selectedRecording(), block = recording.streams[0], values = block.channels[0].values.subarray(60 * block.sampleRateHz, 780 * block.sampleRateHz);
  let data;
  if (state.live.active) {
    if ($('follow-live').checked && state.inspected === null || !state.live.detailRange) state.live.detailRange = { min: Math.max(0, state.live.through - 30), max: Math.max(30, state.live.through) };
    data = await liveViewData(state.live.detailRange);
  } else data = await artifactChartData([Float64Array.from({ length: values.length }, (_, i) => i / block.sampleRateHz), values]);
  if (chart) {
    chart.setData(data, !state.live.active);
    if (state.live.active) {
      const { min, max } = state.live.detailRange;chart.setScale('x', { min, max });$('window-range').textContent = `${timeLabel(min)}–${timeLabel(max)} · detail view`;
      $('window-range').dataset.spanSeconds = String(max - min);$('window-range').dataset.startSeconds = String(min);$('window-range').dataset.endSeconds = String(max);
      await renderOverview();
    }
    await renderMotionChart(data[0]);overlay();return;
  }
  const options = { width: Math.max(250, $('heart-chart').clientWidth), height: 290, legend: { show: false }, padding: [15, 12, 0, 0],
    cursor: { drag: { x: true, y: false, setScale: false } }, select: { show: true },
    series: [{}, { label: 'Heart rate', stroke: '#c94f3f', width: 1.8, points: { show: false } }, { label: 'Filtered estimate', stroke: '#14826f', width: 2, points: { show: false }, spanGaps: false }, { label: 'Known clean reference', stroke: '#6b7280', width: 1.5, dash: [5, 4], points: { show: false } }],
    axes: [{ stroke: '#a39ca8', grid: { stroke: '#f1eef1', width: 1 }, ticks: { show: false }, size: 35, gap: 12, font: '10px system-ui', values: (_u, splits) => splits.map(timeLabel) }, { stroke: '#a39ca8', grid: { stroke: '#f1eef1', width: 1 }, ticks: { show: false }, size: 38, gap: 12, font: '10px system-ui', values: (_u, splits) => splits.map(n => Math.round(n)) }],
    scales: { x: { time: false, min: 0, max: 720 }, y: { range: (_u, min, max) => [Math.floor(Math.min(45, min - 8) / 10) * 10, Math.ceil(Math.max(130, max + 8) / 10) * 10] } },
    hooks: { draw: [overlay], setSelect: [plot => { if (plot.select.width < 3) return;
      if (state.live.active && playing) { pause();$('follow-live').checked = false;void flushLiveInput(); }
      if (state.inspected !== null) clearInspection();
      $('start').value = Math.max(3, plot.posToVal(plot.select.left, 'x')).toFixed(1);$('end').value = (Math.floor(Math.min(state.live.active ? state.live.through : 717, plot.posToVal(plot.select.left + plot.select.width, 'x')) * 10) / 10).toFixed(1);
    }] },
  };
  // Both renderers are embedded. File:// and browsers without WebGPU use the Canvas fallback.
  if (navigator.gpu) {
    try { chart = new GpuPlot(options, data, $('heart-chart'));await chart.ctx?.initPromise;if (chart.ctx?.failed) throw Error('GPU chart failed');chartRenderer = 'uplot-webgpu'; }
    catch { chart?.destroy();chart = undefined;$('heart-chart').replaceChildren(); }
  }
  if (!chart) { chart = new CanvasPlot(options, data, $('heart-chart'));chartRenderer = 'uPlot Canvas'; }
  observer = new ResizeObserver(() => { chart.setSize({ width: Math.max(250, $('heart-chart').clientWidth), height: 290 });overviewChart?.setSize({ width: Math.max(250, $('overview-chart').clientWidth), height: 120 });if (motionChart && !$('motion-panel').hidden) motionChart.setSize({ width: Math.max(250, $('motion-chart').clientWidth), height: 110 });overlay(); });observer.observe($('heart-chart'));
  replayCursor = node('div', '', 'replay-cursor');replayCursor.hidden = true;chart.over.append(replayCursor);overlay();
  await renderMotionChart(data[0]);
}
function liveViewData(range) {
  const fs = 2, first = Math.ceil(range.min * fs) / fs, count = Math.max(2, Math.ceil((range.max - first) * fs) + 1);
  const observed = Math.min(range.max, state.live.through), window = heartRateLiveWindow(baseLiveRecording(), observed * 1000, Math.max(1000, (observed - range.min) * 1000 + 1000)).streams[0];
  const times = Float64Array.from({ length: count }, (_, i) => first + i / fs);
  const readings = Array.from(times, t => { if (t > state.live.through) return null;const index = Math.round((t * 1000 - window.startTimeMs) * fs / 1000);return window.channels[0].values[index] ?? null; });
  return artifactChartData([times, readings]);
}
async function artifactChartData(data) {
  const source = state.live.active ? heartRateLiveWindow(selectedRecording(), state.live.through * 1000, Math.max(state.live.historyMs, 300000)) : selectedRecording(), block = source.streams[0];
  if (!$('artifact-enabled').checked || !state.artifactLabels.length || !plotPipeline) {
    $('artifact-status').textContent = state.artifactLabels.length ? 'Cleanup off. Raw data is unchanged.' : 'Label a range as “Artifact to filter” to enable learned cleanup. Use a distinct name such as “Motion artifact.”';
    renderArtifactBenchmark(source);return addCleanReference([...data, Array(data[0].length).fill(null)]);
  }
  const human = state.annotations.filter(a => onSelectedRecording(a) && (!state.live.active || a.endTimeMs <= state.live.through * 1000)).map(a => ({ ...a, recordingId: source.id }));
  const automatic = state.events.filter(e => !state.artifactLabels.includes(e.label) || (!$('motion-assisted').checked || e.motionEvidence?.confirmed) && (!$('motion-boundaries').checked || ['bounded', 'pending'].includes(e.motionBoundaryStatus)));
  const intervals = [...automatic.map(e => ({ ...e, type: state.artifactLabels.includes(e.label) ? 'artifact' : 'event', startTimeMs: rangeStart(e) })), ...suppliedMatches(human, source, prepared)];
  const method = $('artifact-method').value, model = method === 'reference' ? referenceCalibration() : null;
  const result = (await plotPipeline.process(source, { mode: 'filter', cleanupMethod: method, matches: intervals,
    receivedThroughTimeMs: state.live.active ? state.live.through * 1000 : 720000 })).output;
  const filtered = Array.from(data[0], t => {
    if (state.live.active && t > state.live.through) return null;
    const index = Math.round((t * 1000 - block.startTimeMs) * block.sampleRateHz / 1000), value = result.values[index];return Number.isFinite(value) ? value : null;
  });
  const estimated = result.replacements.filter(r => r.status === 'estimated').length, pending = result.replacements.filter(r => r.status === 'pending').length, masked = result.replacements.length - estimated - pending;
  const explanation = method === 'reference' ? model ? `Motion coupling learned from ${model.calibrationEpisodes} isolated A examples; its strength stays fixed when a real peak overlaps. Green subtracts predicted motion instead of drawing a line across the peak.` : 'Reference subtraction needs an accelerometer and at least 3 consistent, isolated motion examples in A. Gaps are shown until calibrated.' : 'Green is an interpolation estimate, not recovered measurements.';
  $('artifact-status').textContent = `${estimated} estimated sections · ${pending} waiting for clean readings · ${masked} masked. ${explanation} Raw red data stays unchanged. Unknown or changing motion coupling can still leave distortion.`;
  $('artifact-status').dataset.estimated = String(estimated);$('artifact-status').dataset.pending = String(pending);
  renderArtifactBenchmark(source, result);
  return addCleanReference([...data, filtered]);
}
function renderArtifactBenchmark(source, result) {
  if (simulation.settings.scenario === 'clean') return;
  const block = source.streams[0], through = state.live.active ? state.live.through * 1000 : 720000, from = state.live.active ? Math.max(0, through - 300000) : 0;
  const targets = [], firstCycle = state.live.active ? Math.floor(from / 720000) : 0, lastCycle = state.live.active ? Math.floor(through / 720000) : 0;
  for (let cycle = firstCycle; cycle <= lastCycle; cycle++) for (const e of simulation.truth.filter(e => e.recordingId === source.id && state.artifactLabels.includes(e.label))) {
    const t = { ...e, startTimeMs: e.startTimeMs + cycle * 720000, endTimeMs: e.endTimeMs + cycle * 720000 };if (t.startTimeMs >= from && t.endTimeMs <= through) targets.push(t);
  }
  const predictions = state.events.filter(e => state.artifactLabels.includes(e.label) && e.motionBoundaryStatus !== 'pending' && e.startTimeMs >= from && e.endTimeMs <= through && (!$('motion-assisted').checked || e.motionEvidence?.confirmed) && (!$('motion-boundaries').checked || e.motionBoundaryStatus === 'bounded'));
  const quality = evaluateEvents(predictions, targets), clean = simulation.cleanRecordings.find(r => r.id === source.id).streams[0];
  let rawError = 0, filteredError = 0, count = 0, missing = 0, artifactSamples = 0, coveredSamples = 0, quietSamples = 0, quietChanged = 0;
  for (let i = 0; i < block.channels[0].values.length; i++) {
    const t = block.startTimeMs + i * 1000 / block.sampleRateHz;if (t < from || t > through) continue;
    const index = Math.round(((state.live.active ? t % 720000 : t) - clean.startTimeMs) * clean.sampleRateHz / 1000), target = clean.channels[0].values[index], raw = block.channels[0].values[i], filtered = result ? result.values[i] : raw;
    if (!Number.isFinite(target) || !Number.isFinite(raw)) continue;
    const injected = Math.abs(raw - target) > 1e-7;
    if (injected) { artifactSamples++;if (result?.mask[i]) coveredSamples++; } else { quietSamples++;if (result?.mask[i]) quietChanged++; }
    if (!Number.isFinite(filtered)) { missing++;continue; }rawError += (raw - target) ** 2;filteredError += (filtered - target) ** 2;count++;
  }
  const trainingCount = state.summary?.labels.find(c => c.label === 'Motion artifact')?.examples ?? state.annotations.filter(a => a.label === 'Motion artifact' && a.recordingId === 'pulse:A').length;
  $('benchmark-training').textContent = `${trainingCount} motion examples from A · B test seed ${simulation.settings.motionTestSeed}`;
  $('benchmark-detections').textContent = `${quality.truePositives}/${targets.length} complete artifacts found · ${quality.falseNegatives} missed · ${quality.falsePositives} extra matches`;
  $('benchmark-error').textContent = count ? `Error from known clean signal: raw ${Math.sqrt(rawError / count).toFixed(2)} → filtered ${Math.sqrt(filteredError / count).toFixed(2)} bpm RMSE · ${missing} masked/pending samples excluded from both errors.` : 'Waiting for received readings.';
  $('benchmark-samples').textContent = `Artifact samples covered: ${artifactSamples ? (100 * coveredSamples / artifactSamples).toFixed(1) : '0.0'}% · Clean samples changed: ${quietSamples ? (100 * quietChanged / quietSamples).toFixed(1) : '0.0'}%. These checks use simulator truth only for evaluation.`;
  $('benchmark-scope').textContent = (state.live.active ? 'Scores the latest five minutes of received data; ongoing artifacts are not counted as complete. ' : 'Scores the full 12-minute recording. ') + (state.summary?.trainingRecordingIds.some(id => id === source.id || isLiveCapture(id)) ? 'This recording has training examples, so this is not a held-out test.' : 'B uses separately generated artifacts; no B labels or clean reference enter training. Same 12-minute source repeats during live play.');
}
async function renderMotionChart(times) {
  if ($('motion-panel').hidden) return;
  const block = selectedRecording().streams.find(b => b.streamId === 'acceleration');if (!block) return;
  $('sampling-note').textContent = `Signal: ${selectedRecording().streams[0].sampleRateHz} Hz · Accelerometer: ${block.sampleRateHz} Hz · Classifier: ${recipe.analysisRateHz} Hz. Correlation pairs readings by timestamp; it requires at least 8 pairs.`;
  const range = { min: times[0], max: times.at(-1) }, first = Math.ceil(range.min * block.sampleRateHz) / block.sampleRateHz;
  const nativeTimes = Float64Array.from({ length: Math.max(2, Math.floor((range.max - first) * block.sampleRateHz) + 1) }, (_, i) => first + i / block.sampleRateHz);
  const values = Array.from(nativeTimes, t => state.live.active && t > state.live.through ? null : block.channels[0].values[Math.round(((state.live.active ? t % 720 : t) - block.startTimeMs / 1000) * block.sampleRateHz)] ?? null), data = [nativeTimes, values];
  if (!motionChart) {
    const options = { width: Math.max(250, $('motion-chart').clientWidth), height: 110, legend: { show: false }, series: [{}, { label: 'Dynamic acceleration', stroke: '#8d53b1', width: 1.5, points: { show: false } }], scales: { x: { time: false }, y: { range: (_u, _min, max) => [0, Math.max(.2, max * 1.1)] } }, axes: [{ values: (_u, splits) => splits.map(timeLabel), size: 25, font: '10px system-ui' }, { size: 38, font: '10px system-ui' }] };
    if (chartRenderer === 'uplot-webgpu') { try { motionChart = new GpuPlot(options, data, $('motion-chart'));await motionChart.ctx?.initPromise;if (motionChart.ctx?.failed) throw Error('Motion chart GPU unavailable'); } catch { motionChart?.destroy();motionChart = undefined;$('motion-chart').replaceChildren(); } }
    if (!motionChart) motionChart = new CanvasPlot(options, data, $('motion-chart'));
  } else motionChart.setData(data, false);
  motionChart.setScale('x', range);
}
function addCleanReference(data) {
  const show = simulation.settings.scenario === 'both', reference = simulation.cleanRecordings.find(r => r.id === state.selected).streams[0];
  const values = Array.from(data[0], t => {
    if (!show || state.live.active && t > state.live.through) return null;
    const sourceTime = state.live.active ? t % 720 : t;
    return reference.channels[0].values[Math.round((sourceTime - reference.startTimeMs / 1000) * reference.sampleRateHz)] ?? null;
  });
  $('clean-reference-legend').hidden = !show;
  return [...data, values];
}
async function renderOverview() {
  const range = { min: Math.max(0, state.live.through - 300), max: Math.max(30, state.live.through) }, data = await liveViewData(range);
  $('overview-range').textContent = `${timeLabel(range.min)}–${timeLabel(range.max)}`;$('overview-range').dataset.spanSeconds = String(range.max - range.min);
  if (!overviewChart) {
    const options = { width: Math.max(250, $('overview-chart').clientWidth), height: 120, legend: { show: false }, padding: [6, 12, 0, 0],
      cursor: { drag: { x: true, y: false, setScale: false } }, select: { show: true }, scales: { x: { time: false } },
      series: [{}, { label: 'Heart rate overview', stroke: '#b85d50', width: 1.2, points: { show: false } }, { label: 'Filtered estimate', stroke: '#14826f', width: 1.5, points: { show: false }, spanGaps: false }, { label: 'Known clean reference', stroke: '#6b7280', width: 1.5, dash: [5, 4], points: { show: false } }],
      axes: [{ stroke: '#657083', size: 28, font: '10px system-ui', grid: { show: false }, ticks: { show: false }, values: (_u, splits) => splits.map(timeLabel) }, { show: false }],
      hooks: { draw: [plot => drawBands(plot, true)], setSelect: [plot => { if (plot.select.width < 3) return;
        const left = plot.posToVal(plot.select.left, 'x'), right = plot.posToVal(plot.select.left + plot.select.width, 'x');
        void run(async () => { const end = Math.min(state.live.through, right), start = Math.max(0, end - Math.min(30, Math.max(4, right - left)));
          clearInspection();state.live.detailRange = { min: start, max: end };$('follow-live').checked = false;
          $('start').value = Math.max(3, start).toFixed(1);$('end').value = (Math.floor(end * 10) / 10).toFixed(1);await renderChart();message('Paused on the selected range. Name the pattern, then save and resume.');
        });
      }] },
    };
    if (chartRenderer === 'uplot-webgpu') {
      try { overviewChart = new GpuPlot(options, data, $('overview-chart'));await overviewChart.ctx?.initPromise;if (overviewChart.ctx?.failed) throw Error('Overview GPU unavailable'); }
      catch { overviewChart?.destroy();overviewChart = undefined;$('overview-chart').replaceChildren(); }
    }
    if (!overviewChart) overviewChart = new CanvasPlot(options, data, $('overview-chart'));
  } else overviewChart.setData(data, false);
  overviewChart.setScale('x', range);drawBands(overviewChart, true);
}
function renderResults() {
  const target = $('results');target.replaceChildren();
  $('first-seen-heading').hidden = !state.live.active;
  for (const [index, event] of state.events.entries()) {
    const row = document.createElement('tr'), actions = node('div', '', 'result-actions');
    row.dataset.detection = String(index);row.dataset.startTimeMs = String(event.startTimeMs);
    row.dataset.eventLabel = event.label;row.append(node('td', labelText(event.label) + (state.artifactLabels.includes(event.label) ? ' · artifact' : ''), 'pattern-name'));
    if (event.motionEvidence) row.firstElementChild.append(node('small', event.motionEvidence.confirmed ? `Motion supported${event.motionBoundaryStatus ? ' · ' + event.motionBoundaryStatus : ''}` : 'Motion not corroborated', 'live-range-status'));
    row.append(node('td', event.riseStartTimeMs === undefined ? '—' : timeLabel(event.riseStartTimeMs / 1000)));
    row.append(...[timeLabel(event.startTimeMs / 1000), timeLabel(event.endTimeMs / 1000), Math.round((event.endTimeMs - event.startTimeMs) / 1000) + ' s', timeLabel(event.peakTimeMs / 1000), Math.round(event.peakBpm) + ' bpm', '+' + Math.round(event.riseBpm), (event.score * 100).toFixed(1) + ' / 100'].map(value => node('td', value)));
    const firstSeen = node('td', event.firstSeenAtMs === undefined ? '—' : timeLabel(event.firstSeenAtMs / 1000));firstSeen.hidden = !state.live.active;
    if (event.firstSeenAtMs !== undefined) firstSeen.append(node('small', event.liveStatus === 'updating' ? 'Range still updating' : 'Range rechecked', 'live-range-status'));
    row.append(firstSeen);
    for (const [label, background, className] of [[event.label === 'spike' ? 'Label as spike' : `Save as ${labelText(event.label)}`, false, 'accept'], ['Label as normal', true, 'reject']]) {
      const button = node('button', label, className);button.dataset.mutation = 'true';button.setAttribute('aria-label', (background ? 'Label result as normal ' : 'Label result as spike ') + (index + 1));
      button.disabled = state.busy || state.live.active && playing;if (state.live.active && playing) button.title = 'Pause live input to save an example.';
      button.onclick = () => run(async () => { await addAnnotation(rangeStart(event), event.endTimeMs, background, event.label); });actions.append(button);
    }
    const focus = node('button', 'Show on chart', 'quiet');focus.dataset.inspect = 'true';focus.setAttribute('aria-label', 'Show result ' + (index + 1) + ' on chart');focus.onclick = () => inspectDetection(index);
    actions.prepend(focus);const cell = document.createElement('td');cell.append(actions);row.append(cell);target.append(row);
  }
  if (!state.events.length) { const row = document.createElement('tr'), cell = node('td', state.live.active ? state.summary ? 'No matches yet. Pause and save more examples to refine detection.' : 'No event examples yet. Pause, select at least four seconds, and save an event name.' : state.summary ? 'No rises passed the shape-match and minimum-rise settings.' : 'Save at least one event example to start.', 'empty');cell.colSpan = state.live.active ? 11 : 10;row.append(cell);target.append(row); }
  renderInspection();
}
function renderExamples() {
  $('label-count').textContent = String(state.annotations.length);$('examples').replaceChildren();
  for (const a of state.annotations.slice(-state.limit).reverse()) {
    const row = node('div', '', 'example'), description = document.createElement('div');
    description.append(node('strong', labelText(a.label) + (state.artifactLabels.includes(a.label) ? ' · artifact' : '')), node('small', `${a.recordingId.endsWith('A') ? 'A' : 'B'} · ${timeLabel(a.startTimeMs / 1000)}–${timeLabel(a.endTimeMs / 1000)} · ${Math.round((a.endTimeMs - a.startTimeMs) / 1000)} s${a.origin === 'starter' ? ' · included example' : ''}`));
    const remove = node('button', '×');remove.dataset.mutation = 'true';remove.setAttribute('aria-label', 'Remove example ' + a.id);remove.onclick = () => run(async () => { checkpoint();state.annotations = state.annotations.filter(row => row.id !== a.id);persist();await labelsChanged(); });
    row.append(description, remove);$('examples').append(row);
  }
  if (!state.annotations.length) $('examples').append(node('p', 'No labeled intervals.', 'empty'));
  $('more').hidden = state.annotations.length <= state.limit;
}
async function addAnnotation(startTimeMs, endTimeMs, background = false, name = $('label-name').value) {
  const recording = selectedRecording(), label = background ? 'background' : eventLabel(name);
  if (!Number.isFinite(startTimeMs) || !Number.isFinite(endTimeMs) || startTimeMs < 3000 || !state.live.active && endTimeMs > 717000 || endTimeMs - startTimeMs < 4000 || endTimeMs - startTimeMs > 32768000) throw Error('Choose a valid range at least 4 seconds long.');
  if (state.live.active && endTimeMs > state.live.through * 1000) throw Error('Choose data that has already arrived. Future time ranges cannot be used as examples.');
  if (state.annotations.some(a => onSelectedRecording(a) && a.label === label && Math.abs(a.startTimeMs - startTimeMs) < 1 && Math.abs(a.endTimeMs - endTimeMs) < 1)) { if (state.live.active) { message('This range is already labeled. Prepare to use it.');return; }throw Error('That interval is already an example. Try another occurrence.'); }
  checkpoint();const id = crypto.randomUUID();state.annotations.push({ id, recordingId: state.live.active ? 'pulse:capture:' + id : recording.id, clockId: recording.clockId, label, background, startTimeMs, endTimeMs, channelKeys: ['heartRate'], origin: 'human' });
  if (!background && $('kind').value === 'artifact' && !state.artifactLabels.includes(label)) state.artifactLabels.push(label);
  persist();await labelsChanged();
}
function pause() { playing = false;cancelAnimationFrame(frameId);$('play').textContent = state.live.active ? '▶ Resume live' : '▶ Replay';if (replayCursor) replayCursor.hidden = true;renderLiveProgress();setBusy(state.busy); }
function moveReplayCursor() { if (!chart || !replayCursor) return;replayCursor.style.left = chart.valToPos(playTime, 'x') + 'px'; }
function download(name, content, type) { const url = URL.createObjectURL(new Blob([content], { type })), a = document.createElement('a');a.href = url;a.download = name;a.click();setTimeout(() => URL.revokeObjectURL(url), 2000); }
function renderLiveProgress() {
  const live = state.live;if (!live.active) return;
  $('live-progress').textContent = `${playing ? 'Live input' : 'Paused'}: ${timeLabel(live.through)} · looping data`;
  $('live-progress').dataset.throughSeconds = live.through.toFixed(3);
  $('live-check-note').textContent = `Last checked through ${timeLabel(live.checkedThrough)}. ${live.checks ? `Last check: ${Math.round(live.lastCheckMs)} ms · ${live.checks} checks.` : 'Waiting for enough readings.'}`;
  const latest = heartRateLiveWindow(baseLiveRecording(), live.through * 1000, 1000).streams[0].channels[0].values;
  $('live').textContent = `${Math.round(latest.at(-1))} bpm · ${timeLabel(live.through)} · ${$('speed').value}×`;
  updateLiveAction();
}
function updateLiveAction() {
  const active = state.live.active;
  const text = !active ? '▶ Start live' : playing ? '■ Pause & label' : '▶ Resume live';
  $('start-live').textContent = text;$('start-live').setAttribute('aria-label', !active ? 'Start live' : playing ? 'Pause and label' : 'Resume live');$('start-live').classList.toggle('is-running', active && playing);
  $('workflow-note').textContent = !active ? 'Label → prepare → run. Pause to add examples, then prepare again.' : playing ? 'Pause whenever you want to label the visible data.' : 'Select a range, enter its name, then save and resume.';
  $('selection-help').textContent = (active ? playing ? 'Press “Pause & label” to select and label data.' : 'Paused: drag across a pattern, name it, then choose “Save & resume live.”' : 'Drag to select a range, or enter start and end times. Save an event or artifact, then press Prepare labels.') + ' Your label covers the entire selected range. For a whole pulse, include the rise and return to the usual rate. For more than 30 seconds, enter start/end times.';
}
function setLiveControls() {
  $('live-panel').hidden = !state.live.active;$('exit-live').hidden = !state.live.active;
  $('overview-panel').hidden = !state.live.active;$('detail-heading').hidden = !state.live.active;
  $('restart-live').hidden = !state.live.active;$('play').hidden = state.live.active;
  $('full').textContent = state.live.active ? 'Latest 30 seconds' : 'Show full recording';
  $('play').disabled = false;
  if (!state.live.active) { $('play').textContent = '▶ Replay';$('window-range').textContent = 'Full recording · 12 minutes';$('live').textContent = 'Preview · 0:00'; }
  for (const id of ['start', 'end']) { if (state.live.active) $(id).removeAttribute('max');else $(id).max = id === 'start' ? '719' : '720'; }
  setBusy(state.busy);
}
async function flushLiveInput() {
  const live = state.live, generation = live.generation;
  if (live.pending) await live.pending;
  if (live.active && generation === live.generation && live.through > live.checkedThrough) await queueLiveCheck(true);
}
function queueLiveCheck(force = false, fullHistory = false) {
  const live = state.live;if (!live.active) return Promise.resolve();if (live.pending) return live.pending;
  if (!force && live.through - live.checkedThrough < 2) return Promise.resolve();
  const generation = live.generation, throughTimeMs = live.through * 1000, started = performance.now();live.lastCheckWall = started;
  renderLiveProgress();
  const pending = (async () => {
    const window = heartRateLiveWindow(selectedRecording(), throughTimeMs, fullHistory ? Math.max(1000, Math.min(600000, throughTimeMs + 60000)) : live.historyMs);
    // Overwrite only the bounded B input window; A examples/model remain in the worker.
    if (!state.summary) {
      live.checkedThrough = throughTimeMs / 1000;live.lastCheckMs = performance.now() - started;live.checks++;
      await renderChart();renderResults();renderReadouts();renderLiveProgress();return;
    }
    const result = await analyzer.process(window, { scan: scanOptions(), includeScan: true, receivedThroughTimeMs: throughTimeMs });
    if (!live.active || generation !== live.generation) return;
    const beforeCount = state.events.length;
    state.scan = result.scan;
    state.events = reconcileHeartRateLiveEvents(state.events, heartRateMatches(state.scan.events, window, throughTimeMs), { throughTimeMs, windowStartMs: window.streams[0].startTimeMs, maximumDurationMs: live.maximumDurationMs, filterContextMs: 0 }).filter(e => e.endTimeMs >= throughTimeMs - Math.max(300000, live.historyMs));
    live.checkedThrough = throughTimeMs / 1000;live.lastCheckMs = performance.now() - started;live.maximumCheckMs = Math.max(live.maximumCheckMs || 0, live.lastCheckMs);live.checks++;
    await renderChart();renderReadouts();renderLiveProgress();
    const signature = JSON.stringify(state.events.map(e => [e.liveId, e.startTimeMs, e.endTimeMs, e.riseStartTimeMs, e.score.toFixed(3), e.liveStatus, e.motionBoundaryStatus, e.motionEvidence?.reason]));
    if (signature !== live.eventSignature) { live.eventSignature = signature;renderResults(); }
    $('backend-note').textContent = `${chartRenderer} · rolling checks in a worker · ${Math.round(live.lastCheckMs)} ms last check`;
    if (beforeCount !== state.events.length) message(`Live: ${state.events.length} possible spikes marked at their earlier time ranges. Automatic marks do not add training examples.`);
  })().catch(error => { if (generation === live.generation) { pause();message(error.message || 'Live check failed. Exit live mode to restart.', true); } }).finally(() => { if (live.pending === pending) live.pending = null; });
  live.pending = pending;return pending;
}
async function startLiveSimulation() {
  state.threshold = Number($('threshold').value);state.rise = Number($('rise').value);
  // Starting/restarting input never refits. Prepare explicitly or run raw until labeled.
  const summary = prepared ? pipelineSummary(prepared) : null;
  const live = state.live;live.previousSelected = live.active ? live.previousSelected : state.selected;live.generation++;
  live.undoFloor = state.undo.length;
  live.active = true;live.through = 0;live.checkedThrough = 0;live.checks = 0;live.lastCheckMs = 0;live.maximumCheckMs = 0;live.eventSignature = '';live.lastDrawWall = 0;live.detailRange = null;
  live.maximumDurationMs = summary ? Math.max(...summary.labels.flatMap(cls => cls.durationsMs)) : 100000;live.historyMs = 2 * live.maximumDurationMs + 120000;
  state.selected = 'pulse:B';state.summary = summary;state.events = [];state.scan = null;state.inspected = null;playTime = 0;
  $('recording').value = state.selected;$('follow-live').checked = true;renderInspection();renderResults();renderReadouts();setLiveControls();await renderChart();
  $('duration-note').textContent = summary ? `Uses ${summary.annotations} prepared examples. Starting input does not refit. Pause, label and Prepare to update.` : 'No classifier yet. Pause and label a received pattern to start detecting it.';
  message('Live simulation started. Waiting for enough readings to recognize a spike.');await queueLiveCheck(true);beginPlayback();
}
async function startScenario(scenario, testSeed = simulation.settings.motionTestSeed) {
  if (!presetBackup) {
    presetBackup = structuredClone(project());
    try { localStorage.setItem(presetBackupKey, JSON.stringify(presetBackup)); } catch { /* In-memory restore remains available. */ }
  }
  state.live.active = false;state.live.generation++;state.selected = 'pulse:B';
  setupSimulation({ seed: simulation.settings.seed, motionTestSeed: testSeed, scenario });state.artifactLabels = simulation.artifactLabels;
  state.threshold = .72;state.rise = 8;syncInputs();
  $('artifact-enabled').checked = scenario === 'both';$('artifact-method').value = 'reference';$('kind').value = 'spike';$('label-name').value = 'Spike';
  renderExamples();
  if (state.annotations.some(a => !a.background)) await preparePipeline(state.annotations, liveRecipe, [simulation.recordings[0]]);
  else await resetWorker([simulation.recordings[0]]);
  await startLiveSimulation();persist();updateScenarioControls();
}
async function restorePresetSession() {
  if (!presetBackup) return;
  const previous = presetBackup;state.live.active = false;state.live.generation++;state.undo = [];
  setLiveControls();await applyProject(previous);presetBackup = undefined;
  try { localStorage.removeItem(presetBackupKey); } catch { /* The restored project is still usable. */ }
  $('artifact-enabled').checked = true;await renderChart();updateScenarioControls();
  message('Your previous session and saved examples are restored.');
}
async function refineLiveModel() {
  clearInspection();renderExamples();const live = state.live;
  const examples = state.annotations.filter(a => a.recordingId === 'pulse:A' || isLiveCapture(a.recordingId) || a.recordingId === 'pulse:B' && a.endTimeMs <= live.through * 1000);
  const past = heartRateLiveWindow(selectedRecording(), Math.min(live.through, 720) * 1000, 840000);
  const sources = [simulation.recordings.find(r => r.id === 'pulse:A'), past, ...heartRateCaptureRecordings(baseLiveRecording(), examples)];
  message('Updating the classifier from your saved examples…');
  const summary = examples.some(a => !a.background) ? await preparePipeline(examples, liveRecipe, sources) : null;
  state.summary = summary;state.events = [];state.inspected = null;live.eventSignature = '';live.generation++;
  live.maximumDurationMs = summary ? Math.max(...summary.labels.flatMap(cls => cls.durationsMs)) : 100000;live.historyMs = 2 * live.maximumDurationMs + 120000;
  await queueLiveCheck(true, true);renderResults();renderReadouts();
  $('duration-note').textContent = summary ? `Updated using ${summary.annotations} examples. Event names: ${summary.labels.filter(c => !c.background).map(c => labelText(c.label)).join(', ')}.` : 'Save an event example to start classifying patterns.';
  message(summary ? 'Classifier updated. Resume live to use these labels on incoming data.' : 'No event examples yet. Select a pattern and give it a name.');
}
async function pauseForLabels() {
  pause();await flushLiveInput();clearInspection();$('follow-live').checked = true;await renderChart();$('follow-live').checked = false;
  $('start').value = Math.max(3, state.live.through - 30).toFixed(1);$('end').value = (Math.floor(state.live.through * 10) / 10).toFixed(1);
  setBusy(state.busy);message('Paused. Select a range on the graph, enter its name, then save and resume.');
}
async function exitLiveSimulation() {
  const live = state.live;live.active = false;live.generation++;state.selected = live.previousSelected || 'pulse:B';state.events = [];state.summary = null;state.inspected = null;
  playTime = 0;$('recording').value = state.selected;setLiveControls();await resetWorker();await trainAndScan();
}
function beginPlayback() {
  if (playing) return;
  if (state.live.active && state.inspected !== null) clearInspection();
  if (state.live.active) { state.live.detailRange = null;$('follow-live').checked = true;chart?.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false); }
  if (!state.live.active && playTime >= 720) playTime = 0;
  playing = true;lastFrame = performance.now();$('play').textContent = state.live.active ? 'Ⅱ Pause live' : 'Ⅱ Pause';if (replayCursor) replayCursor.hidden = false;
  const failed = error => { pause();message('Playback stopped: ' + (error.message || 'Could not update the graph. Try resuming.'), true); };
  const tick = now => {
    if (!playing) return;
    try {
    const next = heartRatePlaybackStep(state.live.active ? state.live.through : playTime, lastFrame, now, Number($('speed').value), state.live.active ? state.live.checkedThrough + 30 : 720);lastFrame = next.lastFrameMs;
    if (state.live.active) {
      const live = state.live;
      // Bounded coalescing/backpressure: never queue checks or skip arbitrarily far ahead.
      live.through = next.timeSeconds;playTime = live.through;
      if (!live.pending && now - live.lastCheckWall >= 120 && live.through - live.checkedThrough >= 2) void queueLiveCheck(true);
      if (now - live.lastDrawWall >= 100) { live.lastDrawWall = now;void renderChart().catch(failed);renderReadouts();renderLiveProgress(); }
    } else {
      playTime = next.timeSeconds;
      const block = selectedRecording().streams[0], value = block.channels[0].values[Math.min(block.channels[0].values.length - 1, Math.floor((playTime - block.startTimeMs / 1000) * block.sampleRateHz))];
      $('live').textContent = `${Math.round(value)} bpm · ${timeLabel(playTime)} · ${speed}×`;
      if (playTime >= 720) { pause();return; }
    }
    moveReplayCursor();frameId = requestAnimationFrame(tick);
    } catch (error) { failed(error); }
  };frameId = requestAnimationFrame(tick);renderLiveProgress();setBusy(state.busy);
}
for (const id of ['baseline', 'height', 'noise', 'variation', 'threshold', 'rise']) $(id).oninput = updateOutputs;
for (const scenario of ['clean', 'motion', 'both']) $('sim-' + scenario).onclick = () => run(() => startScenario(scenario));
$('restore-session').onclick = () => run(restorePresetSession);
$('new-artifacts').onclick = () => run(() => startScenario(simulation.settings.scenario, (simulation.settings.motionTestSeed + 1) >>> 0));
$('score-test').onclick = () => run(async () => { if (state.live.active) await exitLiveSimulation();else await scan();$('benchmark-panel').scrollIntoView({ block: 'nearest' }); });
$('motion-boundaries').onchange = () => run(async () => { if (state.live.active) { state.events = [];await queueLiveCheck(true);renderResults(); } else await scan(); });
$('review-artifact').onclick = async () => { try {
  const candidates = state.events.map((e, index) => ({ e, index })).filter(({ e }) => state.artifactLabels.includes(e.label) && !state.annotations.some(a => onSelectedRecording(a) && Math.max(0, Math.min(a.endTimeMs, e.endTimeMs) - Math.max(a.startTimeMs, e.startTimeMs)) > .6 * Math.min(a.endTimeMs - a.startTimeMs, e.endTimeMs - e.startTimeMs)));
  candidates.sort((a, b) => Number(!!a.e.motionEvidence?.confirmed) - Number(!!b.e.motionEvidence?.confirmed) || a.e.score - b.e.score);
  if (candidates.length) await inspectDetection(candidates.find(c => c.index !== state.inspected)?.index ?? candidates[0].index);else message('No unreviewed artifact matches. Run more input or generate an unseen set.');
} catch (error) { message(error.message || 'Could not open the artifact for review.', true); } };
$('generate').onclick = () => run(async () => {
  checkpoint();const settings = { seed: (simulation.settings.seed + 1) >>> 0, baseline: Number($('baseline').value), spikeHeight: Number($('height').value), noise: Number($('noise').value), variation: Number($('variation').value), scenario: simulation.settings.scenario };
  setupSimulation(settings);await resetWorker();persist();await trainAndScan();
});
$('label-event').onclick = () => { $('kind').value = 'spike';$('add').click(); };
$('label-artifact').onclick = () => { $('kind').value = 'artifact';if ($('label-name').value.toLowerCase() === 'spike') $('label-name').value = 'Motion artifact';$('add').click(); };
$('prepare-main').onclick = () => $('detect').click();
$('detect').onclick = () => run(async () => { state.threshold = Number($('threshold').value);state.rise = Number($('rise').value);persist();await trainAndScan(); });
$('include-rise').onchange = () => run(async () => { state.includeRise = $('include-rise').checked;persist();if (state.live.active) { state.events = [];await queueLiveCheck(true);renderResults(); } else await scan(); });
$('add').onclick = () => run(async () => { await addAnnotation(Number($('start').value) * 1000, Number($('end').value) * 1000, $('kind').value === 'background'); });
$('save-resume').onclick = () => run(async () => { await addAnnotation(Number($('start').value) * 1000, Number($('end').value) * 1000, $('kind').value === 'background');await trainAndScan();beginPlayback(); });
$('kind').onchange = () => { if ($('kind').value === 'artifact' && $('label-name').value === 'Spike') $('label-name').value = 'Motion artifact';setBusy(state.busy); };
for (const id of ['artifact-enabled', 'artifact-method', 'motion-assisted']) $(id).onchange = () => { void renderChart().catch(error => message(error.message, true)); };
$('recording').onchange = () => run(async () => { state.selected = $('recording').value;persist();playTime = 0;await scan(); });
$('show-truth').onchange = () => { overlay();renderReadouts(); };
for (const id of ['start', 'end']) $(id).oninput = () => { if (state.inspected !== null) clearInspection(); };
$('full').onclick = showFullRecording;$('close-inspection').onclick = showFullRecording;
for (const [id, background] of [['confirm-spike', false], ['confirm-normal', true]]) $(id).onclick = () => { const event = state.events[state.inspected];if (state.inspected !== null && event) void run(async () => addAnnotation(rangeStart(event), event.endTimeMs, background, event.label)); };
$('zoom').onclick = () => { const min = Number($('start').value), max = Number($('end').value);if (Number.isFinite(min) && max > min) { clearInspection();if (state.live.active) { pause();$('follow-live').checked = false;const end = Math.min(state.live.through, max);state.live.detailRange = { min: Math.max(0, min, end - 30), max: end };void renderChart(); }else { const range = { min: Math.max(0, min - 10), max: Math.min(720, max + 10) };chart?.setScale('x', range);void renderMotionChart([range.min, range.max]).catch(error => message(error.message, true)); } } };
$('play').onclick = () => { if (playing) { pause();void flushLiveInput(); }else beginPlayback(); };
$('start-live').onclick = () => { if (!state.live.active) void run(startLiveSimulation);else if (playing) void run(pauseForLabels);else beginPlayback(); };
$('restart-live').onclick = () => run(startLiveSimulation);$('exit-live').onclick = () => run(exitLiveSimulation);
$('follow-live').onchange = () => { if (state.live.active) void renderChart(); };
$('export-detections').onclick = () => download('heart-rate-live-detections.json', JSON.stringify({ version: 1, recordingId: state.selected, seenThroughTimeMs: state.live.through * 1000, checkedThroughTimeMs: state.live.checkedThrough * 1000, checkCount: state.live.checks, maximumCheckMs: state.live.maximumCheckMs, modelId: state.summary?.id, threshold: state.threshold, minimumRiseBpm: state.rise, events: state.events }, null, 2), 'application/json');
$('undo').onclick = () => run(async () => { const previous = state.undo.pop();if (!previous) return;if (state.live.active) { state.annotations = previous.annotations;state.threshold = previous.threshold;state.rise = previous.rise;state.includeRise = previous.includeRise ?? true;state.artifactLabels = previous.artifactLabels ?? [];syncInputs();persist();await labelsChanged(); }else await applyProject(previous); });
$('clear').onclick = () => run(async () => { checkpoint();state.annotations = [];persist();await labelsChanged(); });
$('more').onclick = () => { state.limit += 20;renderExamples(); };
$('export').onclick = () => download('heart-rate-session.json', JSON.stringify(project(), null, 2), 'application/json');
$('import').onclick = () => $('project-file').click();
$('project-file').onchange = () => run(async () => {
  const file = $('project-file').files[0];if (!file || file.size > 4 * 1024 * 1024) throw Error('Choose a session JSON file smaller than 4 MB.');
  const input = validateProject(JSON.parse(await file.text()));checkpoint();await applyProject(input);$('project-file').value = '';
});
$('save-prepared').onclick = () => run(async () => {
  if (!prepared) throw Error('Prepare labels first.');download('heart-rate-prepared-filter.json', JSON.stringify(await analyzer.export()), 'application/json');
});
$('load-prepared').onclick = () => $('prepared-file').click();
$('prepared-file').onchange = () => run(async () => {
  const file = $('prepared-file').files[0];if (!file || file.size > 16777216) throw Error('Choose a prepared pipeline JSON under 16 MB.');
  const next = JSON.parse(await file.text()), validated = createSignalPipeline({ prepared: next });
  // This demo expects BPM + motion roles. Other pipelines belong in their own examples.
  if (JSON.stringify(next.fitOptions.channelKeys) !== JSON.stringify(['heartRate']) || next.cleanup?.options.signalChannel !== 'heartRate' || next.cleanup.units.heartRate !== 'bpm') { validated.close();throw Error('Choose a prepared BPM pipeline for this simulator.'); }
  const worker = new Worker(workerUrl, { name: 'pulse-lab-analysis' });
  const loaded = await createSignalPipelineClient({ post: message => worker.postMessage(message), terminate: () => worker.terminate(), listen(received, failed) {
    const message = e => received(e.data), error = () => failed(Error('Analysis worker failed'));
    worker.addEventListener('message', message);worker.addEventListener('error', error);
    return () => { worker.removeEventListener('message', message);worker.removeEventListener('error', error); };
  } }, { prepared: next });
  analyzer.close();analyzer = loaded;plotPipeline?.close();plotPipeline = validated;prepared = next;
  if (next.scan.threshold !== undefined) { state.threshold = next.scan.threshold;$('threshold').value = String(state.threshold);updateOutputs(); }
  state.artifactLabels = Object.keys(next.labelTypes).filter(k => next.labelTypes[k] === 'artifact');state.summary = pipelineSummary(next);state.events = [];
  if (state.live.active) await queueLiveCheck(true);else await scan();
  message('Loaded fixed prepared weights. Saved labels are unchanged. Start or resume live to apply them.');
});
$('save-app').onclick = () => download('heart-rate-test.html', appSnapshot, 'text/html');
document.addEventListener('visibilitychange', () => { if (document.hidden) { pause();void flushLiveInput(); } });
window.addEventListener('pagehide', () => { state.live.active = false;state.live.generation++;pause();observer?.disconnect();chart?.destroy();overviewChart?.destroy();motionChart?.destroy();analyzer?.close();plotPipeline?.close();if (workerUrl) URL.revokeObjectURL(workerUrl); });

await run(async () => {
  let saved;
  try { const backup = localStorage.getItem(presetBackupKey);if (backup) presetBackup = validateProject(JSON.parse(backup)); } catch { /* A corrupt backup does not prevent opening the current session. */ }
  try { const data = localStorage.getItem(storeKey);if (data) saved = validateProject(JSON.parse(data)); } catch { message('Could not restore the saved session. Starting with fresh generated data.'); }
  if (saved) { state.selected = saved.selected;state.threshold = saved.threshold;state.rise = saved.rise;state.includeRise = saved.includeRise ?? true;state.artifactLabels = saved.artifactLabels ?? []; }
  setupSimulation(saved?.settings || {}, saved?.annotations);await resetWorker();persist();await labelsChanged();
});
