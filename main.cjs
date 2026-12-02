const { app, BrowserWindow, dialog, ipcMain, protocol, safeStorage, shell } = require('electron');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const { createDraft, suggestImagePlacements } = require('./research.cjs');
const { renderVideo } = require('./render.cjs');
const { createVoiceEngine } = require('./voice.cjs');
const { createElevenLabsVoice, DEFAULT_VOICE, listElevenLabsVoices, VOICE_ID, VOICE_MODEL } = require('./elevenlabs.cjs');
const { createMediaRegistry, downloadMedia, importMedia, ownedMedia } = require('./media.cjs');
const { DEFAULT_MODEL, assertRenderable, bundledDemoFile, demoProject, httpsUrl, isPhoto, minecraftFootage, normalizeProject, projectHash } = require('./project.cjs');

protocol.registerSchemesAsPrivileged([{
  scheme: 'studio-media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);

const uiFile = path.join(__dirname, 'ui', 'index.html');
const demoFootageDir = path.join(
  app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked') : __dirname,
  'assets', 'demo-footage'
);
const registry = createMediaRegistry();
const execute = promisify(execFile);
let activeJob;
let window;
let paths;
let voiceEngine;
let settings = { model: DEFAULT_MODEL, encryptedKey: '', elevenEncryptedKey: '', elevenVoice: DEFAULT_VOICE, elevenEnabled: true };
let sessionKey = '';
let sessionElevenKey = '';
let settingsRevision = 0;
let reviewed;
let previewHistory = [];
let lastExport = '';
let quitting = false;

function bytesPath(name) {
  const override = process.env[`SPLICE_${name.toUpperCase()}_PATH`];
  if (override) return override;
  if (app.isPackaged && process.platform === 'win32') return path.join(process.resourcesPath, 'ffmpeg', name + '.exe');
  if (process.platform === 'darwin') {
    const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, 'stage', 'darwin');
    const bundled = path.join(root, 'ffmpeg', name);
    if (app.isPackaged || existsSync(bundled)) return bundled;
  }
  return name;
}

async function atomicText(filename, content) {
  const temporary = path.join(path.dirname(filename), `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, filename);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

function encryptionAvailable() {
  return safeStorage.isEncryptionAvailable()
    && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
}

function storedKey(encrypted, session) {
  if (session) return session;
  if (!encrypted || !encryptionAvailable()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  } catch {
    return '';
  }
}

const apiKey = () => storedKey(settings.encryptedKey, sessionKey);
const elevenKey = () => storedKey(settings.elevenEncryptedKey, sessionElevenKey);

function narrationEngine() {
  const key = settings.elevenEnabled && elevenKey();
  return key ? createElevenLabsVoice({
    key, voice: settings.elevenVoice, cachePath: paths.voiceCache, align: voiceEngine.align,
  }) : voiceEngine;
}

async function publicSettings() {
  const voice = await voiceEngine.status();
  return {
    hasKey: Boolean(apiKey()),
    hasElevenKey: Boolean(elevenKey()),
    model: settings.model,
    elevenVoice: settings.elevenVoice,
    elevenEnabled: settings.elevenEnabled,
    voiceAvailable: typeof voice === 'boolean' ? voice : Boolean(voice?.available),
  };
}

function validatedKey(value, provider) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length > 400 || /\s/u.test(key)) throw new Error('Paste a valid ' + provider + ' API key.');
  return key;
}

function editCredential(encrypted, session, key, clear) {
  if (clear) return { encrypted: '', session: '' };
  if (!key) return { encrypted, session };
  return encryptionAvailable()
    ? { encrypted: safeStorage.encryptString(key).toString('base64'), session: '' }
    : { encrypted: '', session: key };
}

function readElevenVoice(value) {
  const id = typeof value?.id === 'string' ? value.id.trim() || DEFAULT_VOICE.id : DEFAULT_VOICE.id;
  const model = typeof value?.model === 'string' ? value.model.trim() || DEFAULT_VOICE.model : DEFAULT_VOICE.model;
  const speed = value?.speed ?? DEFAULT_VOICE.speed;
  const stability = value?.stability ?? DEFAULT_VOICE.stability;
  if (!VOICE_ID.test(id) || !VOICE_MODEL.test(model)) throw new Error('Enter a valid ElevenLabs voice ID and model.');
  if (!Number.isFinite(speed) || speed < 0.7 || speed > 1.2 || !Number.isFinite(stability) || stability < 0 || stability > 1) {
    throw new Error('Choose an ElevenLabs speed between 0.7 and 1.2 and stability between 0 and 1.');
  }
  return { id, model, speed, stability };
}

async function updateSettings(value) {
  const next = { ...settings };
  if (typeof value?.model === 'string') {
    next.model = value.model.trim() || DEFAULT_MODEL;
    if (!/^gemini-[a-z0-9.-]{1,80}$/.test(next.model)) throw new Error('Enter a valid Gemini model name.');
  }

  if (value?.elevenVoice) next.elevenVoice = readElevenVoice(value.elevenVoice);
  if (typeof value?.elevenEnabled === 'boolean') next.elevenEnabled = value.elevenEnabled;
  const gemini = editCredential(settings.encryptedKey, sessionKey, validatedKey(value?.apiKey, 'Gemini'), value?.clearKey);
  const eleven = editCredential(settings.elevenEncryptedKey, sessionElevenKey, validatedKey(value?.elevenKey, 'ElevenLabs'), value?.clearElevenKey);
  next.encryptedKey = gemini.encrypted;
  next.elevenEncryptedKey = eleven.encrypted;

  await atomicText(paths.settings, JSON.stringify(next, null, 2));
  settings = next;
  sessionKey = gemini.session;
  sessionElevenKey = eleven.session;
  settingsRevision += 1;
  reviewed = undefined;
  return publicSettings();
}

function notify(event) {
  if (!window || window.isDestroyed()) return;
  const percent = Math.max(0, Math.min(100, Math.round(Number(event?.percent) || 0)));
  window.webContents.send('studio:progress', { percent, message: String(event?.message || '') });
}

function runJob(work) {
  if (activeJob) throw new Error('Wait for the current task to finish or cancel it.');
  const controller = new AbortController();
  const job = { controller };
  activeJob = job;
  job.promise = Promise.resolve().then(() => work(controller.signal)).catch(error => {
    if (controller.signal.aborted) throw new Error('Canceled.');
    throw error;
  }).finally(() => {
    if (activeJob === job) activeJob = undefined;
  });
  return job.promise;
}

async function generate(payload, signal) {
  const key = apiKey();
  if (!key) throw new Error('Add your Gemini API key in Settings to generate a draft.');
  const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim().slice(0, 6000) : '';
  if (!prompt) throw new Error('Enter a prompt for your video.');
  const targetSeconds = Math.max(15, Math.min(1800, Math.round(Number(payload.targetSeconds) || 60)));
  const aspect = payload.aspect === 'landscape' ? 'landscape' : 'portrait';
  const previous = payload.previous ? normalizeProject(payload.previous) : undefined;
  const long = payload.format === 'long' || (payload.format !== 'short' && targetSeconds > 180);
  const visualLayout = previous?.visualLayout || (long ? 'blur' : 'topic');
  const excludedSourceIds = Array.isArray(payload.excludedSourceIds)
    ? payload.excludedSourceIds.filter(id => typeof id === 'string').slice(0, 100)
    : [];
  const addedSources = Array.isArray(payload.addedSources)
    ? payload.addedSources.slice(0, 20).map(source => ({
      title: typeof source?.title === 'string' ? source.title.trim().slice(0, 250) : '',
      url: httpsUrl(source?.url),
      excerpt: typeof source?.excerpt === 'string' ? source.excerpt.trim().slice(0, 3000) : '',
    })).filter(source => source.title && source.url && source.excerpt)
    : [];
  const addedSourceUrls = Array.isArray(payload.addedSourceUrls)
    ? payload.addedSourceUrls.slice(0, 20).map(httpsUrl).filter(Boolean) : [];
  const feedback = typeof payload.feedback === 'string' ? payload.feedback.trim().slice(0, 6000) : '';

  const draft = await createDraft({
    prompt, targetSeconds, aspect, visualLayout, previous, feedback, excludedSourceIds, addedSources, addedSourceUrls,
    apiKey: key, model: settings.model, signal, onProgress: notify,
  });
  return normalizeProject({
    ...draft, prompt, targetSeconds, aspect,
    background: previous?.background || (visualLayout === 'topic' ? 'minecraft' : 'auto'),
    backgroundSeed: previous?.backgroundSeed || randomUUID(),
    backgroundClipPath: previous?.backgroundClipPath,
    clips: previous?.clips || [],
    captionStyle: previous?.captionStyle || (long ? 'punch' : 'word'),
    visualLayout,
  });
}

async function prepareMedia(project, signal) {
  const authorized = new Map(await Promise.all(project.clips.map(async clip =>
    [clip, await ownedMedia(paths.imports, clip, isPhoto(clip) ? 'image' : 'video')])));
  const clips = [...new Set([...authorized.values()].filter(Boolean))];
  const topic = project.visualLayout === 'topic';
  const videos = clips.filter(clip => !isPhoto(clip));
  if (!topic && project.background === 'custom' && !videos.length && project.scenes.some(scene => scene.visual === 'auto')) {
    throw new Error('Import a background video or choose a different background.');
  }

  const assets = project.assets.filter(asset => !topic || asset.kind === 'image').map(asset => ({ ...asset, path: '' }));
  const warnings = [];
  const paired = project.visualLayout === 'split' || project.visualLayout === 'commentary';
  let background;
  let backgroundPath = '';
  if (topic && project.background === 'custom') {
    backgroundPath = authorized.get(project.backgroundClipPath) || videos[0];
    if (!backgroundPath) throw new Error('Import a video for the bottom layer or select Minecraft parkour.');
  } else if (topic) {
    background = { ...minecraftFootage(project.backgroundSeed || project.title) };
    background.path = await ownedMedia(demoFootageDir, path.join(demoFootageDir, background.file));
    if (!background.path) throw new Error('The bundled parkour footage is missing. Reinstall Splice Desk or import a background video.');
  }
  const eligible = project.scenes.filter(scene => scene.visual !== 'title' && (topic || project.background === 'auto' || scene.visual === 'footage'));
  const selected = new Set(eligible.flatMap(scene => [
    authorized.get(scene.clipPath) ? '' : scene.clipId,
    paired && !authorized.get(scene.secondaryClipPath) ? scene.secondaryClipId : '',
  ]).filter(Boolean));
  const downloads = assets.filter(asset => selected.has(asset.id));
  if (!topic && eligible.length && !downloads.length && !videos.length) {
    const additional = assets.filter(asset => !selected.has(asset.id) && asset.kind !== 'image');
    downloads.push(...additional.slice(0, paired ? 3 : 1));
  }

  let complete = 0;
  if (downloads.length) notify({ percent: 2, message: topic ? 'Preparing your topic images…' : 'Finding footage for your scenes…' });
  for (let index = 0; index < downloads.length; index += 3) {
    signal.throwIfAborted();
    await Promise.all(downloads.slice(index, index + 3).map(async asset => {
      try {
        const bundledFile = bundledDemoFile(asset);
        const bundledPath = bundledFile ? await ownedMedia(demoFootageDir, path.join(demoFootageDir, bundledFile), asset.kind) : '';
        asset.path = bundledPath || await downloadMedia(asset, paths.downloads, signal);
      } catch {
        signal.throwIfAborted();
        warnings.push(`Footage unavailable: ${asset.title}. Review the replacement visual in your preview.`);
      }
      complete += 1;
      notify({ percent: 2 + Math.round(10 * complete / downloads.length), message: `Preparing footage · ${complete}/${downloads.length}` });
    }));
  }

  const readyAssets = assets.filter(asset => asset.path);
  const readyIds = new Set(readyAssets.map(asset => asset.id));
  if (background) readyAssets.push(background);
  const scenes = project.scenes.map((scene, index) => {
    if (topic) {
      const clipPath = isPhoto(scene.clipPath) ? authorized.get(scene.clipPath) || '' : '';
      const clipId = readyIds.has(scene.clipId) ? scene.clipId : '';
      if (scene.visual !== 'title' && !clipPath && !clipId) warnings.push('Scene ' + (index + 1) + ' uses a title until you choose a topic image.');
      return {
        ...scene, clipPath, clipId, clipStartSeconds: null,
        secondaryClipPath: backgroundPath || '', secondaryClipId: background?.id || '', secondaryClipStartSeconds: null,
      };
    }
    const clipPath = authorized.get(scene.clipPath) || '';
    const secondaryClipPath = paired ? authorized.get(scene.secondaryClipPath) || '' : '';
    if (scene.visual !== 'title' && scene.clipPath && !clipPath) {
      warnings.push(`Scene ${index + 1} cannot locate ${path.basename(scene.clipPath)}. Re-import the clip to use it.`);
    }
    if (paired && scene.visual !== 'title' && scene.secondaryClipPath && !secondaryClipPath) {
      warnings.push(`Scene ${index + 1} cannot locate its second clip. Re-import ${path.basename(scene.secondaryClipPath)} to use it.`);
    }
    const canUseAsset = scene.visual !== 'title' && (project.background === 'auto' || scene.visual === 'footage');
    return {
      ...scene, clipPath, secondaryClipPath,
      clipId: canUseAsset && readyIds.has(scene.clipId) ? scene.clipId : '',
      secondaryClipId: paired && canUseAsset && readyIds.has(scene.secondaryClipId) ? scene.secondaryClipId : '',
    };
  });
  return { project: { ...project, clips: topic ? clips : videos, scenes, assets: readyAssets }, warnings };
}

async function suggestImages(payload, signal) {
  const key = apiKey();
  if (!key) throw new Error('Add your Gemini API key in Settings to suggest placements for your images.');
  const project = normalizeProject(payload?.project);
  if (!project.scenes.length) throw new Error('Add a scene before placing images.');
  const images = [];
  const imported = project.clips.filter(isPhoto);
  for (const file of imported) {
    signal.throwIfAborted();
    const source = await ownedMedia(paths.imports, file, 'image');
    if (!source) continue;
    const { stdout } = await execute(bytesPath('ffmpeg'), [
      '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe', '-i', source,
      '-frames:v', '1', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease', '-q:v', '4',
      '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
    ], {
      signal, encoding: 'buffer', windowsHide: true, maxBuffer: 1024 * 1024, timeout: 20000,
    }).catch(error => {
      signal.throwIfAborted();
      throw new Error('Could not read image ' + path.basename(source) + '.', { cause: error });
    });
    if (stdout.length) images.push({ name: path.basename(source), path: file, jpeg: stdout.toString('base64') });
    notify({ percent: Math.round(45 * images.length / imported.length), message: 'Preparing image thumbnails' });
  }
  if (!images.length) throw new Error('Import one or more topic images first.');
  notify({ percent: 50, message: 'Matching images to the script' });
  const placements = await suggestImagePlacements({
    apiKey: key, model: settings.model, title: project.title, prompt: project.prompt,
    scenes: project.scenes, images, notes: typeof payload.notes === 'string' ? payload.notes.trim().slice(0, 2500) : '', signal,
  });
  const byPath = new Map(images.map(image => [image.path, image.jpeg]));
  return placements.map(placement => ({ ...placement, thumbnail: byPath.get(placement.path) }));
}

async function previewVideo(payload, signal, singleScene = false) {
  const input = normalizeProject(payload?.project);
  const sceneIndex = singleScene ? payload?.index : null;
  if (singleScene && !Number.isInteger(sceneIndex)) throw new Error('Select a scene from the timeline.');
  assertRenderable(input, sceneIndex);
  reviewed = undefined;
  const revision = settingsRevision;
  const narration = narrationEngine();
  const { project, warnings } = await prepareMedia(input, signal);
  const previewProject = singleScene ? { ...project, scenes: [project.scenes[sceneIndex]] } : project;
  const folder = await fs.mkdtemp(path.join(paths.previews, 'render-'));
  const outputPath = path.join(folder, 'preview.mp4');

  try {
    const result = await renderVideo({
      project: previewProject, outputPath, voiceEngine: narration, signal, preview: true,
      sceneIndexOffset: sceneIndex ?? 0,
      ffmpegPath: bytesPath('ffmpeg'), ffprobePath: bytesPath('ffprobe'),
      onProgress: ({ percent, message }) => notify({ percent: 12 + percent * 0.88, message }),
    });
    signal.throwIfAborted();
    const media = registry.add(outputPath);
    previewHistory.push({ folder, id: media.id });
    if (previewHistory.length > 2) {
      const oldest = previewHistory.shift();
      registry.remove(oldest.id);
      await fs.rm(oldest.folder, { recursive: true, force: true }).catch(() => {});
    }
    if (!singleScene && revision === settingsRevision) reviewed = { hash: projectHash(input), project, narration };
    return {
      url: media.url,
      duration: result?.duration,
      sceneTimings: result?.sceneTimings,
      warnings: [...warnings, ...(result?.warnings || [])],
    };
  } catch (error) {
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function safeBasename(title) {
  return title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/^[. ]+|[. ]+$/g, '').slice(0, 80) || 'Splice video';
}

function credits(project) {
  const lines = [project.title, '', 'Research sources'];
  for (const source of project.sources) lines.push(`- ${source.title}\n  ${source.url}`);
  if (project.assets.length) {
    lines.push('', 'Images and footage');
    for (const asset of project.assets) {
      lines.push(`- ${asset.title} by ${asset.author || 'the credited creator'}\n  ${asset.url}\n  ${asset.license} ${asset.licenseUrl}\n  Footage may have been trimmed, resized, cropped, muted, or looped.`);
    }
  }
  return lines.join('\n') + '\n';
}

async function saveCredits(outputPath, project) {
  const base = outputPath.slice(0, -4);
  const content = credits(project);
  for (let index = 1; index <= 100; index += 1) {
    const suffix = index === 1 ? '' : '-' + index;
    const filename = base + '.credits' + suffix + '.txt';
    try {
      await fs.writeFile(filename, content, { encoding: 'utf8', flag: 'wx' });
      return filename;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('All adjacent credits filenames are in use.');
}

async function exportVideo(payload, signal) {
  const draft = normalizeProject(payload?.project);
  assertRenderable(draft);
  const approved = reviewed;
  if (!approved || approved.hash !== projectHash(draft)) throw new Error('Build a new preview for your current edits before exporting.');
  const selected = await dialog.showSaveDialog(window, {
    title: 'Export approved video',
    defaultPath: path.join(app.getPath('videos'), safeBasename(draft.title) + '.mp4'),
    filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
  });
  signal.throwIfAborted();
  if (selected.canceled || !selected.filePath) return { canceled: true };

  const outputPath = selected.filePath.toLowerCase().endsWith('.mp4') ? selected.filePath : selected.filePath + '.mp4';
  const inputs = [...approved.project.clips, ...approved.project.assets.map(asset => asset.path)];
  const existing = await fs.realpath(outputPath).catch(() => path.resolve(outputPath));
  if (inputs.some(input => path.relative(existing, input) === '')) throw new Error('Choose a save location away from your input footage.');
  const result = await renderVideo({
    project: approved.project, outputPath, voiceEngine: approved.narration, onProgress: notify, signal,
    ffmpegPath: bytesPath('ffmpeg'), ffprobePath: bytesPath('ffprobe'),
  });

  lastExport = outputPath;
  let creditsPath;
  let warning;
  try {
    creditsPath = await saveCredits(outputPath, approved.project);
  } catch {
    warning = 'The MP4 saved. The separate source and footage credits file could not be written.';
  }
  return { path: outputPath, duration: result?.duration, creditsPath, warning };
}

function registerHandlers() {
  const handlers = {
    getSettings: publicSettings,
    saveSettings: updateSettings,
    listVoices: payload => listElevenLabsVoices(validatedKey(payload?.elevenKey, 'ElevenLabs') || elevenKey()),
    suggestImages: payload => runJob(signal => suggestImages(payload, signal)),
    createDraft: payload => runJob(signal => generate(payload, signal)),
    demo: () => {
      reviewed = undefined;
      return demoProject();
    },
    addClips: async payload => {
      const kind = payload?.kind === 'image' ? 'image' : 'video';
      const choice = await dialog.showOpenDialog(window, {
        title: kind === 'image' ? 'Import topic images' : 'Import background footage',
        properties: ['openFile', 'multiSelections'],
        filters: kind === 'image' ? [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp'] }]
          : [{ name: 'Video', extensions: ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'ogv', 'ogg', 'avi'] }],
      });
      return choice.canceled ? [] : await Promise.all(choice.filePaths.slice(0, 20).map(file => importMedia(file, paths.imports, kind)));
    },
    preview: payload => runJob(signal => previewVideo(payload, signal)),
    previewScene: payload => runJob(signal => previewVideo(payload, signal, true)),
    exportVideo: payload => runJob(signal => exportVideo(payload, signal)),
    cancel: () => {
      activeJob?.controller.abort();
    },
    saveProject: async payload => {
      const project = normalizeProject(payload?.project);
      const chosen = await dialog.showSaveDialog(window, {
        title: 'Save project',
        defaultPath: path.join(app.getPath('documents'), safeBasename(project.title) + '.splice.json'),
        filters: [{ name: 'Splice Desk project', extensions: ['json'] }],
      });
      if (chosen.canceled || !chosen.filePath) return { canceled: true };
      await atomicText(chosen.filePath, JSON.stringify({ version: 1, project }, null, 2));
      return { path: chosen.filePath };
    },
    openProject: async () => {
      const chosen = await dialog.showOpenDialog(window, {
        title: 'Open project',
        properties: ['openFile'],
        filters: [{ name: 'Splice Desk project', extensions: ['json'] }],
      });
      if (chosen.canceled || !chosen.filePaths.length) return { canceled: true };
      const file = chosen.filePaths[0];
      try {
        if ((await fs.stat(file)).size > 12 * 1024 * 1024) throw new Error('Project exceeds the file size limit.');
        const document = JSON.parse(await fs.readFile(file, 'utf8'));
        if (document?.version !== 1) throw new Error('Unsupported project version.');
        const project = normalizeProject(document.project);
        reviewed = undefined;
        return { path: file, project };
      } catch {
        throw new Error('This file is not a readable Splice Desk project.');
      }
    },
    openExternal: async payload => {
      const url = httpsUrl(payload?.url);
      if (url) await shell.openExternal(url);
    },
    showItem: payload => {
      if (lastExport && payload?.path === lastExport) shell.showItemInFolder(lastExport);
    },
  };

  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`studio:${name}`, (event, payload) => {
      if (!window || event.sender !== window.webContents || event.senderFrame?.url !== pathToFileURL(uiFile).href) {
        throw new Error('The request did not come from the editor.');
      }
      return handler(payload);
    });
  }
}

function openWindow() {
  window = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: '#101114',
    title: 'Splice Desk',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => { window = undefined; });
  window.loadFile(uiFile);
}

async function start() {
  const folder = app.getPath('userData');
  paths = {
    settings: path.join(folder, 'settings.json'),
    imports: path.join(folder, 'imports'),
    downloads: path.join(folder, 'footage'),
    previews: path.join(folder, 'previews'),
    voiceCache: path.join(folder, 'narration'),
  };
  await fs.rm(paths.previews, { recursive: true, force: true }).catch(() => {});
  await Promise.all([paths.imports, paths.downloads, paths.previews, paths.voiceCache].map(file => fs.mkdir(file, { recursive: true })));
  try {
    const saved = JSON.parse(await fs.readFile(paths.settings, 'utf8'));
    if (typeof saved.model === 'string' && /^gemini-[a-z0-9.-]{1,80}$/.test(saved.model)) settings.model = saved.model;
    if (typeof saved.encryptedKey === 'string') settings.encryptedKey = saved.encryptedKey;
    if (typeof saved.elevenEncryptedKey === 'string') settings.elevenEncryptedKey = saved.elevenEncryptedKey;
    settings.elevenEnabled = saved.elevenEnabled !== false;
    settings.elevenVoice = readElevenVoice(saved.elevenVoice);
  } catch {
    // Start with defaults if there is no readable settings file.
  }

  voiceEngine = createVoiceEngine({
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    cachePath: paths.voiceCache,
  });

  protocol.handle('studio-media', request => registry.serve(request));
  registerHandlers();
  openWindow();
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.whenReady().then(start).catch(error => {
    dialog.showErrorBox('Splice Desk could not start', error.message);
    app.quit();
  });
  app.on('activate', () => {
    if (process.platform === 'darwin' && voiceEngine && !window) openWindow();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
    else {
      reviewed = undefined;
      activeJob?.controller.abort();
    }
  });
  app.on('before-quit', event => {
    if (!activeJob || quitting) return;
    event.preventDefault();
    quitting = true;
    activeJob.controller.abort();
    activeJob.promise.catch(() => {}).finally(() => app.quit());
  });
} else {
  app.quit();
}
