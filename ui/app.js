'use strict';

const byId = (id) => document.getElementById(id);
const api = window.studio;
const defaultModel = 'gemini-3.5-flash-lite';
const sceneLimit = 150;
const isPhoto = value => /\.(?:png|jpe?g|webp|bmp)$/iu.test(value || '');
const clipFields = {
  primary: { path: 'clipPath', id: 'clipId', start: 'clipStartSeconds', control: 'scene-footage', trim: 'scene-trim-in' },
  secondary: { path: 'secondaryClipPath', id: 'secondaryClipId', start: 'secondaryClipStartSeconds',
    control: 'scene-secondary-footage', trim: 'scene-secondary-trim-in' },
};
const examplePrompt = 'Make a punchy 60-second commentary video about why the sky is blue and sunsets turn red. Open with a question and use atmospheric footage.';
const state = {
  project: null,
  preview: null,
  previewPlayable: false,
  settings: null,
  view: 'prompt',
  tab: 'script',
  sceneIndex: 0,
  excluded: new Set(),
  addedSources: [],
  busy: null,
  dirty: false,
  savedPath: '',
  exportPath: '',
  replaceAction: null,
  imageReview: null,
  durationTouched: false,
  aspectTouched: false,
};

const views = {
  prompt: byId('prompt-panel'),
  draft: byId('draft-panel'),
  preview: byId('review-panel'),
};

const studioButtons = [
  'new-project', 'settings', 'open-project', 'save-project', 'fill-example',
  'generate', 'blank-project', 'revise', 'load-demo', 'build-preview', 'preview-scene', 'open-review',
  'tab-script', 'tab-scene', 'tab-sources', 'tab-footage', 'approve-export', 'show-export',
  'add-scene', 'move-scene-earlier', 'move-scene-later', 'duplicate-scene', 'delete-scene',
  'caption-style', 'video-layout', 'visual-layout',
];

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

function icon(id) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  const use = document.createElementNS(namespace, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + id);
  svg.append(use);
  return svg;
}

function button(text, className, action, iconId) {
  const element = node('button', className);
  element.type = 'button';
  if (iconId) element.append(icon(iconId));
  if (text) element.append(document.createTextNode(text));
  element.addEventListener('click', action);
  return element;
}

function filename(path) {
  return String(path).split(/[\\/]/u).pop() || 'Video';
}

function durationText(seconds) {
  const whole = Math.round(Number(seconds) || 0);
  if (whole < 60) return whole + ' sec';
  const minutes = Math.floor(whole / 60);
  return minutes + ' min' + (whole % 60 ? ' ' + (whole % 60) + ' sec' : '');
}

function aspectText(aspect) {
  return aspect === 'landscape' ? 'Landscape · 16:9' : 'Vertical · 9:16';
}

function promptOptions(prompt) {
  const units = '(seconds?|secs?|minutes?|mins?|s|m)';
  const amount = '(\\d{1,4}(?:\\.\\d+)?)\\s*[-–]?\\s*' + units + '\\b';
  const nearFormat = new RegExp('\\b' + amount + '\\s*[-–]?\\s*(?:vertical|portrait|landscape|horizontal|long|commentary|video|explainer|short|documentary|montage)', 'iu');
  const nearRequest = new RegExp('\\b(?:make|create|generate|produce|keep|length|duration|runtime|run for)\\s+(?:it\\s+|me\\s+|an?\\s+|at\\s+|about\\s+|around\\s+|under\\s+|to\\s+)*' + amount, 'iu');
  const match = prompt.match(nearFormat) || prompt.match(nearRequest);
  const seconds = match ? Math.round(Number(match[1]) * (/^m/iu.test(match[2]) ? 60 : 1)) : undefined;
  const aspectMatch = prompt.match(/\b(9\s*:\s*16|16\s*:\s*9|vertical|portrait(?:\s+(?:format|layout|video))|landscape|horizontal)\b/iu)?.[1].toLowerCase();
  const aspect = aspectMatch
    ? /^(?:16\s*:|landscape|horizontal)/u.test(aspectMatch) ? 'landscape'
      : /^(?:9\s*:|vertical|portrait)/u.test(aspectMatch) ? 'portrait' : undefined
    : undefined;
  return { seconds, aspect };
}

function syncPromptOptions() {
  const { seconds, aspect } = promptOptions(byId('prompt').value);
  if (!state.durationTouched && seconds >= 15 && seconds <= 1800) {
    const format = seconds > 180 ? 'long' : 'short';
    const currentFormat = document.querySelector('input[name="format"]:checked').value;
    const currentAspect = byId('aspect').value;
    const layout = state.aspectTouched ? currentAspect : aspect || (format === currentFormat ? currentAspect : undefined);
    formatInput(format, seconds, layout);
  }
  if (!state.aspectTouched && aspect) byId('aspect').value = aspect;
}

function plainError(error) {
  return String(error?.message || error || 'Something went wrong.')
    .replace(/^Error invoking remote method '[^']+':\s*/u, '')
    .replace(/^Error:\s*/u, '');
}

function notice(message, kind = '') {
  byId('notice-text').textContent = message;
  byId('notice').classList.toggle('error', kind === 'error');
  byId('notice').hidden = !message;
}

function hasSourceChanges() {
  return Boolean(state.excluded.size || state.addedSources.length);
}

function status() {
  const hasKey = Boolean(state.settings?.hasKey);
  byId('connection').classList.toggle('ready', hasKey);
  byId('connection-text').textContent = !state.settings
    ? 'Gemini setup unavailable'
    : hasKey ? 'Gemini key saved' : 'Gemini key needed';
}

