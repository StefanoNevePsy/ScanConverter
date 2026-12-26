async function smoke(config) {
  const report = (ok, message) => window.__TAURI_INTERNALS__.invoke('smoke_report', { ok, message });
  const check = (value, message) => {
    if (!value) throw new Error(message);
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const request = (r) => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const committed = (t) => new Promise((resolve, reject) => {
    t.oncomplete = resolve;
    t.onerror = t.onabort = () => reject(t.error);
  });
  const done = [];
  const errors = [];
  window.addEventListener('error', (e) => errors.push(e.message));
  try {
    for (let i = 0; i < 200 && !window.scanConverterDesktop; i += 1) await sleep(100);
    const api = window.scanConverterDesktop;
    check(api?.isDesktop && api.shell === 'tauri', `ponte assente (${location.href}, ${document.readyState}, ${document.body?.innerHTML.slice(0, 300)}, ${errors.join(' | ')})`);

    // La migrazione finta la importa l'interfaccia vera, all'avvio.
    let status;
    for (let i = 0; i < 300; i += 1) {
      status = await api.migrationStatus();
      if (status.done) break;
      const alert = document.querySelector('[role="alert"]')?.textContent;
      check(!alert, `importazione: ${alert}`);
      await sleep(100);
    }
    check(status.available && status.done, 'importazione non completata');
    const documents = await request(indexedDB.open('scanconverter'));
    const key = config.document;
    const get = (store, id) => request(documents.transaction(store).objectStore(store).get(id));
    const figure = await get('figure', `${key}::a`);
    check(figure?.bytes instanceof Uint8Array && figure.bytes[3] === 250, 'figura non importata');
    check((await get('part', `${key}::0`))?.text === 'città', 'testo non importato');
    check((await get('session', key))?.fileName === 'prova.pdf', 'sessione non importata');
    check((await get('summary', key))?.total === 0, 'riepilogo non importato');
    check(localStorage.getItem('sc-smoke-migrazione') === 'ok', 'impostazioni non importate');
    for (const [store, id] of [['figure', `${key}::a`], ['part', `${key}::0`], ['session', key], ['summary', key]]) {
      const t = documents.transaction(store, 'readwrite');
      t.objectStore(store).delete(id);
      await committed(t);
    }
    documents.close();
    localStorage.removeItem('sc-smoke-migrazione');
    done.push('migrazione importata in IndexedDB');

    for (let i = 0; i < 100 && !document.getElementById('root')?.childElementCount; i += 1) await sleep(100);
    check(document.getElementById('root')?.childElementCount, 'interfaccia non montata');
    const capabilities = await api.capabilities();
    check(capabilities.nativeTypst, 'Typst nativo non rilevato');
    check(typeof (await api.localSetup()).found === 'boolean', 'local_setup');
    done.push('capacità');

    const set = { figureSetId: 'desktop-smoke' };
    let result = await api.prepareTypstFigureSet({ ...set, reset: true });
    check(result.ok, result.error);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    result = await api.prepareTypstFigureSet({
      ...set,
      figure: { path: '/figures/smoke.png', bytes: Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) },
    });
    check(result.ok, result.error);
    result = await api.prepareTypstFigureSet({ ...set, finalize: true });
    check(result.figureSetReady, 'figure non pronte');
    done.push('figure');

    const diagnosed = await api.compileTypst({ ...set, source: 'Test #variabile-inesistente()', diagnoseOnly: true });
    check(!diagnosed.ok && diagnosed.diagnostics?.some((line) => /:1:6:/.test(line)), 'diagnostica senza riga/colonna');
    done.push('diagnosi');

    const compiled = await api.compileTypst({
      ...set,
      source: '= Prova desktop\n\nBridge nativo attivo. #image("/figures/smoke.png", width: 8pt)',
    });
    check(compiled.ok && compiled.artifact?.url, compiled.error || 'compilazione fallita');
    const { url, size, id } = compiled.artifact;
    const response = await fetch(url, { headers: { Range: 'bytes=0-7' } });
    const magic = new TextDecoder().decode(await response.arrayBuffer());
    check(response.status === 206 && magic.startsWith('%PDF-'), `lettura Range: ${response.status}`);
    check(response.headers.get('content-range')?.startsWith('bytes 0-7/'), 'Content-Range non esposto');
    const whole = await fetch(url);
    check(whole.status === 200 && whole.headers.get('accept-ranges') === 'bytes', `lettura intera: ${whole.status}`);
    check((await whole.arrayBuffer()).byteLength === size, 'dimensione del PDF');
    const beyond = await fetch(url, { headers: { Range: `bytes=${size}-` } });
    check(beyond.status === 416, `intervallo oltre la fine: ${beyond.status}`);
    check((await api.releasePdf(id)).released, 'rilascio');
    done.push(`compilazione (${size} byte), Range, rilascio`);

    const stamp = String(Date.now());
    localStorage.setItem('sc-smoke', stamp);
    check(localStorage.getItem('sc-smoke') === stamp, 'localStorage');
    localStorage.removeItem('sc-smoke');
    const open = indexedDB.open('sc-smoke', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('s');
    const db = await request(open);
    const write = db.transaction('s', 'readwrite');
    write.objectStore('s').put(new Uint8Array([1, 2, 3]), stamp);
    await committed(write);
    check((await request(db.transaction('s').objectStore('s').get(stamp)))?.length === 3, 'IndexedDB');
    db.close();
    indexedDB.deleteDatabase('sc-smoke');
    done.push('localStorage, IndexedDB');

    // I due moduli che l'app usa davvero; openjpeg usa «relaxed SIMD», che non
    // tutte le WebKit hanno (pdf.js in quel caso ripiega in JavaScript): si annota.
    for (const module of ['/pdfjs/jbig2.wasm', '/ort/ort-wasm-simd-threaded.jsep.wasm']) {
      const wasm = await WebAssembly.compileStreaming(fetch(module));
      check(wasm instanceof WebAssembly.Module, `WebAssembly ${module}`);
    }
    done.push('WebAssembly (jbig2, onnxruntime)');
    const openjpeg = await WebAssembly.compileStreaming(fetch('/pdfjs/openjpeg.wasm')).then(() => 'sì', () => 'no');
    done.push(`openjpeg.wasm: ${openjpeg}`);

    const http = await fetch(config.url);
    check(http.ok && (await http.text()) === config.body, 'http locale');
    done.push('http locale via Rust');

    check(typeof (await api.llamacppCatalogStatus()) === 'object', 'modelli');
    done.push('stato dei modelli');

    await report(true, done.join('; '));
  } catch (error) {
    await report(false, `${error?.message || error} (dopo: ${done.join('; ') || 'niente'})`);
  }
}
