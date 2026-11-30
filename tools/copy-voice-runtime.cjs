const fs = require('node:fs/promises');
const path = require('node:path');

module.exports = async function copyVoiceRuntime({ electronPlatformName, appOutDir, packager }) {
  if (!['win32', 'darwin'].includes(electronPlatformName)) return;

  // Electron Builder filters node_modules from the resources tree. The voice engine loads
  // these native modules from disk beside its model.
  const mac = electronPlatformName === 'darwin';
  const resources = mac
    ? path.join(appOutDir, packager.appInfo.productFilename + '.app', 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');
  const source = path.join(packager.projectDir, 'stage', mac ? 'darwin' : 'win', 'voice', 'node_modules');
  const target = path.join(resources, 'voice', 'node_modules');
  await fs.cp(source, target, { recursive: true });
};
