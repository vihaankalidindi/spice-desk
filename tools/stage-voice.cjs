const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream, promises: fs } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const extractZip = require('extract-zip');

const exec = promisify(execFile);
const stage = path.resolve(__dirname, '..', 'stage');
const downloads = path.join(stage, 'voice-downloads');
const version = '2.0.2';
const modelArchive = 'sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2';
const alignmentModel = 'english-mfa-v3.1.0';
const alignmentArchive = alignmentModel + '.tar.bz2';
const ortVersion = '1.28.2';
const windowsOrt = {
  directory: 'onnxruntime-win-x64-MT-Release-1.28.2',
  extension: '.tar.bz2',
  hash: 'cd7f757f7a38ce14238bc9198bee197a9430b42ec3ecadea3408dd2e832eb02e',
};
const macOrt = {
  directory: 'onnxruntime-osx-arm64-1.28.2',
  extension: '.zip',
  hash: 'd9e5c0c79929e201f5b8eb095e6809a91ce78be9866a1bca0dfab7e20b40ae40',
};
const nativeTargets = {
  win: { arch: 'x64', hash: 'b49c291b694277955b5a6a06dd6b0f7f328a437e0a345befd0f7454450738079', ort: windowsOrt },
  linux: { arch: 'x64', hash: '09c70eb7f9d5abee48ca135dc5ed1ab33f4df765dc38d8acf9e4969365b2eea4', ort: windowsOrt },
  darwin: { arch: 'arm64', hash: 'c8fcd883832b34f15750724df45ac209d21641cfeb0eabf3de28cd02c067106d', ort: macOrt },
};

async function sha256(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function obtain(name, url, hash) {
  const file = path.join(downloads, name);
  try {
    if (await sha256(file) === hash) return file;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await exec('curl', ['-fLsS', '--connect-timeout', '15', '--max-time', '240', '--retry', '2', '-o', temporary, url]);
    if (await sha256(temporary) !== hash) throw new Error(`Integrity check failed for ${name}`);
    await fs.rename(temporary, file);
    return file;
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function npmPackage(name, hash) {
  const filename = `${name}-${version}.tgz`;
  return obtain(filename, `https://registry.npmjs.org/${name}/-/${filename}`, hash);
}

async function extract(file, target, ...members) {
  await fs.mkdir(target, { recursive: true });
  await exec('tar', ['-xf', file, '-C', target, '--strip-components=1', ...members]);
}

async function extractOrtNotices(archive, directory, destination) {
  const notices = ['LICENSE', 'ThirdPartyNotices.txt'];
  if (!archive.endsWith('.zip')) {
    return extract(archive, destination, ...notices.map(name => `${directory}/${name}`));
  }
  const unpacked = await fs.mkdtemp(path.join(downloads, 'ort-notices-'));
  try {
    await extractZip(archive, { dir: unpacked });
    await fs.mkdir(destination, { recursive: true });
    await Promise.all(notices.map(name =>
      fs.copyFile(path.join(unpacked, directory, name), path.join(destination, name))
    ));
  } finally {
    await fs.rm(unpacked, { recursive: true, force: true });
  }
}

async function main() {
  const platform = process.argv[2] || (process.platform === 'win32' ? 'win' : process.platform);
  if (!Object.hasOwn(nativeTargets, platform)) throw new Error('Choose win, linux, or darwin for voice staging.');
  const configuration = nativeTargets[platform];
  const target = path.join(stage, platform, 'voice');
  const marker = path.join(target, 'STAGED.txt');
  const stamp = `${version} ${modelArchive} ${alignmentArchive} with model licenses\n`;
  if (await fs.readFile(marker, 'utf8').catch(() => '') === stamp) {
    console.log(`Local AI voice already staged for ${platform}.`);
    return;
  }

  await fs.mkdir(downloads, { recursive: true });
  const nativeName = `sherpa-onnx-${platform}-${configuration.arch}`;
  const ortName = configuration.ort.directory + configuration.ort.extension;
  const [javascript, native, model, alignment, sherpaLicense, ort, modelLicense] = await Promise.all([
    npmPackage('sherpa-onnx-node', 'dcebf1db8650a52987342accb2b9a0faba91f079ee970f90aae047202db3af57'),
    npmPackage(nativeName, configuration.hash),
    obtain(modelArchive, `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${modelArchive}`,
      '82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427'),
    obtain(alignmentArchive, 'https://github.com/k2-fsa/sherpa-onnx/releases/download/fa-models/' + alignmentArchive,
      '86235e50fc9a8d9351c5622756c2cacd5164e3211fcbdf84bedbd00c98e916da'),
    obtain('sherpa-license.txt', `https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v${version}/LICENSE`,
      'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'),
    obtain(ortName, `https://github.com/csukuangfj/onnxruntime-libs/releases/download/v${ortVersion}/${ortName}`,
      configuration.ort.hash),
    obtain('supertonic-3-openrail-m.txt', 'https://huggingface.co/Supertone/supertonic-3/raw/3cadd1ee6394adea1bd021217a0e650ede09a323/LICENSE',
      '0d944a9110fed9a9602d60e0423a272903e7bd21ab060490774efc77c2275e9f'),
  ]);

  await fs.mkdir(path.dirname(target), { recursive: true });
  const pending = await fs.mkdtemp(path.join(path.dirname(target), 'voice-pending-'));
  try {
    const licenses = path.join(pending, 'licenses');
    await Promise.all([
      extract(javascript, path.join(pending, 'node_modules', 'sherpa-onnx-node')),
      extract(native, path.join(pending, 'node_modules', nativeName)),
      extract(model, path.join(pending, 'model')),
      extract(alignment, path.join(pending, 'alignment'), ...['README.md', 'meta.json', 'final.alimdl', 'tree', 'lexicon.txt', 'lda.mat', 'phones.txt']
        .map(name => alignmentModel + '/' + name)),
      extractOrtNotices(ort, configuration.ort.directory, path.join(licenses, 'onnxruntime')),
    ]);
    await fs.copyFile(sherpaLicense, path.join(licenses, 'sherpa-onnx-LICENSE.txt'));
    await fs.copyFile(modelLicense, path.join(licenses, 'Supertonic-3-OpenRAIL-M.txt'));
    await fs.writeFile(path.join(pending, 'MODEL-NOTICE.txt'),
      'Supertonic 3 by Supertone Inc. Local ONNX int8 conversion by the sherpa-onnx project.\n'
      + 'Model source: https://huggingface.co/Supertone/supertonic-3\n'
      + 'The model is distributed under the OpenRAIL-M license. See licenses/Supertonic-3-OpenRAIL-M.txt for its use restrictions.\n'
      + 'English MFA acoustic model v3.1.0 by Montreal Corpus Tools, repackaged by sherpa-onnx for local caption timing.\n'
      + 'Model card at https://mfa-models.readthedocs.io/en/latest/acoustic/English/English%20MFA%20acoustic%20model%20v3_1_0.html\n'
      + 'Distributed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). See alignment/README.md.\n'
      + `Inference runtime: sherpa-onnx ${version} (Apache 2.0) and ONNX Runtime (MIT).\n`);
    await fs.writeFile(path.join(pending, 'STAGED.txt'), stamp);
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(pending, target);
    console.log(`Local AI voice staged for ${platform}.`);
  } finally {
    await fs.rm(pending, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