function renderControls() {
  const blocked = Boolean(state.busy) || !api;
  const hasProject = Boolean(state.project);
  const hasPreview = Boolean(state.preview);
  const fullPreview = state.preview?.kind === 'full';
  const sceneCount = state.project?.scenes.length || 0;
  const pendingSources = hasSourceChanges();

  for (const id of studioButtons) byId(id).disabled = blocked;
  for (const control of document.querySelectorAll('#prompt-form input, #prompt-form textarea, #prompt-form select, #revision-form textarea, #draft-content input, #draft-content textarea, #draft-content select, #draft-content button')) {
    if (!control.hasAttribute('data-always-disabled')) control.disabled = blocked;
  }
  for (const [view, panel] of Object.entries(views)) {
    panel.hidden = state.view !== view;
    const step = byId('step-' + view);
    step.disabled = blocked || (view !== 'prompt' && !hasProject);
    if (state.view === view) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  }

  byId('save-project').disabled = blocked || !hasProject;
  byId('build-preview').disabled = blocked || !hasProject || pendingSources;
  byId('preview-scene').disabled = blocked || !sceneCount || pendingSources || typeof api.previewScene !== 'function';
  byId('approve-export').disabled = blocked || !fullPreview || !state.previewPlayable || pendingSources;
  byId('timeline').hidden = !hasProject || state.view === 'prompt';
  byId('scene-count').textContent = String(sceneCount);
  byId('add-scene').disabled = blocked || !sceneCount || sceneCount >= sceneLimit;
  byId('duplicate-scene').disabled = blocked || !sceneCount || sceneCount >= sceneLimit;
  byId('delete-scene').disabled = blocked || sceneCount <= 1;
  byId('move-scene-earlier').disabled = blocked || state.sceneIndex <= 0;
  byId('move-scene-later').disabled = blocked || state.sceneIndex >= sceneCount - 1;
  refreshTimeline(blocked);
  byId('cancel-job').disabled = !state.busy || state.busy.canceling;
  byId('job-card').hidden = !state.busy;
  byId('crumb-title').textContent = state.project?.title || 'Untitled project';
  byId('crumb-title').title = state.savedPath || state.project?.title || '';

  const pageTitle = byId('page-title');
  const pageDescription = byId('page-description');
  if (state.view === 'prompt') {
    pageTitle.textContent = 'New commentary video';
    pageDescription.textContent = 'Describe your video. Splice Desk finds sources and footage, then assembles the first cut.';
  } else {
    pageTitle.textContent = state.project?.title || 'Untitled project';
    const sceneLabel = state.project?.scenes?.length === 1 ? ' scene' : ' scenes';
    pageDescription.textContent = [
      (state.project?.scenes?.length || 0) + sceneLabel,
      'Target ' + durationText(state.project?.targetSeconds),
      aspectText(state.project?.aspect),
    ].join('  ·  ');
  }

  byId('load-demo').hidden = hasProject;
  byId('sample-info').hidden = hasProject;
  byId('sample-poster').hidden = hasProject;
  byId('preview-info').hidden = !hasProject;
  byId('empty-preview').hidden = !hasProject || hasPreview;
  byId('empty-preview-text').textContent = pendingSources
    ? 'Apply your source changes to build a new preview.'
    : state.busy?.phase === 'preview' ? 'Assembling the preview…' : 'Preview a scene or the complete video.';
  byId('preview-video').hidden = !hasPreview;
  byId('viewer').classList.toggle('portrait', state.project?.aspect === 'portrait');
  byId('preview-buttons').hidden = !hasProject;
  byId('video-controls').hidden = !hasProject;
  byId('caption-style').value = state.project?.captionStyle || 'punch';
  byId('video-layout').value = state.project?.aspect || 'portrait';
  byId('visual-layout').value = state.project?.visualLayout || 'topic';
  byId('build-preview').hidden = fullPreview;
  byId('open-review').hidden = !fullPreview || state.view === 'preview';
  byId('preview-badge').textContent = !hasProject ? 'Sample'
    : hasPreview ? state.previewPlayable ? fullPreview ? 'Full video' : 'Scene ' + (state.preview.sceneIndex + 1) : 'Loading' : 'Draft';
  byId('preview-badge').classList.toggle('ready', state.previewPlayable);
  byId('preview-duration').textContent = hasPreview ? durationText(state.preview.duration) : 'Target ' + durationText(state.project?.targetSeconds);

  byId('review-status').textContent = pendingSources
    ? 'Apply your source changes before previewing and exporting.'
    : fullPreview
      ? 'Watch the full video and approve the cut to render the MP4.'
      : 'Preview the complete video to enable export.';
  byId('spec-aspect').textContent = aspectText(state.project?.aspect);
  byId('spec-duration').textContent = fullPreview ? durationText(state.preview.duration) : '—';
  const anyNarration = state.project?.scenes.some(scene => scene.narration?.trim());
  byId('spec-audio').textContent = !anyNarration ? 'Silent'
    : state.project.captionStyle === 'off' ? 'AI voice' : 'AI voice with synced captions';
  byId('export-complete').hidden = !state.exportPath;
}

function focusView(view) {
  if (view !== 'prompt' && !state.project) return;
  state.view = view;
  renderTimeline();
  if (view === 'draft') renderEditor();
  renderControls();
}

function updateProgress({ percent, message } = {}) {
  if (!state.busy || state.busy.canceling) return;
  if (typeof message === 'string' && message) byId('job-message').textContent = message;
  if (Number.isFinite(percent)) byId('job-progress').value = Math.max(0, Math.min(100, percent));
}

async function run(phase, initialMessage, action) {
  if (state.busy || !api) return;
  notice('');
  state.busy = { phase, canceling: false };
  updateProgress({ percent: 0, message: initialMessage });
  renderControls();
  try {
    await action();
  } catch (error) {
    const message = plainError(error);
    if (state.busy.canceling || /\b(abort(ed)?|cancel(l)?ed)\b/iu.test(message)) notice('Task canceled.');
    else notice(message, 'error');
  } finally {
    state.busy = null;
    renderControls();
  }
}

async function cancel() {
  if (!state.busy || state.busy.canceling) return;
  state.busy.canceling = true;
  byId('job-message').textContent = 'Canceling…';
  renderControls();
  try {
    await api.cancel();
  } catch (error) {
    notice(plainError(error), 'error');
    if (state.busy) state.busy.canceling = false;
    renderControls();
  }
}

function invalidatePreview(keepExport = false) {
  state.preview = null;
  state.previewPlayable = false;
  if (!keepExport) state.exportPath = '';
  const video = byId('preview-video');
  if (video.hasAttribute('src')) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
}

function updateProject(update) {
  state.project = { ...state.project, ...update };
  state.dirty = true;
  invalidatePreview();
  renderControls();
}

function changeScene(index, update) {
  const scenes = state.project.scenes.map((scene, position) => position === index ? { ...scene, ...update } : scene);
  updateProject({ scenes });
}

function formatInput(format, seconds, aspect) {
  const long = format === 'long';
  const duration = byId('duration');
  const option = document.querySelector('input[name="format"][value="' + format + '"]');
  option.checked = true;
  duration.min = long ? '3' : '15';
  duration.max = long ? '30' : '180';
  duration.step = long ? 'any' : '1';
  duration.value = String(long ? (seconds ?? 600) / 60 : (seconds ?? 60));
  byId('duration-unit').textContent = long ? 'minutes' : 'seconds';
  byId('aspect').value = aspect ?? (long ? 'landscape' : 'portrait');
}

function adoptProject(project, savedPath = '') {
  if (!project || !Array.isArray(project.scenes) || !project.scenes.length) {
    throw new Error('This project has no video scenes.');
  }
  state.project = project;
  state.savedPath = savedPath;
  state.dirty = !savedPath;
  state.tab = 'script';
  state.sceneIndex = 0;
  state.excluded.clear();
  state.addedSources = [];
  byId('feedback').value = '';
  byId('prompt').value = project.prompt || '';
  state.durationTouched = false;
  state.aspectTouched = false;
  const seconds = Number(project.targetSeconds) || 60;
  const long = seconds > 180 || (seconds === 180 && (project.visualLayout === 'blur' || project.aspect === 'landscape'));
  formatInput(long ? 'long' : 'short', seconds, project.aspect);
  invalidatePreview();
  focusView('draft');
}

