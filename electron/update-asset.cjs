/* Scelta del file da scaricare fra quelli di una release. */

/** Il pacchetto della nuova app (Tauri): installarlo richiede la copia dei documenti. */
function isTauriAsset(name) {
  return /^ScanConverter-.+-app\.tar\.gz$/i.test(String(name || ''));
}

function pickUpdateAsset(assets, platform = process.platform, arch = process.arch) {
  const list = Array.isArray(assets) ? assets : [];
  let found = null;
  if (platform === 'win32') {
    found = list.find((a) => /^ScanConverter-Setup-.*\.exe$/i.test(a.name))
      || list.find((a) => /setup.*\.exe$/i.test(a.name));
  } else if (platform === 'darwin') {
    const arches = arch === 'arm64' ? ['arm64', 'aarch64'] : [arch];
    const tauri = list.find((a) => isTauriAsset(a.name)
      && arches.some((x) => a.name.toLowerCase().endsWith(`-${x}-app.tar.gz`)));
    const zips = list.filter((a) => /\.zip$/i.test(a.name) && /mac/i.test(a.name));
    found = tauri
      || zips.find((a) => a.name.includes(`-${arch}-`))
      || zips[0]
      || list.find((a) => /\.zip$/i.test(a.name));
  }
  return found
    ? { name: found.name, url: found.browser_download_url, size: Number(found.size) || 0 }
    : null;
}

module.exports = { pickUpdateAsset, isTauriAsset };
