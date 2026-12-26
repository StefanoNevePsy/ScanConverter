const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('scanConverterDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  arch: process.arch,
  systemVersion: process.getSystemVersion?.() || '',
  capabilities: () => ipcRenderer.invoke('desktop:capabilities'),
  localSetup: () => ipcRenderer.invoke('desktop:local-setup'),
  chooseFolder: () => ipcRenderer.invoke('desktop:choose-folder'),
  paddleInstall: (request) => ipcRenderer.invoke('desktop:paddle:install', request),
  paddleStart: (request) => ipcRenderer.invoke('desktop:paddle:start', request),
  paddleEnsure: () => ipcRenderer.invoke('desktop:paddle:ensure'),
  appleRespond: (request) => ipcRenderer.invoke('desktop:apple:respond', request),
  ollamaInstall: (request) => ipcRenderer.invoke('desktop:ollama:install', request),
  setupRun: (request) => ipcRenderer.invoke('desktop:setup:run', request),
  onPaddleLog: (callback) => {
    const listener = (_event, line) => callback(String(line));
    ipcRenderer.on('desktop:paddle:log', listener);
    return () => ipcRenderer.removeListener('desktop:paddle:log', listener);
  },
  llamacppStatus: () => ipcRenderer.invoke('desktop:llamacpp:status'),
  llamacppCatalogStatus: () => ipcRenderer.invoke('desktop:llamacpp:catalog-status'),
  llamacppDownload: (request) => ipcRenderer.invoke('desktop:llamacpp:download', request),
  llamacppDelete: (request) => ipcRenderer.invoke('desktop:llamacpp:delete', request),
  llamacppEnsure: (request) => ipcRenderer.invoke('desktop:llamacpp:ensure', request),
  llamacppRelease: (request) => ipcRenderer.invoke('desktop:llamacpp:release', request),
  neutrinoStatus: () => ipcRenderer.invoke('desktop:neutrino:status'),
  neutrinoKey: () => ipcRenderer.invoke('desktop:neutrino:key'),
  neutrinoExpose: (request) => ipcRenderer.invoke('desktop:neutrino:expose', request),
  llamacppRemove: () => ipcRenderer.invoke('desktop:llamacpp:remove'),
  onLlamacppProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desktop:llamacpp:progress', listener);
    return () => ipcRenderer.removeListener('desktop:llamacpp:progress', listener);
  },
  migrationBegin: (request) => ipcRenderer.invoke('desktop:migration:begin', request),
  migrationWrite: (request) => ipcRenderer.invoke('desktop:migration:write', request),
  migrationFinish: (request) => ipcRenderer.invoke('desktop:migration:finish', request),
  migrationAbort: () => ipcRenderer.invoke('desktop:migration:abort'),
  updateCheck: () => ipcRenderer.invoke('desktop:update:check'),
  updateInstall: (request) => ipcRenderer.invoke('desktop:update:install', request),
  onUpdateProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desktop:update:progress', listener);
    return () => ipcRenderer.removeListener('desktop:update:progress', listener);
  },
  prepareTypstFigureSet: (request) => ipcRenderer.invoke('desktop:typst:prepare-figures', request),
  compileTypst: (request) => ipcRenderer.invoke('desktop:typst:compile', request),
  savePdf: (request) => ipcRenderer.invoke('desktop:pdf:save', request),
  releasePdf: (id) => ipcRenderer.invoke('desktop:pdf:release', { id }),
}));