function inputField(labelText, id, control) {
  const field = node('div', 'field');
  const label = node('label', '', labelText);
  label.htmlFor = id;
  control.id = id;
  field.append(label, control);
  return field;
}

function textInput(value, changed, maxLength, multiline = false) {
  const input = node(multiline ? 'textarea' : 'input');
  if (multiline) input.rows = 3;
  else input.type = 'text';
  input.value = value || '';
  input.maxLength = maxLength;
  input.addEventListener('input', () => changed(input.value));
  return input;
}

function option(value, label) {
  const item = node('option', '', label);
  item.value = value;
  return item;
}

function stepScene(index) {
  if (!state.project?.scenes[index]) return;
  if (state.preview?.kind === 'scene' && state.preview.sceneIndex !== index) invalidatePreview(true);
  state.sceneIndex = index;
  if (state.view === 'draft') {
    if (!['script', 'scene'].includes(state.tab)) state.tab = 'script';
    renderEditor();
  }
  const start = state.preview?.kind === 'full' && state.preview.sceneTimings?.[index]?.start;
  if (state.previewPlayable && Number.isFinite(start)) byId('preview-video').currentTime = start;
  renderControls();
}

function timecode(seconds) {
  const ticks = Math.round(Math.max(0, seconds) * 10);
  const whole = Math.floor(ticks / 10);
  const stamp = String(Math.floor(whole / 60)).padStart(2, '0') + ':' + String(whole % 60).padStart(2, '0');
  return ticks % 10 ? stamp + '.' + ticks % 10 : stamp;
}

function renderTimeline() {
  const track = byId('timeline-strip');
  const items = (state.project?.scenes || []).map((scene, index) => {
    const item = button('', 'timeline-scene', () => stepScene(index));
    item.append(
      node('span', 'timeline-index', String(index + 1).padStart(2, '0')),
      node('span', 'timeline-title'),
      node('span', 'timeline-time'),
    );
    return item;
  });
  track.replaceChildren(...items);
  revealSelectedScene();
}

function refreshTimeline(blocked) {
  const timings = state.preview?.kind === 'full' ? state.preview.sceneTimings : [];
  for (const [index, item] of Array.from(byId('timeline-strip').children).entries()) {
    const scene = state.project?.scenes[index];
    if (!scene) continue;
    const title = scene.heading || 'Untitled scene';
    const timing = timings?.[index];
    item.querySelector('.timeline-title').textContent = title;
    item.querySelector('.timeline-time').textContent = timing
      ? timecode(timing.start) + ' · ' + timing.duration.toFixed(1) + ' s'
      : scene.durationSeconds > 0 ? scene.durationSeconds + ' s' : 'Auto timing';
    item.title = title;
    item.setAttribute('aria-pressed', String(index === state.sceneIndex));
    item.tabIndex = index === state.sceneIndex ? 0 : -1;
    item.disabled = blocked;
  }
  refreshPlayhead();
}

function refreshPlayhead() {
  const timings = state.preview?.kind === 'full' ? state.preview.sceneTimings : [];
  const current = byId('preview-video').currentTime;
  const index = timings?.findIndex(({ start, duration }) => current >= start && current < start + duration);
  for (const [position, item] of Array.from(byId('timeline-strip').children).entries()) {
    item.classList.toggle('playing-scene', index === position && state.previewPlayable);
  }
}

function revealSelectedScene() {
  const track = byId('timeline-strip');
  const scene = track.children[state.sceneIndex];
  if (!scene) return;
  if (scene.offsetLeft < track.scrollLeft) track.scrollLeft = scene.offsetLeft;
  const right = scene.offsetLeft + scene.offsetWidth;
  if (right > track.scrollLeft + track.clientWidth) track.scrollLeft = right - track.clientWidth;
}

function replaceScenes(scenes, selected, tab = state.tab) {
  state.sceneIndex = selected;
  state.tab = tab;
  updateProject({ scenes });
  focusView('draft');
  revealSelectedScene();
}

function emptyScene(heading, layout) {
  return { heading, overlay: '', narration: '', sourceIds: [], clipId: '', clipPath: '',
    clipStartSeconds: null, secondaryClipId: '', secondaryClipPath: '', secondaryClipStartSeconds: null,
    durationSeconds: 0, framing: ['blur', 'topic'].includes(layout) ? 'fit' : 'fill', visual: 'auto' };
}

function addScene() {
  const scenes = state.project?.scenes.toSpliced(state.sceneIndex + 1, 0, emptyScene('', state.project.visualLayout));
  if (!scenes || scenes.length > sceneLimit) return;
  replaceScenes(scenes, state.sceneIndex + 1, 'script');
  byId('scene-heading').focus();
}

function duplicateScene() {
  const scenes = state.project?.scenes;
  if (!scenes || scenes.length >= sceneLimit) return;
  const scene = scenes[state.sceneIndex];
  replaceScenes(scenes.toSpliced(state.sceneIndex + 1, 0, { ...scene }), state.sceneIndex + 1);
}

function deleteScene() {
  const scenes = state.project?.scenes;
  if (!scenes || scenes.length <= 1) return;
  const remaining = scenes.toSpliced(state.sceneIndex, 1);
  replaceScenes(remaining, Math.min(state.sceneIndex, remaining.length - 1));
}

function moveScene(direction) {
  const scenes = state.project?.scenes.slice();
  const selected = state.sceneIndex + direction;
  if (!scenes?.[selected]) return;
  [scenes[selected], scenes[state.sceneIndex]] = [scenes[state.sceneIndex], scenes[selected]];
  replaceScenes(scenes, selected);
}

function appendNotes(container) {
  const warnings = state.project.warnings;
  if (!Array.isArray(warnings) || !warnings.length) return;
  const details = node('details', 'warning-details');
  details.append(node('summary', '', 'Draft notes (' + warnings.length + ')'));
  const list = node('ul', 'note-list');
  for (const warning of warnings) list.append(node('li', '', String(warning)));
  details.append(list);
  container.append(details);
}

