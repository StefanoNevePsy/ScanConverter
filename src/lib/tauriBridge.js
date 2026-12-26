/*
  Ponte verso il guscio nativo (Tauri). Espone `window.scanConverterDesktop`
  con la stessa forma del preload di Electron: il resto dell'interfaccia non sa
  quale dei due lo ospita.

  Va importato per PRIMO in main.jsx: altri moduli leggono il ponte appena
  vengono caricati.
*/
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { fetch as nativeFetch } from '@tauri-apps/plugin-http';

export const inTauri = () => typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);

/** `listen` è asincrono; chi si iscrive vuole subito la funzione per smettere. */
function subscribe(name, callback) {
  const off = listen(name, (event) => callback(event.payload));
  return () => {
    off.then((stop) => stop()).catch(() => {});
  };
}

const call = (command) => (request) => invoke(command, { request: request ?? {} });

/**
 * I byte delle figure viaggiano grezzi: in JSON diventerebbero elenchi di
 * numeri, lentissimi su un libro illustrato.
 */
async function prepareTypstFigureSet(request) {
  const { figure, ...rest } = request;
  if (!figure) return invoke('typst_prepare_figures', { request: rest });
  const { bytes, ...info } = figure;
  return invoke('typst_put_figure', bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), {
    headers: { 'x-figure': encodeURIComponent(JSON.stringify({ ...rest, figure: info })) },
  });
}

/** Richieste fuori dall'app: passano da Rust, dove il blocco CORS non esiste. */
export function isRemote(input, origin = window.location.origin) {
  const url = typeof input === 'string' ? input : input?.url || String(input);
  return /^https?:\/\//i.test(url) && !url.startsWith(`${origin}/`);
}

export function createTauriBridge(env = {}) {
  return Object.freeze({
    isDesktop: true,
    shell: 'tauri',
    platform: env.platform || '',
    arch: env.arch || '',
    systemVersion: env.systemVersion || '',
    capabilities: call('capabilities'),
    localSetup: call('local_setup'),
    chooseFolder: call('choose_folder'),
    appleRespond: call('apple_respond'),
    ollamaInstall: call('ollama_install'),
    setupRun: call('setup_run'),
    onPaddleLog: (callback) => subscribe('setup-log', (line) => callback(String(line))),
    llamacppStatus: call('models_reader_status'),
    llamacppCatalogStatus: call('models_status'),
    llamacppDownload: call('models_download'),
    llamacppDelete: call('models_delete'),
    llamacppEnsure: call('models_ensure'),
    llamacppRelease: call('models_release'),
    llamacppRemove: call('models_remove_all'),
    onLlamacppProgress: (callback) => subscribe('models-progress', callback),
    neutrinoStatus: call('neutrino_status'),
    neutrinoKey: call('neutrino_key'),
    neutrinoExpose: call('neutrino_expose'),
    updateCheck: call('update_check'),
    updateInstall: call('update_install'),
    onUpdateProgress: (callback) => subscribe('update-progress', callback),
    prepareTypstFigureSet,
    compileTypst: call('typst_compile'),
    savePdf: call('pdf_save'),
    releasePdf: (id) => invoke('pdf_release', { request: { id } }),
    migrationStatus: () => invoke('migration_status'),
    migrationRead: call('migration_read'),
    migrationDone: () => invoke('migration_done'),
  });
}

if (inTauri()) {
  window.scanConverterDesktop = createTauriBridge(window.__SC_ENV__);
  const webFetch = window.fetch.bind(window);
  window.fetch = (input, init) => (isRemote(input) ? nativeFetch(input, init) : webFetch(input, init));
}
