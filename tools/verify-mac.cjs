'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);

async function verify(appPath) {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');
  const resources = path.join(appPath, 'Contents', 'Resources');
  const appCode = path.join(resources, 'app.asar');
  const ffmpeg = path.join(resources, 'ffmpeg', 'ffmpeg');
  const ffprobe = path.join(resources, 'ffmpeg', 'ffprobe');
  const shots = path.join(resources, 'app.asar.unpacked', 'assets', 'demo-footage');
  const { createVoiceEngine } = require(path.join(appCode, 'voice.cjs'));
  const { renderVideo } = require(path.join(appCode, 'render.cjs'));

  const { stdout: encoders } = await run(ffmpeg, ['-hide_banner', '-encoders']);
  assert.match(encoders, /\bh264_videotoolbox\b/u);
  assert.match(encoders, /\blibx264\b/u);

  const temporary = await fs.mkdtemp(path.join(tmpdir(), 'splice-desk-mac-'));
  try {
    const voiceEngine = createVoiceEngine({ resourcesPath: resources, cachePath: path.join(temporary, 'voice') });
    assert.equal(voiceEngine.status().available, true, 'The native voice runtime or model is missing.');
    assert.equal(voiceEngine.status().wordTimingAvailable, true, 'The caption timing model is missing.');
    const outputPath = path.join(temporary, 'verification.mp4');
    const result = await renderVideo({
      project: {
        title: 'Mac export check',
        aspect: 'portrait',
        visualLayout: 'topic',
        captionStyle: 'word',
        scenes: [
          {
            clipPath: path.join(shots, 'daylight.jpg'),
            secondaryClipPath: path.join(shots, 'minecraft-parkour-01.mp4'),
            heading: 'Earth from above',
            narration: 'From orbit, Earth glows beneath a thin blue atmosphere.',
          },
          { heading: 'Readable captions and titles', visual: 'title', durationSeconds: 1,
            secondaryClipPath: path.join(shots, 'minecraft-parkour-01.mp4') },
        ],
      },
      outputPath,
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      voiceEngine,
      signal: AbortSignal.timeout(120_000),
    });
    assert.equal(result.sceneTimings.length, 2);
    assert.deepEqual(result.warnings, [], 'The export could not align the captions.');
    assert.ok(['videotoolbox', 'libx264'].includes(result.encoder));

    const { stdout: probe } = await run(ffprobe, [
      '-v', 'error', '-show_streams', '-show_format', '-of', 'json', outputPath,
    ]);
    const metadata = JSON.parse(probe);
    const video = metadata.streams.find(stream => stream.codec_type === 'video');
    const audio = metadata.streams.find(stream => stream.codec_type === 'audio');
    assert.equal(video.codec_name, 'h264');
    assert.equal(video.width, 1080);
    assert.equal(video.height, 1920);
    assert.equal(video.r_frame_rate, '30/1');
    assert.equal(audio.codec_name, 'aac');
    assert.ok(Math.abs(Number(audio.duration) - result.duration) < 0.1);
    await run(ffmpeg, ['-v', 'error', '-xerror', '-i', outputPath, '-f', 'null', '-']);

    const titleTime = String(result.sceneTimings[1].start + 0.3);
    const { stdout: titlePixels } = await run(ffmpeg, [
      '-v', 'error', '-ss', titleTime, '-i', outputPath, '-frames:v', '1',
      '-vf', 'crop=740:230:170:320,format=gray', '-f', 'rawvideo', 'pipe:1',
    ], { encoding: 'buffer' });
    assert.ok(titlePixels.filter(pixel => pixel > 190).length > 300, 'The title font did not render.');

    console.log(`Native arm64 narration, word captions, and commentary export passed using ${result.encoder}.`);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

verify(path.resolve(process.argv[2])).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
