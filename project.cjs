const { createHash } = require('node:crypto');

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const BACKGROUNDS = new Set(['auto', 'title', 'shuffle', 'violet', 'ember', 'ocean', 'custom']);
const CAPTION_STYLES = new Set(['word', 'punch', 'classic', 'off']);
const VISUAL_LAYOUTS = new Set(['commentary', 'blur', 'split', 'single']);
const SCENE_VISUALS = new Set(['auto', 'footage', 'title']);
const DEMO_FOOTAGE = [
  {
    id: 'demo-daylight',
    file: 'daylight.mp4',
    title: 'Flight over clouds',
    author: 'L. Shyamal',
    license: 'CC0 1.0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
    url: 'https://commons.wikimedia.org/wiki/File:Flight_over_clouds.webm',
    downloadUrl: 'https://upload.wikimedia.org/wikipedia/commons/2/2d/Flight_over_clouds.webm',
    duration: 10,
  },
  {
    id: 'demo-orbit',
    file: 'orbit.mp4',
    title: 'Cloudy Earth from orbit',
    author: 'NASA / Nick Hague',
    license: 'Public domain',
    licenseUrl: 'https://creativecommons.org/publicdomain/mark/1.0/',
    url: 'https://commons.wikimedia.org/wiki/File:Time-lapse_Earth_Flyover_from_NASA_Astronaut_in_Space.webm',
    downloadUrl: 'https://upload.wikimedia.org/wikipedia/commons/2/24/Time-lapse_Earth_Flyover_from_NASA_Astronaut_in_Space.webm',
    duration: 40,
  },
  ...[
    { id: 'demo-sunset', file: 'sunset.mp4', title: 'Cape Royal sunset' },
    { id: 'demo-twilight', file: 'twilight.mp4', title: 'Cape Royal twilight' },
  ].map(shot => ({
    ...shot,
    author: 'Grand Canyon National Park / National Park Service',
    license: 'Public domain',
    licenseUrl: 'https://creativecommons.org/publicdomain/mark/1.0/',
    url: 'https://commons.wikimedia.org/wiki/File:Grand_Canyon_National_Park_B-roll_Video-_Cape_Royal_Sunset_-_Time-lapse_(8661965788).webm',
    downloadUrl: 'https://upload.wikimedia.org/wikipedia/commons/2/2e/Grand_Canyon_National_Park_B-roll_Video-_Cape_Royal_Sunset_-_Time-lapse_%288661965788%29.webm',
    duration: 12,
  })),
];

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function list(value, limit) {
  return Array.isArray(value) ? value.slice(0, limit) : [];
}

function sceneSeconds(value, fallback, limit) {
  if (value == null || value === '') return fallback;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.min(limit, Math.max(0, seconds)) : fallback;
}

function httpsUrl(value) {
  try {
    const url = new URL(text(value, 2000));
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url.href : '';
  } catch {
    return '';
  }
}

function commonsMedia(value, thumbnail = false) {
  const candidate = httpsUrl(value);
  if (!candidate) return '';
  const url = new URL(candidate);
  const hosts = thumbnail ? ['upload.wikimedia.org', 'thumb.wikimedia.org'] : ['upload.wikimedia.org'];
  if (!hosts.includes(url.hostname) || !url.pathname.startsWith('/wikipedia/commons/')) return '';
  const extensions = thumbnail ? /\.(?:jpg|jpeg|png|webp)$/i : /\.(?:webm|ogv|ogg|mp4)$/i;
  return extensions.test(url.pathname) ? url.href : '';
}

function normalizeProject(value) {
  if (!value || typeof value !== 'object') throw new Error('This project file could not be read.');

  const sources = list(value.sources, 100).map(source => ({
    id: text(source?.id, 100),
    title: text(source?.title, 250),
    url: httpsUrl(source?.url),
    excerpt: text(source?.excerpt, 3000),
    userProvided: Boolean(source?.userProvided),
  })).filter(source => source.id && source.title && source.url);
  const assets = list(value.assets, 60).map(asset => ({
    id: text(asset?.id, 100),
    title: text(asset?.title, 250),
    author: text(asset?.author, 250),
    license: text(asset?.license, 100),
    licenseUrl: httpsUrl(asset?.licenseUrl),
    url: httpsUrl(asset?.url),
    downloadUrl: commonsMedia(asset?.downloadUrl),
    thumbnailUrl: commonsMedia(asset?.thumbnailUrl, true),
    path: text(asset?.path, 2000),
    duration: Math.max(0, Number(asset?.duration) || 0),
    width: Math.max(0, Number(asset?.width) || 0),
    height: Math.max(0, Number(asset?.height) || 0),
  })).filter(asset => asset.id && asset.title && asset.url && asset.downloadUrl);
  const sourceIds = new Set(sources.map(source => source.id));
  const assetIds = new Set(assets.map(asset => asset.id));
  const clips = new Set(list(value.clips, 50).map(clip => text(clip, 2000)).filter(Boolean));
  const scenes = list(value.scenes, 150).filter(scene => scene && typeof scene === 'object').map(scene => ({
    heading: text(scene?.heading, 100),
    narration: text(scene?.narration, 6500),
    overlay: text(scene?.overlay, 340),
    sourceIds: [...new Set(list(scene?.sourceIds, 8).filter(id => sourceIds.has(id)))],
    clipId: assetIds.has(scene?.clipId) ? scene.clipId : '',
    clipPath: clips.has(scene.clipPath) ? scene.clipPath : '',
    clipStartSeconds: sceneSeconds(scene.clipStartSeconds, null, 86400),
    secondaryClipId: assetIds.has(scene.secondaryClipId) ? scene.secondaryClipId : '',
    secondaryClipPath: clips.has(scene.secondaryClipPath) ? scene.secondaryClipPath : '',
    secondaryClipStartSeconds: sceneSeconds(scene.secondaryClipStartSeconds, null, 86400),
    durationSeconds: sceneSeconds(scene.durationSeconds, 0, 1800),
    framing: scene.framing === 'fit' || (scene.framing !== 'fill' && value.visualLayout === 'blur') ? 'fit' : 'fill',
    visual: SCENE_VISUALS.has(scene.visual) ? scene.visual : 'auto',
  }));
  const topics = list(value.topics, 12).map(topic => typeof topic === 'string'
    ? text(topic, 200)
    : { title: text(topic?.title, 200), angle: text(topic?.angle || topic?.description || topic?.reason, 650) });
  const targetSeconds = Math.max(15, Math.min(1800, Math.round(Number(value.targetSeconds) || 60)));

  return {
    title: text(value.title, 160) || 'Untitled video',
    description: text(value.description, 2000),
    prompt: text(value.prompt, 6000),
    targetSeconds,
    aspect: value.aspect === 'landscape' ? 'landscape' : 'portrait',
    scenes,
    sources,
    assets,
    background: BACKGROUNDS.has(value.background) ? value.background : 'auto',
    clips: [...clips],
    visualLayout: VISUAL_LAYOUTS.has(value.visualLayout) ? value.visualLayout : 'split',
    captionStyle: CAPTION_STYLES.has(value.captionStyle) ? value.captionStyle : 'punch',
    narration: true,
    warnings: list(value.warnings, 30).map(item => text(item, 550)).filter(Boolean),
    topics,
  };
}