function renderScript(container) {
  const project = state.project;
  const index = state.sceneIndex;
  const scene = project.scenes[index];
  const form = node('div', 'editor-fields');
  const title = textInput(project.title, (value) => updateProject({ title: value }), 160);
  form.append(inputField('Video title', 'video-title', title));

  form.append(node('h3', 'scene-inspector-heading', 'Scene ' + (index + 1)));

  const heading = textInput(scene.heading, (value) => changeScene(index, { heading: value }), 100);
  const overlay = textInput(scene.overlay, (value) => changeScene(index, { overlay: value }), 340, true);
  const narration = textInput(scene.narration, (value) => changeScene(index, { narration: value }), 6500, true);
  narration.rows = 5;
  form.append(
    inputField('Scene heading', 'scene-heading', heading),
    inputField('Foreground text', 'scene-fact', overlay),
    inputField('Narration', 'scene-narration', narration),
    node('p', 'field-hint', 'The AI voice reads this text and sets the caption timing. Leave it blank for a silent scene.'),
  );

  const sourceIds = new Set(scene.sourceIds || []);
  const sceneSources = (project.sources || []).filter((source) => sourceIds.has(source.id));
  if (sceneSources.length) {
    const sources = node('div', 'scene-source-links');
    sources.append(node('p', 'field-hint', 'Sources for this scene'));
    for (const source of sceneSources) sources.append(externalLink(source.title, source.url));
    form.append(sources);
  }

  appendNotes(form);
  appendTopics(form);
  container.append(form);
}

function selectOptions(values, current, onChange) {
  const select = node('select');
  for (const [value, title] of values) select.append(option(value, title));
  select.value = current;
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

function numberInput(value, maximum, emptyValue, onInput) {
  const input = node('input');
  input.type = 'number';
  input.min = '0';
  input.max = String(maximum);
  input.step = 'any';
  input.placeholder = 'Auto';
  input.value = value == null ? '' : String(value);
  const read = () => input.value === ''
    ? emptyValue
    : Math.round(Math.max(0, Math.min(maximum, input.valueAsNumber)) * 1000) / 1000;
  input.addEventListener('input', () => {
    if (!input.validity.badInput) onInput(read());
    else {
      invalidatePreview();
      renderControls();
    }
  });
  input.addEventListener('change', () => {
    if (input.value && !input.validity.badInput) input.value = String(read());
  });
  return input;
}

function scenePanel({ panel, label, project, scene, index, visual }) {
  const fields = clipFields[panel];
  const imageOnly = project.visualLayout === 'topic' && panel === 'primary';
  const footage = selectOptions([['', 'Automatic']], '', (value) => {
    const local = value.startsWith('local:');
    const library = value.startsWith('commons:');
    if (local || library) visual.value = 'footage';
    changeScene(index, {
      [fields.path]: local ? value.slice('local:'.length) : '',
      [fields.id]: library ? value.slice('commons:'.length) : '',
      visual: visual.value,
    });
  });
  const imports = (project.clips || []).filter(file => imageOnly ? isPhoto(file) : panel === 'primary' || !isPhoto(file));
  if (imports.length) {
    const local = node('optgroup');
    local.label = imageOnly ? 'Imported images' : 'Imported media';
    for (const path of imports) local.append(option('local:' + path, filename(path)));
    footage.append(local);
  }
  const library = (project.assets || []).filter(asset => (asset.downloadUrl || asset.path) &&
    (imageOnly ? asset.kind === 'image' : panel === 'primary' || asset.kind !== 'image'));
  if (library.length) {
    const commons = node('optgroup');
    commons.label = imageOnly ? 'Researched images' : 'Researched media';
    for (const asset of library) commons.append(option('commons:' + asset.id, asset.title));
    footage.append(commons);
  }
  footage.value = scene[fields.path] ? 'local:' + scene[fields.path] : scene[fields.id] ? 'commons:' + scene[fields.id] : '';
  if (footage.selectedIndex === -1) footage.value = '';

  const importButton = button('', 'button button-soft import-panel-clip',
    () => addLocalClips(index, panel, imageOnly ? 'image' : 'video'), 'plus');
  const importLabel = imageOnly ? 'Import a topic image' : 'Import clip for ' + label.toLowerCase();
  importButton.title = importLabel;
  importButton.setAttribute('aria-label', importLabel);
  const footageRow = node('div', 'scene-footage-row');
  footageRow.append(inputField(imageOnly ? 'Image' : 'Clip', fields.control, footage), importButton);

  const inPoint = numberInput(scene[fields.start], 86400, null, value => changeScene(index, { [fields.start]: value }));
  const controls = node('div', 'scene-clip-controls');
  controls.append(footageRow);
  if (!imageOnly) controls.append(inputField('Start (sec)', fields.trim, inPoint));
  const group = node('fieldset', 'scene-clip-group');
  group.append(node('legend', '', label), controls);
  return group;
}

function renderScene(container) {
  const project = state.project;
  const index = state.sceneIndex;
  const scene = project.scenes[index];
  const group = node('div', 'editor-fields');
  group.append(node('h3', 'scene-inspector-heading', 'Scene ' + (index + 1) + ' · ' + (scene.heading || 'Untitled scene')));

  const visual = selectOptions([
    ['auto', 'Automatic'], ['footage', 'Footage'], ['title', 'Title card'],
  ], scene.visual || 'auto', (value) => {
    changeScene(index, { visual: value });
    updateFootageAvailability();
  });
  const framing = selectOptions([
    ['fill', 'Fill · crop'], ['fit', 'Fit · full clip'],
  ], scene.framing || 'fill', (value) => changeScene(index, { framing: value }));
  const visualRow = node('div', 'field-columns scene-columns');
  visualRow.append(inputField('Visual', 'scene-visual', visual), inputField('Framing', 'scene-framing', framing));
  group.append(visualRow);

  const panels = node('div', 'scene-panels');
  const topic = project.visualLayout === 'topic';
  const inset = project.visualLayout === 'commentary';
  const split = project.visualLayout === 'split';
  const horizontal = project.aspect === 'landscape';
  const firstLabel = topic ? 'Topic image' : inset ? 'Inset footage' : split ? horizontal ? 'Left panel' : 'Top panel' : 'Footage';
  panels.append(scenePanel({ panel: 'primary', label: firstLabel, project, scene, index, visual }));
  if (split || inset) {
    const secondLabel = inset ? 'Moving background' : horizontal ? 'Right panel' : 'Bottom panel';
    panels.append(scenePanel({ panel: 'secondary', label: secondLabel, project, scene, index, visual }));
  }
  group.append(panels);
  const length = numberInput(scene.durationSeconds || '', 1800, 0, value => changeScene(index, { durationSeconds: value }));
  group.append(inputField('Scene duration (sec)', 'scene-duration', length), node('p', 'field-hint', 'A scene always runs long enough for its narration.'));

  function updateFootageAvailability() {
    const titleCard = visual.value === 'title';
    panels.hidden = titleCard;
    framing.toggleAttribute('data-always-disabled', titleCard);
    framing.disabled = titleCard || Boolean(state.busy);
  }
  updateFootageAvailability();
  container.append(group);
}

function appendTopics(container) {
  const topics = (state.project.topics || []).map((topic) => typeof topic === 'string' ? { title: topic } : topic);
  const choices = topics.filter((topic) => topic?.title && topic.title.toLowerCase() !== state.project.title.toLowerCase());
  if (!choices.length) return;
  const details = node('details', 'warning-details');
  details.append(node('summary', '', 'Try another angle'));
  const list = node('div', 'topic-list');
  for (const topic of choices) {
    const item = node('article', 'source-item');
    item.append(node('strong', '', topic.title));
    if (topic.angle) item.append(node('p', '', topic.angle));
    item.append(button('Use this angle', 'link-button', () => {
      const feedback = byId('feedback');
      feedback.value = 'Use this angle for the video: ' + topic.title + (topic.angle ? '. ' + topic.angle : '.');
      feedback.closest('details').open = true;
      feedback.focus();
    }));
    list.append(item);
  }
  details.append(list);
  container.append(details);
}

function externalLink(label, url) {
  const action = async () => {
    try {
      await api.openExternal({ url });
    } catch (error) {
      notice(plainError(error), 'error');
    }
  };
  const link = button('', 'link-button', action);
  link.append(document.createTextNode(label), icon('external'));
  return link;
}

function validThumbnail(value) {
  try {
    const url = new URL(value);
    const allowed = ['upload.wikimedia.org', 'thumb.wikimedia.org'];
    return url.protocol === 'https:' && allowed.includes(url.hostname) && !url.username && !url.password && !url.port;
  } catch {
    return false;
  }
}

function appendAddedSourceForm(container) {
  const details = node('details', 'revision source-add');
  details.append(node('summary', '', 'Add a source'));
  const form = node('form');
  const url = node('input');
  url.type = 'url';
  url.placeholder = 'https://…';
  url.required = true;
  url.maxLength = 4000;
  const title = node('input');
  title.type = 'text';
  title.required = true;
  title.maxLength = 200;
  const excerpt = node('textarea');
  excerpt.rows = 2;
  excerpt.required = true;
  excerpt.maxLength = 3000;
  const queue = node('button', 'button button-soft', 'Add to research');
  queue.type = 'submit';
  form.append(
    inputField('Source URL', 'source-url', url),
    inputField('Source title', 'source-title', title),
    inputField('Relevant excerpt', 'source-excerpt', excerpt),
    queue,
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.busy) return;
    const cleanUrl = url.value.trim();
    if (!/^https:\/\//iu.test(cleanUrl)) {
      notice('Enter a source URL that starts with https://.', 'error');
      return;
    }
    const cleanTitle = title.value.trim();
    const cleanExcerpt = excerpt.value.trim();
    if (!cleanTitle || !cleanExcerpt) return;
    const source = { url: cleanUrl, title: cleanTitle, excerpt: cleanExcerpt };
    state.addedSources = [...state.addedSources.filter((item) => item.url !== cleanUrl), source];
    invalidatePreview();
    renderEditor();
    renderControls();
  });
  details.append(form);
  container.append(details);
}

