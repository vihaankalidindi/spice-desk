const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const extractZip = require('extract-zip');

const run = promisify(execFile);
const version = '8.1.2';
const expectedHash = 'db580001caa24ac104c8cb856cd113a87b0a443f7bdf47d8c12b1d740584a2ec';
const archiveRoot = `ffmpeg-${version}-essentials_build`;
const archiveUrl = `https://github.com/GyanD/codexffmpeg/releases/download/${version}/${archiveRoot}.zip`;
const projectRoot = path.resolve(__dirname, '..');
const cache = path.resolve(process.env.SPLICE_BUILD_CACHE || path.join(projectRoot, '.cache'));
const macRelease = 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1';
const macTools = [
  ['ffmpeg', '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1'],
  ['ffprobe', '6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd'],
];

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const buffer of createReadStream(file)) hash.update(buffer);
  return hash.digest('hex');
}

async function cachedDownload(filename, url, checksum) {
  const archive = path.join(cache, filename);
  let actualHash;
  try {
    actualHash = await sha256(archive);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (actualHash === checksum) return archive;

  const downloadDir = await fs.mkdtemp(path.join(cache, 'ffmpeg-download-'));
  const download = path.join(downloadDir, filename);
  try {
    console.log(`Downloading ${filename}`);
    await run(process.platform === 'win32' ? 'curl.exe' : 'curl', [
      '--fail', '--location', '--silent', '--show-error', '--retry', '3',
      '--connect-timeout', '20', '--max-time', '300', '--output', download, url
    ]);
    if (await sha256(download) !== checksum) {
      throw new Error(`The checksum for ${filename} does not match the pinned release.`);
    }
    await fs.rename(download, archive);
  } finally {
    await fs.rm(downloadDir, { recursive: true, force: true });
  }
  return archive;
}

async function stageWindows() {
  const destination = path.join(projectRoot, 'stage', 'win', 'ffmpeg');
  const archive = await cachedDownload(`ffmpeg-${version}.zip`, archiveUrl, expectedHash);
  const extracted = await fs.mkdtemp(path.join(cache, 'ffmpeg-extract-'));
  try {
    await extractZip(archive, { dir: extracted });
    const directory = path.join(extracted, archiveRoot);
    await fs.mkdir(destination, { recursive: true });
    await Promise.all([
      fs.copyFile(path.join(directory, 'bin', 'ffmpeg.exe'), path.join(destination, 'ffmpeg.exe')),
      fs.copyFile(path.join(directory, 'bin', 'ffprobe.exe'), path.join(destination, 'ffprobe.exe')),
      fs.copyFile(path.join(directory, 'LICENSE'), path.join(destination, 'LICENSE')),
      fs.copyFile(path.join(directory, 'README.txt'), path.join(destination, 'BUILD-README.txt')),
      fs.writeFile(path.join(destination, 'SOURCE.txt'), [
        `FFmpeg ${version} Windows x64 essentials binaries from Gyan Doshi`,
        `Binary archive: ${archiveUrl}`,
        `Binary archive SHA-256: ${expectedHash}`,
        'FFmpeg source code: https://github.com/FFmpeg/FFmpeg/commit/38b88335f9',
        'FFmpeg source archive: https://github.com/FFmpeg/FFmpeg/archive/38b88335f9.tar.gz',
        'Upstream build information and library list: https://www.gyan.dev/ffmpeg/builds/',
        'Upstream binary release and build repository: https://github.com/GyanD/codexffmpeg',
        'See LICENSE and BUILD-README.txt for the binaries’ license and build details.',
        ''
      ].join('\n'), 'utf8')
    ]);
    console.log(`FFmpeg and FFprobe are staged in ${destination}`);
  } finally {
    await fs.rm(extracted, { recursive: true, force: true });
  }
}

async function stageMac() {
  const destination = path.join(projectRoot, 'stage', 'darwin', 'ffmpeg');
  const extracted = await fs.mkdtemp(path.join(cache, 'ffmpeg-mac-extract-'));
  try {
    for (const [name, checksum] of macTools) {
      const archive = await cachedDownload(`${name}-9.1-darwin-arm64.zip`, `${macRelease}/${name}.zip`, checksum);
      await extractZip(archive, { dir: extracted });
      await fs.chmod(path.join(extracted, name), 0o755);
    }
    const [license, versions] = await Promise.all([
      cachedDownload('ffmpeg-9.1-GPLv3.txt', 'https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.1/COPYING.GPLv3',
        '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903'),
      cachedDownload('ffmpeg-9.1-darwin-arm64-versions.txt', `${macRelease}/versions.txt`,
        '664350204259c7df6a832d64aa731afd58da527f3d7f985c9678509e756e940b'),
    ]);
    await fs.mkdir(destination, { recursive: true });
    await Promise.all([
      ...macTools.map(([name]) => fs.copyFile(path.join(extracted, name), path.join(destination, name))),
      fs.copyFile(license, path.join(destination, 'LICENSE')),
      fs.copyFile(versions, path.join(destination, 'BUILD-VERSIONS.txt')),
      fs.writeFile(path.join(destination, 'SOURCE.txt'), [
        'FFmpeg and FFprobe 9.1 for Apple Silicon, built by Martin Riedl.',
        ...macTools.map(([name, checksum]) => `${name} binary archive: ${macRelease}/${name}.zip (SHA-256 ${checksum})`),
        'FFmpeg source: https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz',
        'Build scripts and dependency sources: https://git.martin-riedl.de/ffmpeg/build-script',
        `Build configuration and dependency versions: ${macRelease}/versions.txt`,
        'The bundled tools are covered by GPL version 3 or later. See LICENSE.',
        '',
      ].join('\n'), 'utf8'),
    ]);
    console.log(`Apple Silicon FFmpeg and FFprobe are staged in ${destination}`);
  } finally {
    await fs.rm(extracted, { recursive: true, force: true });
  }
}

async function stage() {
  const target = process.argv[2] || (process.platform === 'darwin' ? 'darwin' : 'win');
  await fs.mkdir(cache, { recursive: true });
  if (target === 'win') return stageWindows();
  if (target === 'darwin') return stageMac();
  throw new Error('Choose win or darwin for FFmpeg staging.');
}

stage().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
