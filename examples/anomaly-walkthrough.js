import './anomaly-walkthrough.css';
import GpuPlot from 'uplot-webgpu/index.js';
import CanvasPlot from 'uplot';
import { renderWelcomeExplainer, renderDatasetMap, renderStepExplainer } from './anomaly-walkthrough-explainer.js';
const $ = id => document.getElementById(id), routes = [0, 3, 4, 5, 6], names = ['Label', 'Train', 'Review', 'Refine', 'Test'];
let worker, pending, requestId = 0, busy = false, step = 0, meta, selection, annotations = [], initialResult, finalResult, reviewIndex = 0, reviewDecision = null, plots = [], packet, fullView = false, previewRange, viewStage = 'refined', replaying = false, replayTime = 0, lastFrame = 0, lastDraw = 0, painting = false;
let labelTypes = {}, selectedExtraIds = new Set(), finalExplanationKey;
const clock = t => `${Math.floor(Math.max(0, t) / 60000)}:${String(Math.floor(Math.max(0, t) / 1000) % 60).padStart(2, '0')}`;
const status = (text, error = false) => { $('status').textContent = text;$('status').classList.toggle('error', error); };
const button = (label, action, primary = false, blocked = false) => { const b = document.createElement('button');b.textContent = label;b.className = primary ? 'primary' : '';b.dataset.blocked = String(blocked);b.disabled = busy || blocked;b.onclick = () => run(action);return b; };
function request(command) {
  if (pending) return Promise.reject(Error('Wait for the current action.'));
  return new Promise((resolve, reject) => { const id = ++requestId, timer = setTimeout(() => { pending = null;worker.terminate();reject(Error('Analysis timed out. Start over to restart the worker.')); }, 30000);pending = { id, timer, resolve, reject };worker.postMessage({ id, command }); });
}
function stopReplay() { replaying = false;$('replay').textContent = '▶ Replay analyzed result'; }
function lock(value) { busy = value;for (const b of document.querySelectorAll('button')) b.disabled = value || b.dataset.blocked === 'true';for (const input of document.querySelectorAll('input,select')) input.disabled = value; }
async function run(action) {
  if (busy) return;stopReplay();lock(true);
  try { if (pending || painting) await new Promise(resolve => { const poll = () => pending || painting ? setTimeout(poll, 16) : resolve();poll(); });await action(); }
  catch (error) { status(error.message, true); }
  finally { lock(false); }
}
async function start() {
  let sources;
  if ($('mode').value === 'recorded') {
    status('Loading the prepared local recordings…');
    const load = async id => { const response = await fetch(`empirical-ppg-data/${id}.json`);if (!response.ok) throw Error('The optional recordings are not prepared. Use the simulation, or prepare the dataset from the recorded-data tool.');return response.json(); };
    const [A, C] = await Promise.all([load('s1_walk'), load('s2_walk')]);sources = { A, C };
  }
  worker?.terminate();const workerUrl = URL.createObjectURL(new Blob([WALKTHROUGH_WORKER_SOURCE], { type: 'text/javascript' }));worker = new Worker(workerUrl);URL.revokeObjectURL(workerUrl);
  worker.onmessage = ({ data }) => { if (pending?.id !== data.id) return;const job = pending;pending = null;clearTimeout(job.timer);data.error ? job.reject(Error(data.error)) : job.resolve(data.result); };
  worker.onerror = () => { if (pending) { clearTimeout(pending.timer);pending.reject(Error('Analysis worker failed. Start over to retry.'));pending = null; } };
  meta = await request({ kind: 'start', mode: $('mode').value, sources });selection = null;annotations = [];initialResult = finalResult = null;reviewIndex = 0;reviewDecision = null;viewStage = 'refined';
  labelTypes = meta.labelTypes;selectedExtraIds = new Set();finalExplanationKey = null;
  $('welcome').hidden = true;$('lesson').hidden = false;$('data-notes').textContent = meta.notes;
  $('source-link').replaceChildren();if (meta.mode === 'recorded') { const link = document.createElement('a');link.href = 'https://physionet.org/content/pulse-transit-time-ppg/1.1.0/';link.textContent = 'PhysioNet source and dataset license';$('source-link').append(link); }
  await go(0);
}
function examples() {
  $('example-count').textContent = `${annotations.length} saved label${annotations.length === 1 ? '' : 's'}. C has no labels.`;$('examples').replaceChildren();
  for (const a of annotations) { const row = document.createElement('div');row.className = 'annotation';row.textContent = a.background ? 'Background / ignore' : `${labelTypes[a.label] === 'artifact' ? 'Artifact' : 'Event'}: ${a.label}`;const sub = document.createElement('small');sub.textContent = `${a.recordingId.replace('lesson:', '')} · ${clock(a.startTimeMs)}–${clock(a.endTimeMs)}`;row.append(sub);$('examples').append(row); }
}
function validRange(range) { return range && range.endTimeMs - range.startTimeMs >= meta.minimumSelectionMs && range.endTimeMs - range.startTimeMs <= 120000 && range.startTimeMs >= meta.ranges.A[0] && range.endTimeMs <= meta.ranges.A[1]; }
function selectionValid() { return validRange(selection); }
function explain() {
  if (!meta || !packet) return;
  const key = step === 6 ? JSON.stringify(finalResult.comparison) : null;
  if (key && key === finalExplanationKey) return;
  finalExplanationKey = key;
  const range = step === 4 ? initialResult.B.events[reviewIndex] : step === 5 ? previewRange : selection || meta.focus;
  renderStepExplainer($('step-explainer'), { step, packet, range, annotations: step === 3 ? initialResult?.annotations || annotations : annotations, selectedCount: document.querySelectorAll('[name="extra-example"]:checked').length, hasSelection: !!selection, labelName: $('label-name')?.value, reviewDecision, first: finalResult?.comparison.initial, refined: finalResult?.comparison.refined, mode: meta.mode });
}
function rangeFields(range) {
  const fields = document.createElement('div');fields.className = 'range-fields';
  for (const [key, label] of [['startTimeMs', 'Start (s)'], ['endTimeMs', 'End (s)']]) { const l = document.createElement('label');l.textContent = label;const input = document.createElement('input');input.type = 'number';input.step = '.5';input.value = String(range[key] / 1000);input.id = key === 'startTimeMs' ? 'range-start' : 'range-end';input.oninput = () => { selection = { startTimeMs: Number($('range-start').value) * 1000, endTimeMs: Number($('range-end').value) * 1000 };selectionChanged(); };l.append(input);fields.append(l); }
  return fields;
}
async function saveLabel(kind) {
  const result = await request({ kind: 'label', labelKind: kind, ...selection, name: kind === 'normal' ? undefined : $('label-name').value.trim() || undefined });annotations = result.annotations;labelTypes = result.labelTypes;initialResult = finalResult = null;
  await go(0);$('step-feedback').textContent = `Saved ${kind === 'normal' ? 'background' : kind}. Add another example or continue to training.`;
}
function selectionChanged() {
  for (const b of document.querySelectorAll('[data-label-action]')) { b.dataset.blocked = String(!selectionValid());b.disabled = !selectionValid(); }
  $('step-feedback').textContent = selectionValid() ? `Selected ${clock(selection.startTimeMs)}–${clock(selection.endTimeMs)}. Choose Event or Artifact.` : `Choose ${meta.minimumSelectionMs / 1000}–120 seconds inside data A.`;markRanges();explain();
}
function text(value, tag = 'p') { const p = document.createElement(tag);p.textContent = value;return p; }
async function go(next) {
  const changedStep = next !== step;step = next;fullView = false;previewRange = null;viewStage = 'refined';
  const phase = routes.indexOf(step);$('steps').replaceChildren();names.forEach((name, i) => { const li = text(`${i + 1}. ${name}`, 'li');li.className = i === phase ? 'current' : i < phase ? 'done' : '';if (i === phase) li.setAttribute('aria-current', 'step');$('steps').append(li); });
  $('back').dataset.blocked = String(phase === 0);$('step-count').textContent = `Step ${phase + 1} of ${names.length}`;
  $('result-panel').hidden = step !== 6;$('step-controls').replaceChildren();$('step-feedback').textContent = '';
  const reviewed = ['event', 'artifact', 'normal'].includes(reviewDecision);renderDatasetMap($('dataset-map'), step, reviewed);
  const titles = { 0: 'Label events and artifacts', 3: 'Train from your labels', 4: 'Review the suggestions', 5: 'Choose what to add', 6: 'Check separate data' };
  const descriptions = { 0: 'Select a time range, then label a real event or an unwanted artifact. Add as many examples as you need.', 3: 'Learn which patterns to recognize. Cleanup is calibrated separately from artifact examples and the movement reference.', 4: 'A suggestion can be a real event, an artifact, or neither. Your decision is added only when you retrain.', 5: 'Choose extra examples or your B correction, then train again. Nothing is added automatically.', 6: 'Compare the first and updated models on the same recording C. Event templates are never pasted into the cleaned signal.' };
  $('step-title').textContent = `${phase + 1}. ${titles[step]}`;$('step-description').textContent = descriptions[step];
  $('dataset-badge').textContent = step < 4 ? 'A · training data' : step === 4 ? 'B · review data' : step === 5 ? (reviewed ? 'A + reviewed B · refinement' : 'A · refinement') : 'C · separate test';
  $('explanation').textContent = 'Event = a real pattern to recognize. Artifact = unwanted measurement distortion. Event labels help avoid mixed calibration examples; cleanup estimates the artifact from the reference, without forcing an event-shaped answer.';
  const controls = $('step-controls');
  if (step === 0) {
    const hints = document.createElement('div');hints.className = 'tools';
    const choose = range => async () => { selection = { startTimeMs: range.startTimeMs, endTimeMs: range.endTimeMs };await go(0); };
    if (meta.eventExample) hints.append(button('Show event example', choose(meta.eventExample)));
    hints.append(button('Show artifact example', choose(meta.focus)));controls.append(hints, rangeFields(selection || meta.focus));
    const label = document.createElement('label');label.textContent = 'Optional name';const input = document.createElement('input');input.id = 'label-name';input.maxLength = 80;input.placeholder = 'Use the default name';label.append(input);controls.append(label);
    const actions = document.createElement('div');actions.className = 'tools label-actions';
    for (const [kind, caption] of [['event', 'Label event'], ['artifact', 'Label artifact']]) { const b = button(caption, () => saveLabel(kind), false, !selectionValid());b.dataset.labelAction = kind;b.className = 'label-' + kind;actions.append(b); }controls.append(actions);
    const optional = document.createElement('details');optional.className = 'optional-background';const summary = text('Optional: background / ignore', 'summary');optional.append(summary, text('Use a background example if there is a pattern you want the detector to ignore. It is not a clean target for reconstruction.'));
    optional.append(button('Show quiet example', choose(meta.normal)));const background = button('Label background', () => saveLabel('normal'), false, !selectionValid());background.dataset.labelAction = 'normal';optional.append(background);controls.append(optional);
    controls.append(button('Next: train →', () => go(3), true, !annotations.some(a => !a.background)));
    $('step-feedback').textContent = selectionValid() ? `Selected ${clock(selection.startTimeMs)}–${clock(selection.endTimeMs)}. Choose Event or Artifact.` : 'Drag on the graph or show an example range, then choose a label.';
  } else if (step === 3) {
    controls.append(button('Train & find matches →', async () => { status('Training on your A labels and analyzing B…');initialResult = await request({ kind: 'train' });annotations = initialResult.annotations;labelTypes = initialResult.labelTypes;reviewIndex = 0;reviewDecision = null;await go(4); }, true));
  } else if (step === 4) {
    const events = initialResult.B.events;controls.append(text(`${initialResult.B.stats.eventMatches} event suggestions · ${initialResult.B.stats.matches} artifact suggestions in B. These are not verified answers.`));
    if (events.length) {
      const event = events[reviewIndex];controls.append(text(`Suggestion ${reviewIndex + 1} of ${events.length}: ${event.labelType} · ${clock(event.startTimeMs)}–${clock(event.endTimeMs)}.`));
      const choices = document.createElement('div');choices.className = 'review-choices';
      for (const [decision, caption] of [['event', 'Label event'], ['artifact', 'Label artifact'], ['normal', 'Ignore'], ['skip', 'Skip']]) { const b = button(caption, async () => { reviewDecision = decision;await go(4); });b.setAttribute('aria-pressed', String(reviewDecision === decision));choices.append(b); }controls.append(choices, button('Show another suggestion', async () => { reviewIndex = (reviewIndex + 1) % events.length;reviewDecision = null;await go(4); }));
    } else { controls.append(text('No suggestions passed the first model. You can add examples next.'));reviewDecision = 'skip'; }
    controls.append(button('Next: refine →', () => go(5), true, !reviewDecision));
  } else if (step === 5) {
    controls.append(text(meta.mode === 'simulation' ? 'Provided simulation labels, optional. Preview and choose them explicitly.' : 'These ranges are movement-based suggestions, not verified artifact labels. Preview them before choosing.'));
    if (reviewed) controls.append(text(`Your B correction will be added as ${reviewDecision === 'normal' ? 'background / ignore' : reviewDecision}.`));
    const list = document.createElement('div');list.className = 'example-options';
    for (const a of meta.more) {
      if (initialResult.annotations.some(b => b.recordingId === a.recordingId && b.startTimeMs === a.startTimeMs && b.endTimeMs === a.endTimeMs && !!b.background === !!a.background && (b.background || labelTypes[b.label] === meta.labelTypes[a.label]))) continue;
      const row = document.createElement('div');row.className = 'example-option';const label = document.createElement('label'), check = document.createElement('input');check.type = 'checkbox';check.checked = selectedExtraIds.has(a.id);check.value = a.id;check.name = 'extra-example';check.onchange = () => { if (check.checked) selectedExtraIds.add(a.id);else selectedExtraIds.delete(a.id);explain(); };
      const category = a.background ? 'Background' : meta.labelTypes[a.label] === 'event' ? 'Event' : 'Artifact';label.append(check, document.createTextNode(category + ': ' + a.label));const range = document.createElement('small');range.textContent = `${clock(a.startTimeMs)}–${clock(a.endTimeMs)}`;label.append(range);
      const preview = button('View', async () => { fullView = false;previewRange = a;await showView('A', a); });preview.className = 'quiet';preview.setAttribute('aria-label', `View ${category} ${clock(a.startTimeMs)} to ${clock(a.endTimeMs)}`);row.append(label, preview);list.append(row);
    }
    controls.append(list, button('Retrain with selected labels →', async () => { status('Retraining, then checking C…');finalResult = await request({ kind: 'refine', approvedIds: [...document.querySelectorAll('[name="extra-example"]:checked')].map(n => n.value), review: reviewed ? { index: reviewIndex, decision: reviewDecision } : undefined });annotations = finalResult.annotations;labelTypes = finalResult.labelTypes;await go(6); }, true));
  } else {
    renderFinal();controls.append(text(`${annotations.length} labels from A${annotations.some(a => a.recordingId === 'lesson:B') ? ' and reviewed B' : ''}. No C labels were fitted.`));
    const toggles = document.createElement('div');toggles.className = 'review-choices';
    for (const [stage, caption] of [['initial', 'View first model'], ['refined', 'View refined model']]) { const b = button(caption, async () => { viewStage = stage;for (const other of toggles.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === b));await showCurrent(); });b.setAttribute('aria-pressed', String(stage === viewStage));toggles.append(b); }controls.append(toggles);
    controls.append(button('Inspect a suggestion', async () => { fullView = false;await showView('C', packet?.role === 'C' ? packet.events[0] : finalResult.C.events[0]); }, false, !finalResult.C.events.length));
  }
  examples();await showCurrent();status('');if (changedStep) $('step-title').scrollIntoView({ block: 'nearest' });
}
function renderFinal() {
  const { initial: first, refined: after } = finalResult.comparison, holder = $('result-summary');holder.replaceChildren();
  const table = document.createElement('table');table.className = 'comparison';const head = document.createElement('tr');for (const value of ['', 'First model', 'Refined model']) head.append(text(value, 'th'));table.append(head);
  for (const [label, a, b] of [['Labels', first.labels, after.labels], ['C events', first.eventTargets !== undefined ? `${first.eventTruePositives}/${first.eventTargets}` : first.eventMatches, after.eventTargets !== undefined ? `${after.eventTruePositives}/${after.eventTargets}` : after.eventMatches], ['C artifacts', first.targets !== undefined ? `${first.truePositives}/${first.targets}` : first.matches, after.targets !== undefined ? `${after.truePositives}/${after.targets}` : after.matches], ['Cleanup', first.cleanupReady ? 'Available' : 'Not calibrated', after.cleanupReady ? 'Available' : 'Not calibrated']]) { const row = document.createElement('tr');for (const v of [label, a, b]) row.append(text(String(v), 'td'));table.append(row); }holder.append(table);
  const callout = text(after.cleanupReady ? 'Cleanup passed its calibration checks. Green is an estimate under the reference model assumptions.' : `Cleanup did not pass its checks (${after.calibrationReason.replaceAll('-', ' ')}). No cleaned waveform is claimed.`);callout.className = 'callout' + (after.cleanupReady ? '' : ' pending');holder.append(callout);
  holder.append(text('Event counts come from the raw recording. They do not prove that cleanup preserved every event.'));
  if (after.targets !== undefined) holder.append(text(`Missed: ${after.eventFalseNegatives} events, ${after.falseNegatives} artifacts. Extra suggestions: ${after.eventFalsePositives} events, ${after.falsePositives} artifacts. Simulation answers are used only for scoring.`));
  if (!after.matches && !after.eventMatches) holder.append(text('No C intervals passed the refined model. This does not prove that no events or artifacts are present.'));
  if (after.calibrationExcludedEventOverlaps) holder.append(text(`${after.calibrationExcludedEventOverlaps} mixed event/artifact examples excluded from cleanup calibration. Event templates are not used to fill the cleaned signal.`));
  if (after.cleanupReady && after.cleanedRmse !== null && after.cleanedRmse !== undefined) {
    const grid = document.createElement('div');grid.className = 'metric-grid';
    for (const [value, label] of [[after.rawRmse.toFixed(2) + ' bpm', 'Signal error before cleanup'], [after.cleanedRmse.toFixed(2) + ' bpm', 'Signal error after cleanup']]) { const item = document.createElement('div');item.className = 'metric';item.append(text(value, 'strong'), text(label, 'span'));grid.append(item); }holder.append(text('Smaller is closer to the known clean answer. Both scores compare exactly the same readings.'), grid, text(`${after.pairedSamples} readings compared. ${after.excluded} missing or masked readings left out of both scores.`, 'p'));
  }
  $('result-scope').textContent = meta.mode === 'simulation' ? 'C uses separate synthetic noise and motion. The cleaner assumes stable additive motion coupling; this is not validation on real PPG.' : 'C is a different participant. There is no clean PPG waveform or expert artifact timing here, so no recovery error or detection accuracy is claimed.';
  if (finalResult.testUses > 1) { const repeat = text(`C has now been checked ${finalResult.testUses} times. Further changes informed by these results are exploration; use fresh data for independent validation.`);repeat.className = 'callout pending';holder.append(repeat); }
}
async function showCurrent() {
  if (step === 0 || step === 3) return showView('A', selection || meta.focus);
  if (step === 4) return showView('B', initialResult.B.events[reviewIndex]);
  if (step === 5) { previewRange ||= meta.more.find(a => !a.background && a.startTimeMs !== selection.startTimeMs);return showView('A', previewRange); }
  return showView('C');
}
async function showView(role, range) {
  const bounds = meta.ranges[role], padding = meta.mode === 'simulation' ? 12000 : 3000;
  packet = await request({ kind: 'view', role, stage: step === 4 ? 'initial' : viewStage, startTimeMs: !fullView && range ? Math.max(bounds[0], range.startTimeMs - padding) : bounds[0], endTimeMs: !fullView && range ? Math.min(bounds[1], range.endTimeMs + padding) : bounds[1] });await draw();
}
async function plot(index, host, values, series, height, selectable) {
  const chartData = values.map(a => Array.from(a, x => Number.isFinite(x) ? x : null));
  if (plots[index] && plots[index].series.length !== series.length + 1) { plots[index].destroy();plots[index] = null;host.replaceChildren(); }
  if (plots[index]) { const p = plots[index], width = Math.max(260, host.clientWidth);if (p.width !== width) p.setSize({ width, height });p.setData(chartData);return; }
  const opts = { width: Math.max(260, host.clientWidth), height, legend: { show: false }, series: [{}, ...series.map(s => ({ ...s, points: { show: false } }))], cursor: { drag: { x: true, y: false, setScale: false } }, scales: { x: { time: false, range: () => packet.range.map(t => t / 1000) } }, axes: [{ values: (_u, ticks) => ticks.map(t => clock(t * 1000)), size: 27, font: '10px system-ui' }, { size: 48, font: '10px system-ui' }], hooks: selectable ? { setSelect: [u => {
    if (painting || step !== 0 || !u.select.width) return;selection = { startTimeMs: u.posToVal(u.select.left, 'x') * 1000, endTimeMs: u.posToVal(u.select.left + u.select.width, 'x') * 1000 };
    $('range-start').value = (selection.startTimeMs / 1000).toFixed(2);$('range-end').value = (selection.endTimeMs / 1000).toFixed(2);selectionChanged();
  }] } : {} };
  let p;try { p = new GpuPlot(opts, chartData, host);await p.ctx?.initPromise;if (p.ctx?.failed) throw Error('GPU unavailable'); }catch { p?.destroy();host.replaceChildren();p = new CanvasPlot(opts, chartData, host); }plots[index] = p;
}
async function draw() {
  painting = true;try {
    const series = [{ label: 'Raw', stroke: '#c94f3f', width: 1 }];if (packet.hasEstimate) series.push({ label: 'Estimate', stroke: '#168363', width: 1.6 });if (packet.hasTruth) series.push({ label: 'Known clean', stroke: '#64748b', width: 1, dash: [5, 4] });
    await plot(0, $('signal-chart'), packet.signal, series, 300, true);await plot(1, $('motion-chart'), packet.motion, [{ stroke: '#8d53b1', width: 1.3 }], 110, false);
    $('plot-title').textContent = `${packet.role} · ${packet.role === 'A' ? 'training' : packet.role === 'B' ? 'review' : 'final test'} data${step === 6 ? ' · ' + (viewStage === 'initial' ? 'first model' : 'refined model') : ''}`;$('plot-unit').textContent = packet.unit;
    $('estimate-key').hidden = !packet.hasEstimate || !packet.signal[2]?.some(Number.isFinite);$('truth-key').hidden = !packet.hasTruth;
    $('plot-note').textContent = step === 0 ? 'Dashed outline: example range. Drag across the full interval you want to label.' : 'Blue = selected range. Teal box = event suggestion. Brown box = artifact suggestion. Both graphs show the same times.';markRanges();explain();
  } finally { painting = false; }
}
function markRanges() {
  if (!packet || !plots[0]) return;
  for (const p of plots) for (const el of p.over.querySelectorAll('.band')) el.remove();
  const current = step === 0 ? selection || meta.focus : step === 3 ? selection : step === 4 ? initialResult.B.events[reviewIndex] : step === 5 ? previewRange : null;
  for (const p of plots) {
    const band = (a, cls, label) => { if (!a || a.endTimeMs < packet.range[0] || a.startTimeMs > packet.range[1]) return;const left = p.valToPos(Math.max(packet.range[0], a.startTimeMs) / 1000, 'x'), right = p.valToPos(Math.min(packet.range[1], a.endTimeMs) / 1000, 'x');const e = document.createElement('div');e.className = 'band ' + cls;e.style.left = left + 'px';e.style.width = Math.max(0, right - left) + 'px';if (p === plots[0] && right - left > 90 && label) e.append(text(label, 'span'));p.over.append(e); };
    for (const e of packet.events) band(e, e.labelType === 'event' ? 'event-match' : '', e.labelType === 'event' ? 'Event' : 'Artifact');
    band(current, step === 0 && !selection ? 'hint' : 'selected', step === 0 && !selection ? 'Suggested range' : 'Selected range');
  }
}
function download(data) { const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));const a = document.createElement('a');a.href = url;a.download = 'anomaly-walkthrough-result.json';a.click();setTimeout(() => URL.revokeObjectURL(url), 1000); }
$('begin').onclick = () => run(start);$('restart').onclick = () => run(async () => { $('lesson').hidden = true;$('welcome').hidden = false;status(''); });$('back').onclick = () => run(() => go(routes[Math.max(0, routes.indexOf(step) - 1)]));
$('whole').onclick = () => run(async () => { fullView = true;await showCurrent(); });$('focus').onclick = () => run(async () => { fullView = false;await showCurrent(); });
$('mode').onchange = () => { $('mode-note').textContent = $('mode').value === 'simulation' ? 'Start with the simulation: we know which artifacts were added, so you can check the result.' : 'PPG is an optical pulse measurement. In these recordings there is no known clean answer. Suggested labels need your review, and cleanup may not pass its checks.'; };
$('export').onclick = () => run(async () => download(await request({ kind: 'export' })));
$('replay').onclick = () => { if (replaying) { stopReplay();return; }replaying = true;replayTime = meta.ranges.C[0] + 1000;lastFrame = performance.now();lastDraw = 0;$('replay').textContent = '■ Pause replay'; };
function frame(now) {
  if (replaying && !busy) {
    replayTime = Math.min(meta.ranges.C[1], replayTime + Math.max(0, Math.min(250, now - lastFrame)) * (meta.mode === 'simulation' ? 60 : 4));lastFrame = now;
    if (!pending && !painting && now - lastDraw > 250) { lastDraw = now;request({ kind: 'view', role: 'C', stage: viewStage, startTimeMs: Math.max(meta.ranges.C[0], replayTime - 60000), endTimeMs: replayTime }).then(async result => { packet = result;await draw(); }).catch(e => { stopReplay();status(e.message, true); }); }
    if (replayTime >= meta.ranges.C[1]) stopReplay();
  }requestAnimationFrame(frame);
}
requestAnimationFrame(frame);document.addEventListener('visibilitychange', () => { if (document.hidden) stopReplay(); });window.addEventListener('pagehide', () => { worker?.terminate();for (const p of plots) p?.destroy(); });
renderWelcomeExplainer($('welcome-explainer'));