function renderSources(container) {
  const sources = state.project.sources || [];
  const list = node('div', 'source-list editor-fields');
  if (!sources.length) list.append(node('p', 'field-hint', 'This draft has no linked research sources.'));

  for (const source of sources) {
    const item = node('article', 'source-item');
    item.append(externalLink(source.title || 'Open source', source.url));
    if (source.excerpt) item.append(node('p', '', source.excerpt));
    const label = node('label', 'source-exclusion');
    const check = node('input');
    check.type = 'checkbox';
    check.checked = state.excluded.has(source.id);
    check.addEventListener('change', () => {
      if (check.checked) state.excluded.add(source.id);
      else state.excluded.delete(source.id);
      invalidatePreview();
      renderSourceButtons();
      renderControls();
    });
    label.append(check, 'Exclude from next draft');
    item.append(label);
    list.append(item);
  }

  for (const source of state.addedSources) {
    const item = node('article', 'source-item');
    item.append(externalLink(source.title, source.url), node('p', '', 'Queued for the next draft'));
    item.append(button('Remove', 'link-button', () => {
      state.addedSources = state.addedSources.filter((entry) => entry !== source);
      renderEditor();
      renderControls();
    }));
    list.append(item);
  }

  const sourceButtons = node('div', 'editor-fields');
  sourceButtons.id = 'source-buttons';
  sourceButtons.append(
    node('p', 'source-pending', 'Regenerate to apply these source changes.'),
    button('Apply source changes', 'button button-soft', reviseDraft, 'check'),
  );
  list.append(sourceButtons);
  container.append(list);
  renderSourceButtons();
  appendAddedSourceForm(container);
}

function renderSourceButtons() {
  const group = byId('source-buttons');
  if (group) group.hidden = !hasSourceChanges();
}

async function addLocalClips(sceneIndex = null, panel = 'primary', kind = 'video') {
  if (state.busy) return;
  notice('');
  try {
    const paths = await api.addClips({ kind });
    if (!Array.isArray(paths) || !paths.length) return;
    const clips = Array.from(new Set([...(state.project.clips || []), ...paths]));
    if (Number.isInteger(sceneIndex)) {
      const fields = clipFields[panel];
      const scenes = state.project.scenes.map((scene, index) => index === sceneIndex
        ? { ...scene, [fields.path]: paths[0], [fields.id]: '', visual: 'footage' }
        : scene);
      updateProject({ clips, scenes });
    } else {
      updateProject(kind === 'image' ? { clips } : {
        clips, background: 'custom',
        ...(state.project.visualLayout === 'topic' ? { backgroundClipPath: paths[0] } : {}),
      });
    }
    renderEditor();
    renderControls();
  } catch (error) {
    notice(plainError(error), 'error');
  }
}

function reviewImagePlacements(notes) {
  const project = state.project;
  return run('draft', 'Preparing your images…', async () => {
    const placements = await api.suggestImages({ project, notes });
    if (state.busy.canceling || state.project !== project) return;
    if (!placements.length) {
      notice('No clear image matches were found. Try adding placement notes or choose an image in the scene editor.');
      return;
    }
    const list = byId('image-placement-list');
    list.replaceChildren();
    state.imageReview = { project, placements: [] };
    for (const placement of placements) {
      const scene = project.scenes[placement.index];
      if (!scene || !project.clips.includes(placement.path)) continue;
      const row = node('label', 'placement-item');
      const choice = node('input');
      choice.type = 'checkbox';
      choice.checked = true;
      const thumbnail = node('img', 'placement-thumb');
      thumbnail.alt = '';
      thumbnail.src = 'data:image/jpeg;base64,' + placement.thumbnail;
      const copy = node('div');
      copy.append(
        node('strong', '', 'Scene ' + (placement.index + 1) + (scene.heading ? ' · ' + scene.heading : '')),
        node('p', '', filename(placement.path)),
      );
      if (placement.reason) copy.append(node('p', 'field-hint', placement.reason));
      row.append(choice, thumbnail, copy);
      list.append(row);
      state.imageReview.placements.push({ ...placement, choice });
    }
    byId('image-placement-dialog').showModal();
  });
}

