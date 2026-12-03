const ns = 'http://www.w3.org/2000/svg';
const el = (tag, text, className) => { const node = document.createElement(tag);if (text !== undefined) node.textContent = text;if (className) node.className = className;return node; };
const svgNode = (tag, attributes = {}) => { const node = document.createElementNS(ns, tag);for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);return node; };

/** Small, display-only diagram from the readings already on screen. Never used
 * for fitting, thresholding, scoring or altering source samples. */
function waveform(packet, range, crop = false) {
  const svg = svgNode('svg', { viewBox: '0 0 240 82', role: 'img', 'aria-label': crop ? 'The selected portion of the signal' : 'Signal with the example range highlighted' });
  if (!packet) return svg;
  const [times, values] = packet.signal, bounds = crop && range ? [range.startTimeMs / 1000, range.endTimeMs / 1000] : packet.range.map(t => t / 1000);
  const points = [];let low = Infinity, high = -Infinity;
  for (let i = 0; i < times.length; i++) if (times[i] >= bounds[0] && times[i] <= bounds[1] && Number.isFinite(values[i])) { points.push([times[i], values[i]]);low = Math.min(low, values[i]);high = Math.max(high, values[i]); }
  const x = t => 8 + 224 * (t - bounds[0]) / Math.max(.001, bounds[1] - bounds[0]);
  const y = v => 68 - 52 * (v - low) / Math.max(1e-9, high - low);
  svg.append(svgNode('path', { d: 'M8 70H232', stroke: '#dce3ed', fill: 'none' }));
  if (range && !crop) { const start = Math.max(bounds[0], range.startTimeMs / 1000), end = Math.min(bounds[1], range.endTimeMs / 1000);if (end > start) svg.append(svgNode('rect', { x: x(start), y: 5, width: x(end) - x(start), height: 66, fill: '#355fc31a', stroke: '#355fc3', 'stroke-dasharray': '3 3' })); }
  // Keep extrema in each small display bin so narrow spikes remain visible.
  const drawn = [], stride = Math.max(1, Math.ceil(points.length / 100));
  for (let i = 0; i < points.length; i += stride) { const bin = points.slice(i, i + stride);let min = 0, max = 0;for (let j = 1; j < bin.length; j++) { if (bin[j][1] < bin[min][1]) min = j;if (bin[j][1] > bin[max][1]) max = j; }drawn.push(bin[Math.min(min, max)]);if (min !== max) drawn.push(bin[Math.max(min, max)]); }
  if (drawn.length) svg.append(svgNode('path', { d: drawn.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join(' '), fill: 'none', stroke: '#c94f3f', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  return svg;
}
function tags(rows) { const box = el('div', undefined, 'diagram-tags');for (const [label, kind = ''] of rows) box.append(el('span', label, 'diagram-tag ' + kind));return box; }
function countPicture(found, total) {
  const box = el('div', undefined, 'found-picture');
  if (Number.isInteger(total) && total <= 100) { const dots = el('div', undefined, 'found-dots');dots.setAttribute('aria-hidden', 'true');for (let i = 0; i < total; i++) dots.append(el('span', i < found ? '✓' : '–', i < found ? 'found' : 'missed'));box.append(dots, el('strong', `${found} of ${total} found`)); }
  else box.append(el('strong', `${found} proposed matches`), el('small', 'Needs human review'));
  return box;
}
function classCounts(stats) { const holder = el('div', undefined, 'class-counts');for (const [title, count, total] of [['Events', stats.eventTruePositives ?? stats.eventMatches, stats.eventTargets], ['Artifacts', stats.truePositives ?? stats.matches, stats.targets]]) { const group = el('div');group.append(el('small', title), countPicture(count, total));holder.append(group); }return holder; }
function card(number, title, visual, caption) { const node = el('div', undefined, 'explain-card');const heading = el('h3');heading.append(el('span', number, 'explain-number'), document.createTextNode(title));node.append(heading, visual, el('p', caption));return node; }

export function renderDatasetMap(host, step, hasReviewedB) {
  host.replaceChildren();const active = step < 4 ? 'A' : step === 4 ? 'B' : step === 5 ? (hasReviewedB ? 'AB' : 'A') : 'C';
  for (const [id, title, caption] of [['A', 'Give examples', 'You label this data.'], ['B', 'Review suggestions', hasReviewedB ? 'Your chosen correction can join training.' : 'Check what it finds here.'], ['C', 'Test on new data', 'Kept out of training.']]) {
    const node = el('div', undefined, 'dataset-stop' + (active.includes(id) ? ' active' : ''));node.append(el('b', id), el('strong', title), el('small', caption));if (active.includes(id)) node.setAttribute('aria-current', 'step');host.append(node);
  }
}

export function renderStepExplainer(host, state) {
  const { step, packet, range, annotations, selectedCount = 0, reviewDecision, first, refined, mode } = state;
  const isReal = mode === 'recorded';
  let cards, takeaway;
  if (step === 0) {
    cards = [card('1', 'Select a time interval', waveform(packet, range), 'Drag across the whole pattern, from its start through its return.'), card('2', 'Label event', tags([['Real pattern', 'normal'], ['Recognize it']]), 'Use this for a real change you want to track. It is not a target waveform to paste over missing data.'), card('3', 'Label artifact', tags([['Measurement distortion', 'artifact'], ['Estimate its contribution']]), 'Use this for unwanted noise. Cleanup needs usable artifact examples and a reference such as movement.')];
    takeaway = isReal ? 'Movement is a clue, not proof of an artifact. An event and an artifact can occur at the same time.' : 'Your labels are judgments to test on other data. A real event and an artifact can overlap. Raw readings stay unchanged.';
  } else if (step === 3) {
    cards = [card('1', 'Examples from A', tags(annotations.map(a => [a.background ? 'Normal / ignore' : a.label, a.background ? 'normal' : 'selected'])), 'Use the intervals and names you just saved.'), card('2', 'Learn the patterns', tags([['Shape + length'], ['Compare with normal']]), 'Training builds a small model from those examples. It does not memorize where the spikes were added.'), card('3', 'Search data B', tags([['B', 'selected'], ['Similar intervals?']]), 'The model looks for similar patterns in a different part of the data.')];
    takeaway = 'Event labels can exclude mixed event/artifact calibration examples. They never force the cleaned output to match an event template.';
  } else if (step === 4) {
    const decision = reviewDecision === 'artifact' ? 'Add as artifact' : reviewDecision === 'event' ? 'Add as event' : reviewDecision === 'normal' ? 'Add as background / ignore' : reviewDecision === 'skip' ? 'Leave this one out' : 'You decide';
    cards = range ? [card('1', 'The model suggests', waveform(packet, range), 'The shaded interval resembles a labeled example. A match is a suggestion.'), card('2', 'Check the evidence', tags([['Signal + movement'], ['Same time interval']]), isReal ? 'Decide whether the signal looks corrupted. Movement alone is not proof.' : 'Movement can explain distortion. A real heart-rate rise can happen at the same time.'), card('3', 'Give feedback', tags([[decision, reviewDecision === 'normal' ? 'normal' : 'selected']]), 'Keep, correct, or skip. Your choice changes the next model only when you retrain.')] : [card('1', 'No suggestions', tags([['0 matching intervals']]), 'No interval passed the current model here. This does not prove the data is free of events or artifacts.'), card('2', 'Review the examples', tags([['Do the labels fit?']]), 'You can go back to label other intervals or inspect the provided examples next.'), card('3', 'Try again', tags([['Choose examples → retrain', 'selected']]), 'Only examples you explicitly choose will be added.')];
    takeaway = 'Reviewing is how you correct the model. Its own guesses are never silently accepted as new examples.';
  } else if (step === 5) {
    cards = [card('1', 'Choose more examples', tags([[`${selectedCount} additional ranges selected`, 'selected'], [['event', 'artifact', 'normal'].includes(reviewDecision) ? '+ your B feedback' : 'B feedback skipped']]), 'Use “View” to inspect a range. Tick the examples you want to include. None are preselected.'), card('2', 'Train again', tags([['Old examples'], ['+ chosen examples'], ['Updated model', 'selected']]), 'The next model uses your expanded example set. More examples can help, but do not guarantee better results.'), card('3', 'Keep C separate', tags([['C: no training labels', 'locked']]), 'C is saved for the final test. We check the old and updated models on the same new data.')];
    takeaway = 'Cleanup also needs several good motion examples to estimate how movement changes this signal. More detections alone do not prove the cleanup is better.';
  } else {
    cards = [card('1', 'First model on C', classCounts(first), isReal ? 'These are suggestions, not verified events or artifacts.' : 'A check is a known simulated pattern found; a dash is a miss.'), card('2', 'Same test recording', tags([['C stayed out of fitting', 'locked'], ['Same test for both models']]), 'If you keep changing labels after seeing C, this becomes exploration. Use fresh recordings for independent validation.'), card('3', 'Updated model on C', classCounts(refined), isReal ? 'More matches do not establish higher accuracy without verified answers.' : `${refined.eventFalsePositives} extra event matches · ${refined.falsePositives} extra artifact matches.`)];
    takeaway = refined.cleanupReady ? 'Finding: the model marks a time interval. Cleanup: green estimates the signal inside that interval. Gray is the known clean answer only in the simulation.' : 'The model can propose matches, but cleanup has not passed its checks. No recovered waveform is claimed.';
  }
  host.replaceChildren();const flow = el('div', undefined, 'explain-flow');flow.append(...cards);host.append(flow, el('p', takeaway, 'step-takeaway'));
}

export function renderWelcomeExplainer(host) {
  const sketch = svgNode('svg', { viewBox: '0 0 240 82', role: 'img', 'aria-label': 'Illustration: a spike inside a selected time interval' });
  sketch.append(svgNode('rect', { x: 84, y: 5, width: 75, height: 66, fill: '#355fc31a', stroke: '#355fc3' }), svgNode('path', { d: 'M8 65L45 63L79 65L92 54L105 15L117 37L134 58L155 64L193 62L232 65', fill: 'none', stroke: '#c94f3f', 'stroke-width': 2 }));
  host.replaceChildren(card('1', 'Select and label', sketch, 'Mark a range: Event for a real pattern, Artifact for measurement distortion.'), card('2', 'Train and review', tags([['Your labels'], ['↓'], ['Event + artifact suggestions', 'selected']]), 'Train, then correct or skip suggestions. Cleanup uses artifact/reference evidence, not event-template replacement.'), card('3', 'Try separate data', tags([['Choose more examples'], ['↓'], ['Retrain → test', 'normal']]), 'Nothing is added automatically. Check the result on data kept out of fitting.'));
}