function projectHash(project) {
  return createHash('sha256').update(JSON.stringify(normalizeProject(project))).digest('hex');
}

function assertRenderable(project, sceneIndex) {
  if (!project.scenes.length) throw new Error('Add a scene before you preview.');
  const selected = sceneIndex == null ? project.scenes : [project.scenes[sceneIndex]];
  if (!selected[0]) throw new Error('Select a scene from the timeline.');
  const empty = selected.findIndex(scene =>
    !scene.narration && !scene.heading && !scene.overlay && !scene.clipId && !scene.clipPath &&
      !scene.secondaryClipId && !scene.secondaryClipPath && !scene.durationSeconds
  );
  if (empty >= 0) throw new Error(`Scene ${(sceneIndex ?? empty) + 1} needs narration, a visual, or a duration.`);
}

function bundledDemoFile(asset) {
  return DEMO_FOOTAGE.find(shot => shot.id === asset.id && shot.downloadUrl === asset.downloadUrl)?.file;
}

function demoProject() {
  return normalizeProject({
    title: 'Why the sky turns blue',
    prompt: 'Make a short, curious explainer about the science behind a blue sky and a red sunset.',
    description: 'A short explainer with moving footage of Earth from orbit and a Grand Canyon sunset.',
    targetSeconds: 45,
    aspect: 'portrait',
    background: 'auto',
    visualLayout: 'commentary',
    captionStyle: 'word',
    assets: DEMO_FOOTAGE,
    scenes: [
      {
        heading: 'Same sun. Different sky.',
        overlay: 'The color changes with the path of the light.',
        narration: 'Look at the blue above the clouds, then at that thin blue edge around Earth. Both colors come from sunlight traveling through air.',
        clipId: 'demo-daylight',
        clipStartSeconds: 0,
        secondaryClipId: 'demo-orbit',
        secondaryClipStartSeconds: 0,
        sourceIds: ['nasa-blue-sky'],
      },
      {
        heading: 'Blue light scatters',
        overlay: 'Shorter wavelengths scatter more strongly.',
        narration: 'When sunlight enters the atmosphere, molecules in the air scatter its shorter, blue wavelengths more strongly. That scattered blue light reaches you from across the sky.',
        clipId: 'demo-orbit',
        clipStartSeconds: 18,
        secondaryClipId: 'demo-orbit',
        sourceIds: ['nasa-blue-sky'],
      },
      {
        heading: 'The long way through',
        overlay: 'Sunlight crosses more air near the horizon.',
        narration: 'Now watch the sun dip below the canyon rim. The low angle sends its light through a longer stretch of air before it reaches you.',
        clipId: 'demo-sunset',
        clipStartSeconds: 0,
        secondaryClipId: 'demo-orbit',
        sourceIds: ['nasa-blue-sky'],
      },
      {
        heading: 'The colors that reach us',
        overlay: 'More red and orange light reaches your eyes.',
        narration: 'As blue light scatters along that longer path, red and orange dominate the sunset. The light in both views started out the same.',
        clipId: 'demo-twilight',
        clipStartSeconds: 3,
        secondaryClipId: 'demo-orbit',
        sourceIds: ['nasa-blue-sky'],
      },
    ],
    sources: [{
      id: 'nasa-blue-sky',
      title: 'Why Is the Sky Blue? · NASA Space Place',
      url: 'https://spaceplace.nasa.gov/blue-sky/en/',
      excerpt: 'NASA explains how shorter wavelengths scatter in the atmosphere and why the longer path at sunset makes the sky look red.',
    }],
  });
}

module.exports = { DEFAULT_MODEL, assertRenderable, bundledDemoFile, commonsMedia, demoProject, httpsUrl, normalizeProject, projectHash };