function applyImagePlacements() {
  const review = state.imageReview;
  if (review?.project === state.project) {
    const chosen = new Map(review.placements.filter(placement => placement.choice.checked)
      .map(placement => [placement.index, placement.path]));
    if (chosen.size) {
      updateProject({ scenes: state.project.scenes.map((scene, index) => chosen.has(index)
        ? { ...scene, clipPath: chosen.get(index), clipId: '', clipStartSeconds: null, visual: 'footage', framing: 'fit' }
        : scene) });
      renderEditor();
      notice('Image placements applied. Build a preview to review the edit.');
    }
  }
  byId('image-placement-dialog').close();
}

function renderFootage(container) {
  const project = state.project;
  const group = node('div', 'editor-fields');
  const select = node('select');
  const topic = project.visualLayout === 'topic';
  const videos = (project.clips || []).filter(file => !isPhoto(file));
  const photos = (project.clips || []).filter(isPhoto);
  const choices = [
    ['auto', 'Match footage to scenes'],
    ['shuffle', 'Shuffle legacy backgrounds'],
    ['violet', 'Legacy violet background'],
    ['ember', 'Legacy ember background'],
    ['ocean', 'Legacy ocean background'],
    ['custom', 'Shuffle imported clips'],
  ];
  const modes = topic ? [['minecraft', 'Random Minecraft parkour'], ...videos.map(file => ['local:' + file, filename(file)])] : choices;
  for (const [value, label] of modes) {
    const entry = option(value, label);
    if (value === 'custom' && !videos.length) entry.disabled = true;
    select.append(entry);
  }
  select.value = topic ? (project.background === 'custom' && videos.length ? 'local:' + (project.backgroundClipPath || videos[0]) : 'minecraft')
    : project.background || 'auto';
  select.addEventListener('change', () => {
    const local = topic && select.value.startsWith('local:');
    updateProject({ background: local ? 'custom' : select.value, backgroundClipPath: local ? select.value.slice(6) : '' });
  });
  group.append(inputField(topic ? 'Bottom video' : 'Background', 'background-mode', select));
  group.append(button(topic ? 'Import background video' : 'Import local video', 'button button-soft', () => addLocalClips(), 'plus'));
  if (topic && project.background !== 'custom') {
    group.append(button('Shuffle parkour', 'button button-soft', () => {
      updateProject({ backgroundSeed: crypto.randomUUID(), background: 'minecraft' });
      notice('Parkour shuffled. Build a preview to see the selection.');
    }));
  }
  group.append(button('Import topic images', 'button button-soft', () => addLocalClips(null, 'primary', 'image'), 'plus'));
  if (photos.length) {
    const notes = node('textarea');
    notes.maxLength = 2500;
    notes.placeholder = 'Example: Show the controller photo when the script explains the light bar.';
    group.append(inputField('Placement notes (optional)', 'image-placement-notes', notes),
      button('Suggest image placements', 'button button-soft', () => reviewImagePlacements(notes.value), 'spark'),
      node('p', 'field-hint', 'Gemini uses image thumbnails and the script to suggest placements.'));
  }

  if (project.clips?.length) {
    const list = node('div', 'asset-list');
    for (const path of project.clips) {
      const item = node('article', 'asset-item');
      item.append(node('strong', '', filename(path)));
      item.append(button('Remove', 'link-button', () => {
        const clips = project.clips.filter((clip) => clip !== path);
        const scenes = project.scenes.map(scene => ({
          ...scene,
          clipPath: scene.clipPath === path ? '' : scene.clipPath,
          secondaryClipPath: scene.secondaryClipPath === path ? '' : scene.secondaryClipPath,
        }));
        const hasVideo = clips.some(file => !isPhoto(file));
        updateProject({ clips, scenes, background: hasVideo || project.background !== 'custom' ? project.background : topic ? 'minecraft' : 'auto',
          backgroundClipPath: project.backgroundClipPath === path ? '' : project.backgroundClipPath });
        renderEditor();
        renderControls();
      }));
      list.append(item);
    }
    group.append(list);
  }

  const assets = (project.assets || []).filter(asset => !topic || asset.kind === 'image');
  if (assets.length) {
    const gallery = node('div', 'asset-list');
    gallery.append(node('p', 'field-hint', topic ? 'Researched images' : 'Researched media'));
    for (const asset of assets) {
      const item = node('article', 'asset-item');
      if (validThumbnail(asset.thumbnailUrl)) {
        const image = node('img', 'thumb');
        image.alt = '';
        image.referrerPolicy = 'no-referrer';
        image.loading = 'lazy';
        image.src = asset.thumbnailUrl;
        item.append(image);
      }
      if (asset.url) item.append(externalLink(asset.title, asset.url));
      else item.append(node('strong', '', asset.title));
      const credit = [asset.author, asset.license].filter(Boolean).join(' · ');
      if (credit) item.append(node('p', '', credit));
      gallery.append(item);
    }
    group.append(gallery);
  } else if (!topic && !project.clips?.length) {
    group.append(node('p', 'field-hint', 'Import footage to use as a background.'));
  }
  container.append(group);
}

function renderEditor() {
  const content = byId('draft-content');
  content.replaceChildren();
  if (!state.project) return;
  for (const tab of ['script', 'scene', 'sources', 'footage']) byId('tab-' + tab).setAttribute('aria-pressed', String(tab === state.tab));
  if (state.tab === 'script') renderScript(content);
  if (state.tab === 'scene') renderScene(content);
  if (state.tab === 'sources') renderSources(content);
  if (state.tab === 'footage') renderFootage(content);
}

async function buildPreview(kind = 'full') {
  if (!state.project || hasSourceChanges() || state.busy.canceling) return;
  const sceneIndex = state.sceneIndex;
  invalidatePreview(true);
  state.busy.phase = 'preview';
  updateProgress({ percent: 0, message: kind === 'scene' ? 'Building scene preview…' : 'Building video preview…' });
  renderControls();
  const result = await (kind === 'scene'
    ? api.previewScene({ project: state.project, index: sceneIndex })
    : api.preview({ project: state.project }));
  if (!result?.url) {
    if (state.busy.canceling || result?.canceled) return;
    throw new Error('The preview could not be opened.');
  }
  state.preview = { ...result, kind, sceneIndex };
  state.previewPlayable = false;
  byId('preview-video').src = result.url;
  if (kind === 'full') focusView('preview');
  else renderControls();
  if (Array.isArray(result.warnings) && result.warnings.length) notice(result.warnings.join(' '));
}

async function generateDraft(request) {
  if (!state.settings?.hasKey) {
    openSettings('Add a Gemini API key to generate a draft.');
    return;
  }
  await run('draft', 'Finding an angle and researching sources…', async () => {
    const project = await api.createDraft(request);
    if (state.busy.canceling) return;
    adoptProject(project);
    await buildPreview();
  });
}

