'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { availableParallelism } = require('node:os');
const path = require('node:path');
const { splitCaptionPhrases } = require('./voice.cjs');

const FPS = 30;
const SILENT_TIMELINE_RATE = 24000;
const LEAD_SECONDS = 0.16;
const TAIL_SECONDS = 0.2;
const THEMES = {
  violet: [[10, 8, 25], [109, 55, 163], [45, 64, 146], [163, 49, 109]],
  ember: [[20, 9, 22], [176, 59, 31], [119, 50, 90], [194, 89, 40]],
  ocean: [[4, 15, 26], [19, 103, 141], [37, 57, 137], [19, 133, 101]]
};
const THEME_NAMES = Object.keys(THEMES);
const APPLE_SILICON = process.platform === 'darwin' && process.arch === 'arm64';
const FONT = process.platform === 'darwin' ? 'Helvetica Neue' : process.platform === 'win32' ? 'Arial' : 'DejaVu Sans';
const FILTER_THREADS = String(APPLE_SILICON ? Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2))) : 2);
const ACCENT = 'FFB7CE';
const SDR_PARAMS = 'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709';

function abortIfNeeded(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Render cancelled.'), { name: 'AbortError' });
  }
}

function run(command, args, { cwd, signal, progress, message }) {
  abortIfNeeded(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    let result = '';
    let lineBuffer = '';
    const stop = () => child.kill();
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-8000);
    });
    child.stdout.on('data', chunk => {
      if (!progress) {
        result = (result + chunk).slice(-16000);
        return;
      }
      lineBuffer += chunk;
      let newline = lineBuffer.indexOf('\n');
      while (newline !== -1) {
        const line = lineBuffer.slice(0, newline).trim();
        lineBuffer = lineBuffer.slice(newline + 1);
        const match = /^out_time_(?:us|ms)=(\d+)$/.exec(line);
        if (match) progress(Number(match[1]) / 1e6);
        newline = lineBuffer.indexOf('\n');
      }
    });
    child.on('error', error => {
      signal?.removeEventListener('abort', stop);
      reject(new Error(message + ' ' + error.message));
    });
    child.on('close', code => {
      signal?.removeEventListener('abort', stop);
      try {
        abortIfNeeded(signal);
        if (code !== 0) {
          const detail = stderr.trim().split(/\r?\n/).slice(-3).join(' ');
          throw new Error(message + (detail ? ' ' + detail : ''));
        }
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function hash(value) {
  let result = 2166136261;
  for (const character of String(value)) {
    result = Math.imul(result ^ character.codePointAt(0), 16777619);
  }
  return result >>> 0;
}

function localPath(value) {
  return typeof value === 'string' && path.isAbsolute(value) ? path.resolve(value) : null;
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function fileExists(file) {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

function chosenFootage(clipPath, clipId, assets, index, ordinal) {
  if (clipPath) {
    const file = localPath(clipPath);
    if (file) return assets.find(asset => samePath(file, asset.path)) || { path: file, title: path.basename(file) };
  } else if (clipId !== undefined && clipId !== null && clipId !== '') {
    const asset = assets.find(item => String(item.id) === String(clipId));
    if (asset) return asset;
  } else {
    return undefined;
  }
  throw new Error('Re-import or choose another ' + ordinal + ' clip for scene ' + (index + 1) + '.');
}

async function assignFootage(project, outputPath, indexOffset) {
  const assetById = new Map((project.assets || []).map(asset => [String(asset.id), asset]));
  const assets = [];
  for (const asset of assetById.values()) {
    const file = localPath(asset.path);
    if (file && await fileExists(file)) assets.push({ ...asset, path: file });
  }
  const imported = (project.clips || []).map(localPath).filter(Boolean).map(file =>
    assets.find(asset => samePath(file, asset.path)) || { path: file, title: path.basename(file) }
  );
  const available = [...imported];
  for (const asset of assets) {
    if (!available.some(other => samePath(other.path, asset.path))) available.push(asset);
  }
  const seed = hash(project.title || '');
  const bySeed = (a, b) => hash(a.path + seed) - hash(b.path + seed);
  const ordered = available.slice().sort(bySeed);
  const orderedImports = imported.slice().sort(bySeed);

  return project.scenes.map((scene, localIndex) => {
    const index = indexOffset + localIndex;
    const visualSeed = hash(seed + ':' + index);
    let asset;
    let theme;
    let secondary;
    const candidates = project.background === 'custom' && scene.visual !== 'footage' ? orderedImports : ordered;
    if (scene.visual !== 'title') {
      asset = chosenFootage(scene.clipPath, scene.clipId, assets, index, 'primary');
      if (project.visualLayout !== 'single') {
        secondary = chosenFootage(scene.secondaryClipPath, scene.secondaryClipId, assets, index, 'second');
      }
      if (!asset && (['custom', 'auto', 'shuffle'].includes(project.background) || scene.visual === 'footage') && candidates.length) {
        const alternatives = secondary ? candidates.filter(candidate => !samePath(candidate.path, secondary.path)) : candidates;
        const primaryPool = alternatives.length ? alternatives : candidates;
        asset = primaryPool[index % primaryPool.length];
      }
      if (project.visualLayout !== 'single') {
        if (!asset && secondary) asset = secondary;
        if (asset && !secondary) {
          const alternatives = candidates.filter(candidate => !samePath(candidate.path, asset.path));
          secondary = alternatives.length ? alternatives[index % alternatives.length] : asset;
        }
      }
      if (!asset && scene.visual !== 'footage') {
        if (Object.hasOwn(THEMES, project.background)) theme = project.background;
        if (project.background === 'shuffle') theme = THEME_NAMES[(index + seed) % THEME_NAMES.length];
      }
    }
    if ([asset, secondary].some(clip => clip && samePath(clip.path, outputPath))) {
      throw new Error('Choose an export filename different from the source footage.');
    }
    const sameSource = Boolean(asset && secondary && samePath(asset.path, secondary.path));
    return { ...scene, asset, secondary, sameSource, theme, index, visualSeed };
  });
}

async function confirmFootage(scenes, ffprobePath, cwd, signal) {
  const checked = new Map();
  for (const asset of scenes.flatMap(scene => [scene.asset, scene.secondary])) {
    if (!asset || checked.has(asset.path)) continue;
    abortIfNeeded(signal);
    if (!await fileExists(asset.path)) {
      throw new Error('Cannot find ' + path.basename(asset.path) + '. Re-import it or choose a different background.');
    }
    checked.set(asset.path, Number(asset.duration) || 0);
    if (!ffprobePath) continue;
    const result = await run(ffprobePath, [
      '-v', 'error', '-protocol_whitelist', 'file,pipe',
      '-select_streams', 'v:0', '-show_entries', 'stream=codec_type,duration:format=duration',
      '-of', 'json', asset.path
    ], {
      cwd,
      signal,
      message: 'Could not read ' + path.basename(asset.path) + '.'
    });
    const { streams, format } = JSON.parse(result);
    if (streams?.[0]?.codec_type !== 'video') {
      throw new Error(path.basename(asset.path) + ' has no video stream. Choose a different background clip.');
    }
    checked.set(asset.path, Number(streams[0].duration) || Number(format?.duration) || Number(asset.duration) || 0);
  }
  return checked;
}

function wavSamples(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' ||
      buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('The narration engine returned an unreadable WAV file.');
  }
  let format;
  let pcm;
  for (let start = 12; start + 8 <= buffer.length;) {
    const type = buffer.toString('ascii', start, start + 4);
    const bytes = buffer.readUInt32LE(start + 4);
    const data = start + 8;
    if (data + bytes > buffer.length) break;
    if (type === 'fmt ' && bytes >= 16) {
      format = {
        encoding: buffer.readUInt16LE(data),
        channels: buffer.readUInt16LE(data + 2),
        rate: buffer.readUInt32LE(data + 4),
        bits: buffer.readUInt16LE(data + 14)
      };
    }
    if (type === 'data') pcm = buffer.subarray(data, data + bytes);
    start = data + bytes + (bytes % 2);
  }
  if (!format || format.encoding !== 1 || format.channels !== 1 ||
      format.rate < 8000 || format.rate > 192000 || format.bits !== 16 ||
      !pcm?.length || pcm.length % 2) {
    throw new Error('The narration engine must return mono 16-bit PCM audio.');
  }
  return { pcm, rate: format.rate };
}

function trimPhrase(pcm, rate, text) {
  const block = Math.round(rate / 100) * 2;
  let start = -1;
  let end = 0;
  for (let offset = 0; offset < pcm.length; offset += block) {
    const stop = Math.min(offset + block, pcm.length);
    let energy = 0;
    for (let index = offset; index < stop; index += 2) {
      const sample = pcm.readInt16LE(index);
      energy += sample * sample;
    }
    if (energy > (stop - offset) / 2 * 100 ** 2) {
      if (start < 0) start = offset;
      end = stop;
    }
  }
  if (start < 0) return pcm;
  const sentenceEnd = /[.!?…][”’"')\]]*$/u.test(text);
  const punctuationEnd = /[,;:–—][”’"')\]]*$/u.test(text);
  const pause = sentenceEnd ? 0.19 : punctuationEnd ? 0.12 : 0.07;
  return pcm.subarray(
    Math.max(0, start - Math.round(rate * 0.05) * 2),
    Math.min(pcm.length, end + Math.round(rate * pause) * 2)
  );
}

function wavHeader(dataLength, rate) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(dataLength + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataLength, 40);
  return header;
}

async function appendBuffer(file, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new Error('Could not write the narration audio.');
    offset += bytesWritten;
  }
}

async function makeTimeline(project, scenes, voiceEngine, cwd, signal, report) {
  const portrait = project.aspect === 'portrait';
  const phrases = scenes.map(scene => splitCaptionPhrases(
    String(scene.narration || ''),
    portrait ? { maxCharacters: 32, maxWords: 6 } : undefined
  ));
  const count = phrases.reduce((sum, group) => sum + group.length, 0);
  const narrated = project.narration !== false && count > 0;
  if (narrated && !voiceEngine) throw new Error('Local narration is unavailable. Check the voice model in Settings.');
  const synthesize = async text => {
    const { path: speechPath } = await voiceEngine.synthesize({ text, signal });
    abortIfNeeded(signal);
    const { pcm, rate } = wavSamples(await fs.readFile(speechPath));
    return { pcm: trimPhrase(pcm, rate, text), rate };
  };
  const firstPhrase = narrated ? await synthesize(phrases.find(group => group.length)[0]) : null;
  const sampleRate = firstPhrase?.rate || SILENT_TIMELINE_RATE;
  const out = narrated ? await fs.open(path.join(cwd, 'narration.wav'), 'w') : null;
  let writtenSamples = 0;
  let writtenFrames = 0;
  let processed = 0;
  try {
    if (out) await appendBuffer(out, wavHeader(0, sampleRate));
    for (let index = 0; index < scenes.length; index += 1) {
      const scene = scenes[index];
      scene.cues = [];
      let localSamples = phrases[index].length ? Math.round(LEAD_SECONDS * sampleRate) : 0;
      if (out) await appendBuffer(out, Buffer.alloc(localSamples * 2));
      for (const text of phrases[index]) {
        abortIfNeeded(signal);
        const start = localSamples / sampleRate;
        if (out) {
          const { pcm, rate } = processed === 0 ? firstPhrase : await synthesize(text);
          if (rate !== sampleRate) throw new Error('The narration engine changed sample rates between phrases.');
          await appendBuffer(out, pcm);
          localSamples += pcm.length / 2;
        } else {
          localSamples += Math.round(Math.max(0.8, Array.from(text).length / 14) * sampleRate);
        }
        scene.cues.push({ text, start, end: localSamples / sampleRate });
        processed += 1;
        report(3 + 32 * processed / count, out
          ? 'Synthesizing narration · ' + processed + ' of ' + count + ' phrases'
          : 'Timing the captions');
      }
      const audibleSeconds = localSamples / sampleRate;
      const minDuration = scene.cues.length ? audibleSeconds + TAIL_SECONDS : 0;
      const requestedDuration = Number.isFinite(scene.durationSeconds) ? Math.max(0, scene.durationSeconds) : 0;
      scene.frames = Math.max(1, Math.ceil((Math.max(requestedDuration, minDuration) || 3) * FPS - 1e-8));
      scene.start = writtenFrames / FPS;
      scene.duration = scene.frames / FPS;
      scene.narrationExtended = requestedDuration > 0 && minDuration > requestedDuration + 1 / FPS;
      writtenFrames += scene.frames;
      const sceneSamples = Math.round(writtenFrames * sampleRate / FPS) - writtenSamples;
      if (out) await appendBuffer(out, Buffer.alloc((sceneSamples - localSamples) * 2));
      writtenSamples += sceneSamples;
    }
    if (out) await out.write(wavHeader(writtenSamples * 2, sampleRate), 0, 44, 0);
  } finally {
    await out?.close();
  }
  return narrated;
}

function artImage(theme, portrait) {
  const [base, ...accents] = THEMES[theme];
  const width = portrait ? 360 : 640;
  const height = portrait ? 640 : 360;
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const a = x / width;
      const b = y / height;
      const glow = [
        Math.exp(-((a - 0.09) ** 2 * 7 + (b - 0.79) ** 2 * 5)),
        Math.exp(-((a - 0.83) ** 2 * 6 + (b - 0.25) ** 2 * 8)),
        Math.exp(-((a - 1.07) ** 2 * 11 + (b - 0.83) ** 2 * 9))
      ];
      const curve = 6.5 * b + 3 * Math.sin(a * 2.8 + 0.75) + 1.4 * a;
      const lines = 12 * Math.max(0, Math.sin(curve * 7)) ** 12;
      const grain = ((Math.imul(x + 29, y + 1) ^ Math.imul(y + 297, x + 7)) & 15) / 5 - 1;
      const offset = (y * width + x) * 3;
      for (let channel = 0; channel < 3; channel += 1) {
        const color = base[channel] + accents.reduce((sum, value, index) => {
          return sum + 0.66 * value[channel] * glow[index];
        }, 0) + lines + grain;
        pixels[offset + channel] = Math.min(255, Math.max(0, Math.round(color)));
      }
    }
  }
  return Buffer.concat([Buffer.from('P6\n' + width + ' ' + height + '\n255\n'), pixels]);
}

function glyphWidth(text, fontSize) {
  let size = 0;
  for (const character of text) {
    if (/\p{M}/u.test(character)) continue;
    if (/\s/.test(character)) size += 0.34;
    else if (/[ilIjt.,'!|:]/.test(character)) size += 0.34;
    else if (/[mMwW@%&]/.test(character)) size += 0.91;
    else if (/[^\u0000-\u02ff]/u.test(character)) size += 0.99;
    else if (/[A-Z]/.test(character)) size += 0.74;
    else size += 0.62;
  }
  return size * fontSize;
}

function wrapText(value, size, width, maxLines = Infinity) {
  const words = String(value ?? '').replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let line = '';
  for (const word of words) {
    if (!word) continue;
    if (line && glyphWidth(line + ' ' + word, size) <= width) {
      line += ' ' + word;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const character of word) {
      if (line && glyphWidth(line + character, size) > width) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    let last = Array.from(lines[maxLines - 1]);
    while (last.length && glyphWidth(last.join('') + '…', size) > width) last.pop();
    lines[maxLines - 1] = last.join('').trimEnd() + '…';
  }
  return lines;
}

function assText(value) {
  return value.replace(/\\/g, '\\\u2060').replace(/{/g, '\\{').replace(/}/g, '\\}')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ');
}

function fitText(value, width, maxLinesAtSize, preferred, smallest) {
  for (let size = preferred; size >= smallest; size -= 1) {
    const lines = wrapText(value, size, width);
    if (lines.length <= maxLinesAtSize(size)) return { size, lines };
  }
  return { size: smallest, lines: wrapText(value, smallest, width, maxLinesAtSize(smallest)) };
}

function assTime(seconds) {
  const centiseconds = Math.round(seconds * 100);
  const two = number => String(number).padStart(2, '0');
  const hours = Math.floor(centiseconds / 360000);
  const minutes = two(Math.floor(centiseconds / 6000) % 60);
  const sec = two(Math.floor(centiseconds / 100) % 60);
  return hours + ':' + minutes + ':' + sec + '.' + two(centiseconds % 100);
}

function smoothEdge(lower, upper, value) {
  const position = Math.max(0, Math.min(1, (value - lower) / (upper - lower)));
  return position * position * (3 - 2 * position);
}

function footageShade(portrait, split = false) {
  const [width, height] = portrait ? [192, 340] : [340, 192];
  const pixels = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const y = row / (height - 1);
    for (let column = 0; column < width; column += 1) {
      const x = column / (width - 1);
      const top = split
        ? 0.63 * (1 - smoothEdge(0.06, 0.37, y)) * (portrait ? 1 : 1 - smoothEdge(0.30, 0.73, x))
        : portrait ? 0.57 * (1 - smoothEdge(0.10, 0.59, y)) : 0.28 * (1 - smoothEdge(0.03, 0.24, y));
      const left = split ? 0 : portrait
        ? 0.23 * (1 - smoothEdge(0.05, 0.82, x)) * (1 - smoothEdge(0.25, 0.66, y))
        : 0.64 * (1 - smoothEdge(0.09, 0.72, x)) * smoothEdge(0.24, 0.60, y);
      const bottom = 0.46 * smoothEdge(split ? 0.71 : 0.60, 0.96, y);
      const alpha = 1 - (1 - top) * (1 - left) * (1 - bottom);
      pixels[(row * width + column) * 4 + 3] = Math.round(alpha * 255);
    }
  }
  const header = 'P7\nWIDTH ' + width + '\nHEIGHT ' + height + '\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n';
  return Buffer.concat([Buffer.from(header), pixels]);
}

function makeOverlay(project, scene) {
  const portrait = project.aspect === 'portrait';
  const [width, height] = portrait ? [1080, 1920] : [1920, 1080];
  const footage = Boolean(scene.asset);
  const split = Boolean(scene.secondary);
  const events = [];
  const dialogue = (layer, style, content, start = 0, end = scene.duration) => {
    events.push('Dialogue: ' + [layer, assTime(start), assTime(end), style, '', 0, 0, 0, '', content].join(','));
  };
  const rounded = (x, y, w, h, r, color, alpha, { end = scene.duration, start = 0, fade = '', layer = 0 } = {}) => {
    const drawing = 'm ' + r + ' 0 l ' + (w - r) + ' 0 b ' + w + ' 0 ' + w + ' 0 ' + w + ' ' + r +
      ' l ' + w + ' ' + (h - r) + ' b ' + w + ' ' + h + ' ' + w + ' ' + h + ' ' + (w - r) + ' ' + h +
      ' l ' + r + ' ' + h + ' b 0 ' + h + ' 0 ' + h + ' 0 ' + (h - r) +
      ' l 0 ' + r + ' b 0 0 0 0 ' + r + ' 0';
    dialogue(layer, 'Shape', '{\\an7\\pos(' + x + ',' + y + ')\\p1\\1c&H' + color + '&\\alpha&H' + alpha + '&' + fade + '}' + drawing, start, end);
  };
  const label = (style, x, y, size, lines, {
    layer = 2, start = 0, end = scene.duration, align = 7, fade = ''
  } = {}) => {
    if (!lines.length) return;
    dialogue(layer, style,
      '{\\an' + align + '\\pos(' + x + ',' + y + ')\\fs' + size + fade + '}' + lines.map(assText).join('\\N'),
      start, end);
  };
  const x = portrait ? 74 : footage ? 96 : 150;
  const textWidth = portrait ? 920 : split ? 980 : footage ? 1050 : 1490;
  const headline = scene.heading || (!footage && !scene.overlay ? project.title : '');
  const textLength = String(headline || '').length + String(scene.overlay || '').length;
  const copyEnd = footage ? Math.min(scene.duration, Math.max(3.2, textLength / 15 + 1.5)) : scene.duration;
  const copyFade = footage && copyEnd > 1 ? '\\fad(140,240)' : '';
  const intro = { end: copyEnd, fade: copyFade };
  const headingY = split ? (portrait ? 164 : 94) : portrait ? (footage ? 265 : 482) : (footage ? 435 : 308);
  const preferred = split ? 68 : portrait ? (footage ? 84 : 108) : (footage ? 86 : 117);
  const heading = fitText(headline, textWidth, () => split ? 2 : portrait || footage ? 3 : 2, preferred, split ? 47 : footage ? 51 : 56);
  const contextSize = portrait ? 26 : 27;
  if (!split && project.title && headline && headline !== project.title) {
    label('Context', x, headingY - (portrait ? 104 : 92), contextSize,
      wrapText(project.title.toUpperCase(), contextSize, textWidth * 1.06, 1), intro);
  }
  if (!split && (headline || scene.overlay)) rounded(x, headingY - 35, portrait ? 75 : 85, 6, 3, ACCENT, '00', intro);
  label('Heading', x, headingY, heading.size, heading.lines, intro);

  const detailY = headingY + (heading.lines.length ? Math.ceil(heading.size * 1.14 * heading.lines.length) + (portrait ? 25 : 19) : 0);
  const copyBottom = split ? (portrait ? 690 : 500) : portrait ? (footage ? 1110 : 1290) : (footage ? 865 : 840);
  const detail = fitText(scene.overlay, textWidth, size => Math.max(1, Math.floor((copyBottom - detailY - 39) / (size * 1.14))),
    split ? 37 : portrait ? 46 : 42, portrait ? 29 : 27);
  label('Detail', x, detailY, detail.size, detail.lines, intro);

  const sourceIds = new Set((scene.sourceIds || []).map(String));
  const sources = (project.sources || []).filter(source => sourceIds.has(String(source.id)));
  if (sources.length) {
    const sourceLine = (sources.length === 1 ? 'Source  /  ' : 'Sources  /  ') +
      sources.map(source => source.title || source.url).join('  ·  ');
    const sourceY = detailY + Math.ceil(detail.size * 1.15 * detail.lines.length) + (detail.lines.length ? 28 : 3);
    const creditSize = split ? 23 : portrait ? 29 : 25;
    label('Source', x, sourceY, creditSize, wrapText(sourceLine, creditSize, textWidth, portrait ? 2 : 1), intro);
  }
  const clipCredit = (asset, x, y, maxWidth, size, maxLines) => {
    if (!asset?.id) return;
    const line = [asset.author, asset.title, asset.license].filter(Boolean).join('  ·  ');
    label('Credit', x, y, size, wrapText(line, size, maxWidth, maxLines));
  };
  if (split) {
    const position = width * 0.60;
    clipCredit(scene.asset, portrait ? 74 : 96, portrait ? 1074 : 1001, portrait ? 930 : position - 150, 21, 2);
    if (!scene.sameSource) {
      clipCredit(scene.secondary, portrait ? 74 : position + 47, portrait ? 1662 : 1001,
        portrait ? 930 : width - position - 94, 21, 2);
    }
  } else {
    clipCredit(scene.asset, portrait ? 74 : 96, portrait ? 1641 : 1017, portrait ? 930 : 1700, portrait ? 26 : 23, portrait ? 2 : 1);
  }

  const captionStyle = project.captionStyle || 'punch';
  if (captionStyle !== 'off') {
    const punch = captionStyle !== 'classic';
    const size = punch ? portrait ? 65 : 64 : portrait ? 51 : 49;
    const captionY = portrait ? 1537 : 961;
    const maxWidth = portrait ? 880 : 1370;
    for (const cue of scene.cues) {
      const lines = wrapText(cue.text, size, maxWidth);
      const timing = { start: cue.start, end: cue.end };
      if (punch && lines.length) {
        const boxWidth = Math.round(Math.max(...lines.map(line => glyphWidth(line, size))) * 0.94) + 50;
        const boxHeight = Math.round(size * 1.06 * lines.length) + 22;
        rounded(Math.round((width - boxWidth) / 2), captionY + 12 - boxHeight, boxWidth, boxHeight,
          19, '1A1618', '1F', { ...timing, layer: 3 });
      }
      label(punch ? 'Punch' : 'Classic', width / 2, captionY, size, lines, { ...timing, layer: 4, align: 2 });
    }
  }

  const style = (name, color, bold, { outline = 0, shadow = 0, spacing = 0 } = {}) =>
    'Style: ' + [name, FONT, 36, color, color, '&H780F0D10', '&H640E0B0F', bold, 0, 0, 0,
      100, 100, spacing, 0, 1, outline, shadow, 7, 0, 0, 0, 1].join(',');
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    'PlayResX: ' + width,
    'PlayResY: ' + height,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    style('Shape', '&H00FFFFFF', 0),
    style('Context', '&H00' + ACCENT, -1, { spacing: 2, outline: footage ? 1 : 0 }),
    style('Heading', '&H00FEFBFF', -1, { outline: footage ? 1.7 : 0, shadow: footage ? 2 : 0 }),
    style('Detail', '&H00EBE7EA', 0, { outline: footage ? 1.1 : 0, shadow: footage ? 1 : 0 }),
    style('Source', '&H00' + ACCENT, -1, { outline: footage ? 1 : 0, shadow: footage ? 1 : 0 }),
    style('Credit', '&H00D9D2DA', 0, { outline: 1, shadow: 1 }),
    style('Punch', '&H00FFFFFF', -1),
    style('Classic', '&H00FFFFFF', -1, { outline: 3.4, shadow: 2 }),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    ''
  ].join('\n');
}

function clipOffset(scene, clipLength, warnings, second = false) {
  const requestedStart = second ? scene.secondaryClipStartSeconds : scene.clipStartSeconds;
  if (requestedStart != null && requestedStart !== '' && Number.isFinite(Number(requestedStart))) {
    const requested = Math.max(0, Number(requestedStart));
    const latest = clipLength > 0 ? Math.max(0, clipLength - 0.12) : requested;
    if (requested > latest) {
      warnings.push('Scene ' + (scene.index + 1) + ' starts ' + (second ? 'the second clip' : 'its footage') +
        ' near the end because the requested start is beyond the usable range.');
    }
    return Math.min(requested, latest);
  }
  if (second && scene.sameSource && clipLength > 0.24) {
    const latest = clipLength - 0.12;
    return (scene.offset + latest * 0.44) % latest;
  }
  const availableStart = Math.max(0, clipLength - Math.min(scene.duration, clipLength * 0.70));
  return availableStart * (0.10 + (hash(scene.visualSeed + (second ? ':second-start' : ':start')) % 1000) / 1000 * 0.80);
}

function footageInput(asset, offset) {
  const still = /\.(?:png|jpe?g|bmp|webp)$/i.test(asset.path);
  const motion = ['-stream_loop', '-1', ...(offset > 0 ? ['-ss', offset.toFixed(4)] : [])];
  const decodeThreads = APPLE_SILICON ? ['-threads', '2'] : [];
  return [...(still ? ['-loop', '1', '-framerate', String(FPS)] : motion), ...decodeThreads, '-i', asset.path];
}

function frameFootage(scene, width, height, second = false) {
  const alternateCrop = second && scene.sameSource;
  const fit = scene.framing === 'fit' && !alternateCrop;
  const seed = second ? scene.visualSeed + ':second' : scene.visualSeed;
  const x = alternateCrop ? '0.73' : (0.43 + (hash(seed + ':x') % 100) / 100 * 0.14).toFixed(4);
  const y = alternateCrop ? '0.31' : (0.46 + (hash(seed + ':y') % 100) / 100 * 0.10).toFixed(4);
  const scaleW = alternateCrop ? Math.ceil(width * 0.66) * 2 : width;
  const scaleH = alternateCrop ? Math.ceil(height * 0.66) * 2 : height;
  return [
    'scale=' + scaleW + ':' + scaleH + ':force_original_aspect_ratio=' + (fit ? 'decrease' : 'increase') +
      ':force_divisible_by=2:flags=bicubic:out_color_matrix=bt709:out_range=tv',
    fit ? 'pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2:color=0x14151B'
      : 'crop=' + width + ':' + height + ':(iw-ow)*' + x + ':(ih-oh)*' + y,
    'fps=' + FPS, 'setsar=1', 'setpts=PTS-STARTPTS', 'format=yuv420p'
  ].join(',');
}

function encoderOptions(encoder, preview) {
  if (encoder === 'videotoolbox') {
    return [
      '-c:v', 'h264_videotoolbox', '-allow_sw', '0', '-profile:v', 'high',
      '-b:v', preview ? '2M' : '8M', '-bf', '0', '-g', '60', '-pix_fmt', 'nv12',
    ];
  }
  return [
    '-c:v', 'libx264', '-threads', '4', '-preset', preview ? 'ultrafast' : 'veryfast',
    '-crf', preview ? '25' : '19', '-pix_fmt', 'yuv420p',
  ];
}

async function chooseEncoder(ffmpegPath, { width, height, cwd, preview, signal }) {
  if (!APPLE_SILICON) return 'libx264';
  const timeout = AbortSignal.timeout(8000);
  const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    await run(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'color=s=' + width + 'x' + height + ':r=' + FPS,
      '-frames:v', '2', ...encoderOptions('videotoolbox', preview), '-f', 'null', '-',
    ], { cwd, signal: probeSignal, message: 'VideoToolbox could not encode.' });
    return 'videotoolbox';
  } catch {
    abortIfNeeded(signal);
    return 'libx264';
  }
}

async function renderScene({ project, scene, index, width, height, cwd, ffmpegPath, preview, encoder, signal, progress }) {
  const overlayName = 'overlay-' + index + '.ass';
  await fs.writeFile(path.join(cwd, overlayName), makeOverlay(project, scene), 'utf8');
  const finish = SDR_PARAMS + ',ass=' + overlayName;
  let input;
  let filters;
  let video;
  if (scene.asset) {
    input = footageInput(scene.asset, scene.offset);
    let graph;
    if (scene.secondary) {
      const portrait = project.aspect === 'portrait';
      const seam = Math.floor((portrait ? height : width) * 0.30) * 2;
      const line = preview ? 2 : 4;
      const divider = portrait
        ? 'drawbox=x=0:y=' + (seam - line / 2) + ':w=iw:h=' + line
        : 'drawbox=x=' + (seam - line / 2) + ':y=0:w=' + line + ':h=ih';
      const primaryFilter = frameFootage(scene, portrait ? width : seam, portrait ? seam : height);
      const secondaryFilter = frameFootage(scene, portrait ? width : width - seam, portrait ? height - seam : height, true);
      input.push(...footageInput(scene.secondary, scene.secondaryOffset), '-i', 'shade-split.pam');
      graph = [
        '[0:v:0]' + primaryFilter + '[primary]',
        '[1:v:0]' + secondaryFilter + '[secondary]',
        '[primary][secondary]' + (portrait ? 'vstack' : 'hstack') +
          '=inputs=2:shortest=1,' + divider + ':color=0x16161B@0.78:t=fill[base]'
      ];
    } else {
      input.push('-i', 'shade.pam');
      graph = ['[0:v:0]' + frameFootage(scene, width, height) + '[base]'];
    }
    const shadeInput = scene.secondary ? 2 : 1;
    graph.push('[' + shadeInput + ':v]scale=' + width + ':' + height + ':flags=bilinear,format=yuva420p[shade]',
      '[base][shade]overlay=eof_action=repeat,' + finish + '[out]');
    filters = ['-filter_complex_threads', FILTER_THREADS, '-filter_complex', graph.join(';')];
    video = '[out]';
  } else {
    const artFilters = [];
    if (scene.theme) {
      input = ['-i', scene.theme + '.ppm'];
      const phase = (scene.index % 13) * 0.37;
      artFilters.push("zoompan=z='1.11+0.035*sin(on/94+" + phase + ")':" +
        "x='iw/2-iw/zoom/2+iw*0.016*cos(on/117+" + phase + ")':" +
        "y='ih/2-ih/zoom/2+ih*0.024*sin(on/108+" + phase + ")':" +
        'd=' + scene.frames + ':s=' + width + 'x' + height + ':fps=' + FPS);
    } else {
      input = ['-f', 'lavfi', '-i', 'color=c=0x14151B:s=' + width + 'x' + height + ':r=' + FPS];
    }
    filters = ['-filter_threads', FILTER_THREADS, '-vf', [...artFilters, 'setsar=1', 'format=yuv420p', finish].join(',')];
    video = '0:v:0';
  }
  const segmentName = 'scene-' + index + '.mp4';
  await run(ffmpegPath, [
    '-hide_banner', '-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1',
    '-protocol_whitelist', 'file,pipe',
    ...input,
    ...filters, '-map', video, '-an', '-sn', '-dn', '-frames:v', String(scene.frames),
    ...encoderOptions(encoder, preview), '-video_track_timescale', '30000',
    segmentName
  ], {
    cwd, signal, progress,
    message: 'Could not render scene ' + (scene.index + 1) + (scene.asset ? ' with ' + path.basename(scene.asset.path) : '') + '.'
  });
  return segmentName;
}

async function renderVideo({ project, outputPath, ffmpegPath, ffprobePath, voiceEngine, onProgress, signal, preview = false, sceneIndexOffset = 0 }) {
  if (!Array.isArray(project?.scenes) || project.scenes.length === 0) {
    throw new Error('Add at least one scene before rendering.');
  }
  abortIfNeeded(signal);
  const target = path.resolve(outputPath);
  const ffmpeg = ffmpegPath || 'ffmpeg';
  let previousPercent = -1;
  const report = (value, message) => {
    const percent = Math.max(0, Math.min(Math.floor(value), 100));
    if (percent > previousPercent) {
      previousPercent = percent;
      onProgress?.({ percent, message });
    }
  };
  report(0, 'Preparing the video');
  const temp = await fs.mkdtemp(path.join(path.dirname(target), '.commentary-'));
  try {
    const scenes = await assignFootage(project, target, sceneIndexOffset);
    const clipLengths = await confirmFootage(scenes, ffprobePath, temp, signal);
    if (scenes.some(scene => scene.asset && !scene.secondary)) {
      await fs.writeFile(path.join(temp, 'shade.pam'), footageShade(project.aspect === 'portrait'));
    }
    if (scenes.some(scene => scene.secondary)) {
      await fs.writeFile(path.join(temp, 'shade-split.pam'), footageShade(project.aspect === 'portrait', true));
    }
    for (const theme of new Set(scenes.map(scene => scene.theme).filter(Boolean))) {
      await fs.writeFile(path.join(temp, theme + '.ppm'), artImage(theme, project.aspect === 'portrait'));
    }
    abortIfNeeded(signal);
    report(2, 'Preparing narration and captions');
    const narrated = await makeTimeline(project, scenes, voiceEngine, temp, signal, report);
    const warnings = [];
    for (const scene of scenes) {
      if (scene.asset) scene.offset = clipOffset(scene, clipLengths.get(scene.asset.path), warnings);
      else if (scene.visual === 'footage') warnings.push('Scene ' + (scene.index + 1) + ' uses a title because footage is unavailable.');
      if (scene.secondary) scene.secondaryOffset = clipOffset(scene, clipLengths.get(scene.secondary.path), warnings, true);
      if (scene.narrationExtended) warnings.push('Scene ' + (scene.index + 1) + ' was extended to ' + scene.duration.toFixed(1) + ' seconds to keep the narration intact.');
    }
    const width = (project.aspect === 'portrait' ? 1080 : 1920) / (preview ? 2 : 1);
    const height = (project.aspect === 'portrait' ? 1920 : 1080) / (preview ? 2 : 1);
    const duration = scenes.reduce((seconds, scene) => seconds + scene.duration, 0);
    async function renderSegments(encoder) {
      const segments = [];
      let completed = 0;
      for (let index = 0; index < scenes.length; index += 1) {
        const scene = scenes[index];
        const message = 'Rendering scene ' + (index + 1) + ' of ' + scenes.length
          + (encoder === 'videotoolbox' ? ' with VideoToolbox' : '');
        const progress = seconds => report(36 + 60 * (completed + Math.min(seconds, scene.duration)) / duration, message);
        progress(0);
        segments.push(await renderScene({
          project, scene, index, width, height, cwd: temp, ffmpegPath: ffmpeg, preview, encoder, signal, progress
        }));
        completed += scene.duration;
      }
      return segments;
    }
    let encoder = await chooseEncoder(ffmpeg, { width, height, cwd: temp, preview, signal });
    let segments;
    try {
      segments = await renderSegments(encoder);
    } catch (error) {
      abortIfNeeded(signal);
      if (encoder !== 'videotoolbox') throw error;
      // All segments must use the same codec parameters for the final stream copy.
      // Reuse narration and timings while replacing the hardware-encoded segments.
      encoder = 'libx264';
      onProgress?.({ percent: previousPercent, message: 'Continuing with software encoding' });
      segments = await renderSegments(encoder);
    }
    report(97, 'Building the MP4');
    await fs.writeFile(path.join(temp, 'scene-list.txt'), segments.map((segment, index) =>
      "file '" + segment + "'\nduration " + scenes[index].duration.toFixed(9)
    ).join('\n') + '\n');
    await run(ffmpeg, [
      '-hide_banner', '-v', 'error', '-nostdin', '-y',
      '-f', 'concat', '-safe', '1', '-i', 'scene-list.txt',
      ...(narrated ? ['-i', 'narration.wav'] : []),
      '-map', '0:v:0',
      ...(narrated ? ['-map', '1:a:0', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100'] : ['-an']),
      '-c:v', 'copy', '-movflags', '+faststart', 'ready.mp4'
    ], { cwd: temp, signal, message: 'Could not combine the scenes into an MP4.' });
    abortIfNeeded(signal);
    try {
      await fs.rename(path.join(temp, 'ready.mp4'), target);
    } catch (error) {
      if (['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) {
        throw new Error('Could not save the MP4. Close the destination file or choose a different export location.', { cause: error });
      }
      throw error;
    }
    report(100, preview ? 'Preview ready' : 'Video exported');
    const sceneTimings = scenes.map(({ start, duration }) => ({ start, duration }));
    return { outputPath: target, duration, sceneTimings, warnings, encoder };
  } finally {
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}

module.exports = { renderVideo };