function startDraft(event) {
  event.preventDefault();
  const prompt = byId('prompt').value.trim();
  if (!prompt) {
    notice('Describe the video you want to make.', 'error');
    byId('prompt').focus();
    return;
  }
  const promptedSeconds = promptOptions(prompt).seconds;
  if (!state.durationTouched && promptedSeconds !== undefined && (promptedSeconds < 15 || promptedSeconds > 1800)) {
    notice('Choose a duration between 15 seconds and 30 minutes.', 'error');
    return;
  }
  syncPromptOptions();
  const format = document.querySelector('input[name="format"]:checked').value;
  const seconds = Math.round(Number(byId('duration').value) * (format === 'long' ? 60 : 1));
  return generateDraft({ prompt, targetSeconds: seconds, aspect: byId('aspect').value, format });
}

function reviseDraft(event) {
  event?.preventDefault();
  if (!state.project) return;
  const feedback = byId('feedback').value.trim();
  if (!feedback && !hasSourceChanges()) {
    notice('Describe a revision or change the draft sources.', 'error');
    byId('feedback').focus();
    return;
  }
  const project = state.project;
  const options = promptOptions(feedback);
  if (options.seconds !== undefined && (options.seconds < 15 || options.seconds > 1800)) {
    notice('Choose a duration between 15 seconds and 30 minutes.', 'error');
    return;
  }
  return generateDraft({
    prompt: project.prompt || project.title,
    targetSeconds: options.seconds ?? project.targetSeconds,
    aspect: options.aspect ?? project.aspect,
    previous: project,
    feedback,
    excludedSourceIds: Array.from(state.excluded),
    addedSources: state.addedSources,
  });
}

async function turnIntoDemo() {
  await run('draft', 'Opening the sample project…', async () => {
    const project = await api.demo();
    if (state.busy.canceling) return;
    adoptProject(project);
    await buildPreview();
  });
}

function startBlankProject() {
  const long = document.querySelector('input[name="format"]:checked').value === 'long';
  const seconds = Math.round(byId('duration').valueAsNumber * (long ? 60 : 1));
  adoptProject({
    title: 'Untitled video',
    targetSeconds: Number.isFinite(seconds) ? Math.max(15, Math.min(1800, seconds)) : long ? 600 : 60,
    aspect: byId('aspect').value,
    background: long ? 'auto' : 'minecraft',
    backgroundSeed: crypto.randomUUID(),
    captionStyle: long ? 'punch' : 'word',
    visualLayout: long ? 'blur' : 'topic',
    scenes: [emptyScene('Opening', long ? 'blur' : 'topic')],
    sources: [],
    assets: [],
    clips: [],
  });
  notice('');
  byId('scene-narration').focus();
}

function resetProject() {
  state.project = null;
  state.savedPath = '';
  state.dirty = false;
  state.sceneIndex = 0;
  state.durationTouched = false;
  state.aspectTouched = false;
  state.excluded.clear();
  state.addedSources = [];
  byId('prompt').value = '';
  byId('feedback').value = '';
  formatInput('short');
  invalidatePreview();
  notice('');
  focusView('prompt');
  byId('prompt').focus();
}

function confirmReplacement(action, title, label) {
  if (!state.dirty) return action();
  state.replaceAction = action;
  byId('reset-title').textContent = title;
  byId('discard-project').textContent = label;
  byId('reset-dialog').showModal();
}

async function openProject() {
  try {
    const result = await api.openProject();
    if (result?.canceled) return;
    adoptProject(result.project, result.path);
    notice('');
  } catch (error) {
    notice(plainError(error), 'error');
  }
}

async function saveProject() {
  if (!state.project) return;
  try {
    const result = await api.saveProject({ project: state.project });
    if (result?.canceled) return;
    state.savedPath = result.path;
    state.dirty = false;
    renderControls();
    notice('Project saved as ' + filename(result.path) + '.');
  } catch (error) {
    notice(plainError(error), 'error');
  }
}

async function exportVideo() {
  if (state.preview?.kind !== 'full' || !state.previewPlayable || hasSourceChanges()) return;
  await run('export', 'Preparing local MP4 export…', async () => {
    const result = await api.exportVideo({ project: state.project });
    if (result?.canceled || !result?.path) return;
    state.exportPath = result.path;
    byId('export-result').textContent = 'Saved ' + filename(result.path);
    if (result.warning) notice(result.warning, 'error');
    else if (result.creditsPath) notice('Video and source credits saved.');
  });
}

async function showFile() {
  try {
    await api.showItem({ path: state.exportPath });
  } catch (error) {
    notice(plainError(error), 'error');
  }
}

function settingsError(message) {
  byId('settings-error').textContent = message;
  byId('settings-error').hidden = !message;
}

function openSettings(message = '') {
  const settings = state.settings || {};
  byId('api-key').value = '';
  byId('api-key').placeholder = settings.hasKey ? 'A key is already saved' : 'Paste your Gemini API key';
  byId('model').value = settings.model || defaultModel;
  byId('remove-key').hidden = !settings.hasKey;
  const voice = settings.elevenVoice || {};
  byId('eleven-key').value = '';
  byId('eleven-key').placeholder = settings.hasElevenKey ? 'A key is already saved' : 'Paste your ElevenLabs API key';
  byId('eleven-enabled').checked = settings.elevenEnabled !== false;
  byId('eleven-voice').value = voice.id || '';
  byId('eleven-model').value = voice.model || '';
  byId('eleven-speed').value = voice.speed ?? 1;
  byId('eleven-stability').value = voice.stability ?? 0.42;
  byId('eleven-voice-list').hidden = true;
  byId('remove-eleven-key').hidden = !settings.hasElevenKey;
  byId('voice-status').textContent = settings.hasElevenKey && settings.elevenEnabled
    ? 'ElevenLabs narration is selected.'
    : settings.voiceAvailable
    ? 'Local AI narration is ready.'
    : 'Local AI narration is unavailable. Check that Splice Desk’s voice files are installed.';
  settingsError(message);
  byId('settings-dialog').showModal();
}

async function loadVoices() {
  const control = byId('load-voices');
  control.disabled = true;
  settingsError('');
  try {
    const voices = await api.listVoices({ elevenKey: byId('eleven-key').value.trim() });
    if (!byId('settings-dialog').open) return;
    const list = byId('eleven-voice-list');
    list.replaceChildren(option('', 'Choose a voice'));
    for (const voice of voices) list.append(option(voice.id, voice.name));
    list.value = byId('eleven-voice').value;
    if (list.selectedIndex === -1) list.value = '';
    list.hidden = !voices.length;
    if (!voices.length) settingsError('ElevenLabs returned no voices for this key. Enter a Voice ID to use a voice directly.');
  } catch (error) {
    settingsError(plainError(error));
  } finally {
    control.disabled = false;
  }
}

async function saveSettings(clear = '') {
  const key = byId('api-key').value.trim();
  const model = byId('model').value.trim();
  if (!model) return;
  const request = {
    model,
    elevenKey: byId('eleven-key').value.trim(),
    clearElevenKey: clear === 'eleven',
    elevenEnabled: byId('eleven-enabled').checked,
    elevenVoice: {
      id: byId('eleven-voice').value.trim(),
      model: byId('eleven-model').value.trim(),
      speed: byId('eleven-speed').valueAsNumber,
      stability: byId('eleven-stability').valueAsNumber,
    },
  };
  if (clear === 'gemini') request.clearKey = true;
  else if (key) request.apiKey = key;
  const submit = byId('save-settings');
  const remove = byId('remove-key');
  const removeEleven = byId('remove-eleven-key');
  submit.disabled = true;
  remove.disabled = true;
  removeEleven.disabled = true;
  try {
    state.settings = await api.saveSettings(request);
    invalidatePreview();
    renderControls();
    status();
    byId('settings-dialog').close();
  } catch (error) {
    settingsError(plainError(error));
  } finally {
    submit.disabled = false;
    remove.disabled = false;
    removeEleven.disabled = false;
  }
}

for (const view of Object.keys(views)) byId('step-' + view).addEventListener('click', () => focusView(view));
for (const tab of ['script', 'scene', 'sources', 'footage']) {
  byId('tab-' + tab).addEventListener('click', () => {
    state.tab = tab;
    renderEditor();
    renderControls();
  });
}
for (const input of document.querySelectorAll('input[name="format"]')) {
  input.addEventListener('change', () => {
    state.durationTouched = true;
    state.aspectTouched = true;
    formatInput(input.value);
  });
}
byId('duration').addEventListener('input', () => { state.durationTouched = true; });
byId('aspect').addEventListener('change', () => { state.aspectTouched = true; });
byId('prompt').addEventListener('input', syncPromptOptions);

byId('new-project').addEventListener('click', () => confirmReplacement(resetProject, 'Start a new project?', 'Start new project'));
byId('open-project').addEventListener('click', () => confirmReplacement(openProject, 'Open another project?', 'Open project'));
byId('save-project').addEventListener('click', saveProject);
byId('keep-project').addEventListener('click', () => byId('reset-dialog').close());
byId('discard-project').addEventListener('click', () => {
  const action = state.replaceAction;
  byId('reset-dialog').close();
  action?.();
});
byId('reset-dialog').addEventListener('close', () => { state.replaceAction = null; });
byId('prompt-form').addEventListener('submit', startDraft);
byId('blank-project').addEventListener('click', () => confirmReplacement(startBlankProject, 'Start a blank project?', 'Start blank project'));
byId('revision-form').addEventListener('submit', reviseDraft);
byId('fill-example').addEventListener('click', () => {
  const input = byId('prompt');
  input.value = examplePrompt;
  syncPromptOptions();
  input.focus();
});
byId('load-demo').addEventListener('click', turnIntoDemo);
byId('build-preview').addEventListener('click', () => run('preview', 'Building video preview…', buildPreview));
byId('preview-scene').addEventListener('click', () => run('preview', 'Building scene preview…', () => buildPreview('scene')));
byId('add-scene').addEventListener('click', addScene);
byId('duplicate-scene').addEventListener('click', duplicateScene);
byId('delete-scene').addEventListener('click', deleteScene);
byId('move-scene-earlier').addEventListener('click', () => moveScene(-1));
byId('move-scene-later').addEventListener('click', () => moveScene(1));
byId('timeline-strip').addEventListener('keydown', event => {
  const count = state.project?.scenes.length || 0;
  if (!count || state.busy) return;
  const indexes = {
    ArrowLeft: Math.max(0, state.sceneIndex - 1),
    ArrowRight: Math.min(count - 1, state.sceneIndex + 1),
    Home: 0,
    End: count - 1,
  };
  if (!Object.hasOwn(indexes, event.key)) return;
  event.preventDefault();
  stepScene(indexes[event.key]);
  revealSelectedScene();
  byId('timeline-strip').children[state.sceneIndex].focus();
});
byId('caption-style').addEventListener('change', event => updateProject({ captionStyle: event.target.value }));
for (const [id, property] of [['video-layout', 'aspect'], ['visual-layout', 'visualLayout']]) {
  byId(id).addEventListener('change', event => {
    const value = event.target.value;
    const update = { [property]: value };
    if (property === 'visualLayout') {
      if (value === 'topic' && state.project.background !== 'custom') update.background = 'minecraft';
      if (value !== 'topic' && state.project.background === 'minecraft') update.background = 'auto';
    }
    updateProject(update);
    if (state.view === 'draft' && ['scene', 'footage'].includes(state.tab)) renderEditor();
  });
}
byId('open-review').addEventListener('click', () => focusView('preview'));
byId('approve-export').addEventListener('click', exportVideo);
byId('show-export').addEventListener('click', showFile);
byId('cancel-job').addEventListener('click', cancel);
byId('notice-dismiss').addEventListener('click', () => notice(''));
byId('settings').addEventListener('click', () => openSettings());
byId('apply-placements').addEventListener('click', applyImagePlacements);
byId('cancel-placements').addEventListener('click', () => byId('image-placement-dialog').close());
byId('image-placement-dialog').addEventListener('close', () => { state.imageReview = null; });
byId('close-settings').addEventListener('click', () => byId('settings-dialog').close());
byId('settings-dialog').addEventListener('close', () => {
  byId('api-key').value = '';
  byId('eleven-key').value = '';
});
byId('settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  saveSettings();
});
byId('remove-key').addEventListener('click', () => saveSettings('gemini'));
byId('remove-eleven-key').addEventListener('click', () => saveSettings('eleven'));
byId('load-voices').addEventListener('click', loadVoices);
byId('eleven-voice-list').addEventListener('change', (event) => {
  if (event.target.value) byId('eleven-voice').value = event.target.value;
});
byId('get-eleven-key').addEventListener('click', async () => {
  try {
    await api.openExternal({ url: 'https://elevenlabs.io/app/developers/api-keys' });
  } catch (error) {
    settingsError(plainError(error));
  }
});
byId('get-key').addEventListener('click', async () => {
  try {
    await api.openExternal({ url: 'https://aistudio.google.com/app/apikey' });
  } catch (error) {
    settingsError(plainError(error));
  }
});
byId('preview-video').addEventListener('error', () => {
  if (!state.preview) return;
  invalidatePreview();
  renderControls();
  notice('The video preview could not be played. Build it again to review your edits.', 'error');
});
byId('preview-video').addEventListener('loadedmetadata', () => {
  if (!state.preview) return;
  state.previewPlayable = true;
  renderControls();
});
byId('preview-video').addEventListener('timeupdate', refreshPlayhead);

renderControls();
if (api) {
  api.onProgress(updateProgress);
  api.getSettings().then((settings) => {
    state.settings = settings;
    status();
  }).catch((error) => {
    status();
    notice(plainError(error), 'error');
  });
} else {
  status();
  notice('Open Splice Desk as a desktop app to generate and render videos.', 'error');
}
