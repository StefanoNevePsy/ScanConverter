import { useCallback, useEffect, useRef, useState } from 'react';
import { buildCommand, chooseFolder, detectPlatform, probe, readLocalSetup, suggestedRoot } from '../lib/localSetup.js';
import { paddleHealthUrl } from '../lib/paddle.js';
import { LLAMACPP_OCR_DEFAULT, llamacppBridge, llamacppByRole, llamacppEntry, llamacppIdFor } from '../lib/llamacpp.js';
import { pullOllamaModel, removeSupersededModels, describeRemoved } from '../lib/ollamaModels.js';

/*
  PaddleOCR-VL: scelta fra servizio online gratuito e installazione locale.

  Sul desktop il pulsante «Scarica e installa» fa tutto da sé (lo script di
  setup gira in background e il suo registro scorre qui sotto), e «Avvia»
  accende il server. Nel browser l'app non può installare programmi: mostra
  il comando esatto da incollare, come per gli altri accessori locali.
*/

const READER_MODELS = [
  {
    id: 'hf.co/PaddlePaddle/PaddleOCR-VL-1.8-GGUF',
    title: 'PaddleOCR-VL 1.8',
    sub: 'Il più preciso, 0,9B · ~1,8 GB',
    short: 'PaddleOCR-VL',
  },
  {
    id: 'richardyoung/lightonocr-3-1b',
    title: 'LightOnOCR-3 1B · veloce',
    sub: 'Piccolo e rapido, ~1,5 GB',
    short: 'LightOnOCR-3 1B',
  },
  {
    id: 'richardyoung/lightonocr-3-4b:Q6_K',
    title: 'LightOnOCR-3 4B · più preciso',
    sub: 'Più accurato, ~3,8 GB (Mac 16 GB / GPU 10 GB)',
    short: 'LightOnOCR-3 4B',
  },
];

const inputClass =
  'w-full rounded-lg border border-border bg-surface-2 px-3.5 py-2.5 font-mono text-[13px] text-ink placeholder:text-faint transition-colors focus:border-primary focus:outline-none';

export default function PaddleSetupPanel({ form, setForm, defaults }) {
  const llama = llamacppBridge();
  // Il vecchio server Python non c'è nell'app Tauri per Mac: lo sostituisce llama.cpp.
  const hasPythonServer = globalThis.window?.scanConverterDesktop?.shell !== 'tauri';
  const mode = ['local', 'ollama', 'llamacpp'].includes(form.paddleMode) ? form.paddleMode : 'online';
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <div className="flex flex-col gap-4">
      <div className={`grid gap-2 ${llama ? 'sm:grid-cols-2' : 'sm:grid-cols-3'}`}>
        {llama ? (
          <ModeButton
            active={mode === 'llamacpp'}
            onClick={() => setForm((f) => ({ ...f, paddleMode: 'llamacpp' }))}
            title="Sul Mac (llama.cpp)"
            sub="Mac con chip Apple · nessun programma extra"
          />
        ) : null}
        <ModeButton
          active={mode === 'ollama'}
          onClick={() => setForm((f) => ({ ...f, paddleMode: 'ollama' }))}
          title="Con Ollama"
          sub="sul tuo computer, Windows e Mac"
        />
        <ModeButton
          active={mode === 'online'}
          onClick={() => setForm((f) => ({ ...f, paddleMode: 'online' }))}
          title="Online (gratuito)"
          sub="Baidu AI Studio · serve un token"
        />
        {hasPythonServer && (
          <ModeButton
            active={mode === 'local'}
            onClick={() => setForm((f) => ({ ...f, paddleMode: 'local' }))}
            title="Server Paddle"
            sub="solo Windows/Linux con GPU NVIDIA"
          />
        )}
      </div>

      {mode === 'llamacpp' ? (
        <LlamacppFields form={form} set={set} bridge={llama} />
      ) : mode === 'ollama' ? (
        <OllamaFields form={form} set={set} defaults={defaults} />
      ) : mode === 'online' ? (
        <OnlineFields form={form} set={set} />
      ) : (
        <LocalInstall form={form} set={set} setForm={setForm} defaults={defaults} />
      )}
    </div>
  );
}

const fmtSize = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

function LlamacppFields({ form, set, bridge }) {
  const [status, setStatus] = useState(null);
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const chosen = llamacppEntry(llamacppIdFor(form.paddleLlamaModel) || LLAMACPP_OCR_DEFAULT);
  const refresh = useCallback(async () => {
    try {
      setStatus(await bridge.llamacppCatalogStatus());
    } catch {
      setStatus(null);
    }
  }, [bridge]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  useEffect(() => {
    const off = bridge.onLlamacppProgress?.((p) => setState({ text: p.text, pct: p.pct }));
    return () => off?.();
  }, [bridge]);
  const prepare = async () => {
    setBusy(true);
    setState({ text: 'Avvio…', pct: 0 });
    try {
      const r = await bridge.llamacppEnsure({ id: chosen.id });
      setState(r?.ok ? { text: 'Pronto: puoi leggere i libri.', pct: 100 } : { text: r?.error || 'Non è partito.', error: true });
    } catch (e) {
      setState({ text: e.message, error: true });
    }
    setBusy(false);
    refresh();
  };
  const remove = async () => {
    setBusy(true);
    const r = await bridge.llamacppDelete({ id: chosen.id }).catch((e) => ({ ok: false, error: e.message }));
    setState(r?.ok ? { text: 'Rimosso: spazio liberato.' } : { text: r?.error || 'Rimozione non riuscita.', error: true });
    setBusy(false);
    refresh();
  };
  const info = status?.models?.[chosen.id];
  const ready = Boolean(info?.installed && status?.serverInstalled);
  const supported = status?.supported !== false;
  return (
    <>
      <p className="text-xs leading-relaxed text-faint">
        Il lettore gira dentro l’app tramite llama.cpp: niente Python e niente Ollama. La parte
        visiva del modello viene caricata esplicitamente, così le immagini arrivano sempre al
        modello. Al primo uso si scaricano il motore e il modello, una volta sola. Sul MacBook
        Air un solo modello alla volta: l’app li alterna da sola.
      </p>
      <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Modello di lettura">
        {llamacppByRole('ocr').map((m) => (
          <ModeButton
            key={m.id}
            active={chosen.id === m.id}
            onClick={() => set('paddleLlamaModel')({ target: { value: m.id } })}
            title={m.label}
            sub={`${m.note} · ~${fmtSize(m.size)}${status?.models?.[m.id]?.installed ? ' · installato' : ''}`}
          />
        ))}
      </div>
      {!supported ? (
        <p className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs text-muted">
          Presto disponibile su questo sistema: per ora funziona sul Mac con chip Apple.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted">
            {status
              ? ready
                ? `${chosen.label}: installato (${fmtSize(info.size)} su disco)${status.running?.id === chosen.id ? ' · in esecuzione' : ''}.`
                : `${chosen.label}: non ancora installato.`
              : 'Controllo lo stato…'}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={prepare} className="rounded-lg border border-primary bg-primary-soft px-3 py-2 text-sm font-semibold text-ink disabled:opacity-50">
              {ready ? 'Avvia ora' : 'Prepara adesso'}
            </button>
            <button type="button" disabled={busy || !info?.installed} onClick={remove} className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm text-muted hover:text-ink disabled:opacity-50">
              Rimuovi (libera spazio)
            </button>
          </div>
          {state ? (
            <div role="status" className={`text-xs ${state.error ? 'text-danger' : 'text-muted'}`}>
              {state.pct != null && !state.error ? (
                <progress className="mb-1 block h-1.5 w-full" max={100} value={state.pct} />
              ) : null}
              {state.text}
            </div>
          ) : null}
        </div>
      )}
      <label className="flex cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          checked={form.paddleLayout !== false}
          onChange={(e) => set('paddleLayout')({ target: { value: e.target.checked } })}
          className="mt-0.5 size-4 accent-primary"
        />
        <span>
          <span className="block text-sm font-medium text-ink">Riconosci prima l’impaginazione</span>
          <span className="block text-xs leading-relaxed text-faint">
            Un piccolo modello (137 MB, scaricato una volta) trova titoli, paragrafi, note e figure;
            poi ogni zona viene letta da sola. Consigliato.
          </span>
        </span>
      </label>
      <FastReading form={form} set={set} />
    </>
  );
}

/** Vale solo quando le zone si leggono una per una: i ritagli si rimpiccioliscono lì. */
function FastReading({ form, set }) {
  if (form.paddleLayout === false) return null;
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <input
        type="checkbox"
        checked={form.fastReading === true}
        onChange={(e) => set('fastReading')({ target: { value: e.target.checked } })}
        className="mt-0.5 size-4 accent-primary"
      />
      <span>
        <span className="block text-sm font-medium text-ink">Lettura veloce</span>
        <span className="block text-xs leading-relaxed text-faint">
          Dà al lettore immagini più piccole: meno attesa e meno calore, ma ogni tanto cambia una
          parola, un accento o un segno. Adatta a dispense lunghe; per questionari e documenti
          clinici lasciala spenta. Le scansioni già piccole non cambiano.
        </span>
      </span>
    </label>
  );
}

function OllamaFields({ form, set, defaults }) {
  const model = (form.paddleOllamaModel || defaults.paddleOllamaModel || '').trim();
  const preset = READER_MODELS.find((m) => m.id === model);
  const [other, setOther] = useState(!preset);
  const custom = other || !preset;
  const pick = (id) => {
    setOther(false);
    set('paddleOllamaModel')({ target: { value: id } });
  };
  const [state, setState] = useState(null);
  const install = async () => {
    setState({ text: 'Avvio download…' });
    try {
      await pullOllamaModel({
        endpoint: form.localEndpoint,
        model,
        onProgress: (text, pct) => setState({ text, pct }),
      });
      const { removed } = await removeSupersededModels({ endpoint: form.localEndpoint, model });
      const freed = describeRemoved(removed);
      setState({ text: freed ? `Installato: puoi usarlo. ${freed}.` : 'Installato: puoi usarlo.', pct: 100 });
    } catch (e) {
      setState({ text: e.message, error: true });
    }
  };
  return (
    <>
      <p className="text-xs leading-relaxed text-faint">
        Usa Ollama, lo stesso programma dei modelli locali: funziona con la scheda video su
        Windows e con i chip Apple sul Mac.
      </p>
      <label className="flex cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          checked={form.paddleLayout !== false}
          onChange={(e) => set('paddleLayout')({ target: { value: e.target.checked } })}
          className="mt-0.5 size-4 accent-primary"
        />
        <span>
          <span className="block text-sm font-medium text-ink">Riconosci prima l’impaginazione</span>
          <span className="block text-xs leading-relaxed text-faint">
            Un piccolo modello (137 MB, scaricato una volta) trova titoli, paragrafi, note e figure;
            poi ogni zona viene letta da sola. Gerarchia più affidabile, testatine scartate,
            figure ritagliate. Consigliato.
          </span>
        </span>
      </label>
      <FastReading form={form} set={set} />
      <div>
        <span className="mb-1.5 block text-sm font-medium text-ink">Modello di lettura</span>
        <span className="mb-2 block text-xs leading-relaxed text-faint">
          LightOnOCR-3 include già la parte visiva, quindi evita l’errore «image input is not
          supported» che PaddleOCR-VL dà su alcune versioni di Ollama. Il modello scelto viene
          scaricato in automatico alla prima lettura, se manca.
        </span>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Modello di lettura">
          {READER_MODELS.map((m) => (
            <ModeButton
              key={m.id}
              active={!custom && model === m.id}
              onClick={() => pick(m.id)}
              title={m.title}
              sub={m.sub}
            />
          ))}
          <ModeButton
            active={custom}
            onClick={() => setOther(true)}
            title="Altro modello"
            sub="un modello di visione a scelta (es. gemma4:e4b)"
          />
        </div>
        {custom && (
          <input
            value={form.paddleOllamaModel || ''}
            onChange={set('paddleOllamaModel')}
            placeholder={defaults.paddleOllamaModel}
            spellCheck={false}
            className={`${inputClass} mt-2`}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="button-secondary"
          disabled={Boolean(state && !state.error && state.pct !== 100)}
          onClick={install}
        >
          {preset ? `Installa ${preset.short} in Ollama` : 'Installa il modello in Ollama'}
        </button>
        {state && (
          <span className={`text-xs ${state.error ? 'text-warning' : 'text-faint'}`}>{state.text}</span>
        )}
      </div>
      {state && Number.isFinite(state.pct) && !state.error && (
        <div className="h-1.5 overflow-hidden rounded bg-surface-2">
          <div className="h-full bg-primary" style={{ width: `${state.pct}%` }} />
        </div>
      )}
      <span className="block text-xs text-faint">
        Serve Ollama in esecuzione. L’indirizzo di Ollama si cambia nella scheda «Sul computer».
      </span>
    </>
  );
}

function OnlineFields({ form, set }) {
  const [reveal, setReveal] = useState(false);
  return (
    <>
      <ol className="list-decimal space-y-1 pl-5 text-xs leading-relaxed text-faint">
        <li>
          Apri{' '}
          <a
            href="https://aistudio.baidu.com/paddleocr"
            target="_blank"
            rel="noreferrer"
            className="text-primary underline"
          >
            aistudio.baidu.com/paddleocr
          </a>{' '}
          e accedi (registrazione gratuita).
        </li>
        <li>Nella sezione «API» del modello PaddleOCR-VL copia l’indirizzo (API_URL) e il token (TOKEN).</li>
        <li>Incollali qui sotto. Le pagine vengono inviate al servizio di Baidu.</li>
      </ol>
      <label className="block">
        <span className="mb-1.5 block text-sm font-medium text-ink">Indirizzo API</span>
        <input
          value={form.paddleUrl || ''}
          onChange={set('paddleUrl')}
          placeholder="https://…aistudio-app.com/layout-parsing"
          spellCheck={false}
          className={inputClass}
        />
      </label>
      <label className="block">
        <span className="mb-1.5 flex items-center justify-between text-sm font-medium text-ink">
          Token
          <button
            type="button"
            onClick={() => setReveal((v) => !v)}
            className="rounded-md px-1.5 py-0.5 text-xs text-muted hover:bg-surface-2 hover:text-ink"
          >
            {reveal ? 'Nascondi' : 'Mostra'}
          </button>
        </span>
        <input
          type={reveal ? 'text' : 'password'}
          value={form.paddleToken || ''}
          onChange={set('paddleToken')}
          autoComplete="off"
          spellCheck={false}
          className={inputClass}
        />
      </label>
    </>
  );
}

function LocalInstall({ form, set, setForm, defaults }) {
  const bridge = globalThis.window?.scanConverterDesktop;
  const canInstall = typeof bridge?.paddleInstall === 'function';
  const platform = detectPlatform();
  // La cartella scelta si ricorda: prima ripartiva sempre dal suggerimento
  // (D:\…) anche dopo aver installato altrove.
  const [root, setRootState] = useState(() => {
    try {
      return localStorage.getItem('sc.paddleRoot') || suggestedRoot(platform);
    } catch {
      return suggestedRoot(platform);
    }
  });
  const setRoot = (value) => {
    setRootState(value);
    try {
      localStorage.setItem('sc.paddleRoot', value);
    } catch {
      /* solo in memoria */
    }
  };
  const [log, setLog] = useState('');
  const [busy, setBusy] = useState('');
  const [check, setCheck] = useState(null);
  const [copied, setCopied] = useState(false);
  const logRef = useRef(null);

  useEffect(() => {
    let alive = true;
    readLocalSetup().then((found) => {
      let saved = null;
      try {
        saved = localStorage.getItem('sc.paddleRoot');
      } catch {
        /* niente */
      }
      if (alive && !saved && found?.found && found.root) setRoot(found.root);
    });
    const off = bridge?.onPaddleLog?.((line) => setLog((prev) => (prev + line).slice(-20000)));
    return () => {
      alive = false;
      off?.();
    };
  }, [bridge]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  const verify = useCallback(async () => {
    setCheck(null);
    const url = paddleHealthUrl(form.paddleLocalEndpoint);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      const info = await res.json();
      const gpu = String(info?.device || '').startsWith('gpu');
      setCheck({
        ok: res.ok && gpu,
        detail: gpu
          ? 'Il server risponde e usa la scheda video NVIDIA.'
          : 'Il server risponde ma usa il PROCESSORE, non la scheda video: sarà lentissimo e può fallire. Rilancia «Scarica e installa».',
      });
    } catch {
      setCheck(await probe(url));
    }
  }, [form.paddleLocalEndpoint]);

  const install = async () => {
    setBusy('install');
    setLog('');
    try {
      const res = await bridge.paddleInstall({ root });
      setLog((prev) => prev + (res?.ok ? '\n✔ Installazione completata.\n' : `\n✘ ${res?.error || 'Installazione non riuscita.'}\n`));
      if (res?.ok) setForm((f) => ({ ...f, paddleLocalEndpoint: defaults.paddleLocalEndpoint }));
    } finally {
      setBusy('');
    }
  };

  const start = async () => {
    setBusy('start');
    try {
      const res = await bridge.paddleStart({ root });
      setLog((prev) => prev + `\n${res?.ok ? '▶' : '✘'} ${res?.detail || ''}\n`);
      if (res?.ok) await verify();
    } finally {
      setBusy('');
    }
  };

  const { shell, command, note } = buildCommand({ root, components: ['paddle'], platform });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      /* il comando resta selezionabile a mano */
    }
  };

  return (
    <>
      <p className="text-xs leading-relaxed text-faint">
        Scarica PaddleOCR-VL (circa 2–3 GB fra programma e modello) e lo esegue sul tuo
        computer. Con una scheda video NVIDIA è veloce; senza funziona lo stesso, ma una pagina
        può richiedere da qualche secondo a un minuto.
      </p>
      {platform === 'macos' && (
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-ink">
          Sui Mac con chip Apple (M1–M5) PaddleOCR-VL in locale non è supportato ufficialmente e
          la lettura delle pagine può fallire. Su Mac conviene la modalità Online.
        </p>
      )}

      <div>
        <span className="mb-1.5 block text-sm font-medium text-ink">Dove installare</span>
        <div className="flex gap-2">
          <input value={root} onChange={(e) => setRoot(e.target.value)} spellCheck={false} className={inputClass} />
          {typeof bridge?.chooseFolder === 'function' && (
            <button
              type="button"
              className="button-secondary shrink-0"
              onClick={async () => {
                const chosen = await chooseFolder();
                if (chosen) setRoot(chosen);
              }}
            >
              Sfoglia…
            </button>
          )}
        </div>
      </div>

      {canInstall ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="button-secondary" disabled={!!busy || !root.trim()} onClick={install}>
            {busy === 'install' ? 'Installazione in corso…' : 'Scarica e installa PaddleOCR'}
          </button>
          <button type="button" className="button-secondary" disabled={!!busy} onClick={start}>
            {busy === 'start' ? 'Avvio…' : 'Avvia il server'}
          </button>
        </div>
      ) : (
        <div>
          <span className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-ink">Comando da eseguire ({shell})</span>
            <button
              type="button"
              onClick={copy}
              className="rounded-md px-1.5 py-0.5 text-xs text-muted hover:bg-surface-2 hover:text-ink"
            >
              {copied ? 'Copiato' : 'Copia'}
            </button>
          </span>
          <pre className="overflow-x-auto rounded-lg border border-border bg-surface-2 px-3 py-2.5 font-mono text-xs text-ink">
            {command}
          </pre>
          <span className="mt-1.5 block text-xs text-faint">
            {note} Nel browser l’app non può installare programmi: nell’app desktop basta un
            pulsante. Dopo l’installazione avvia il server con lo script «start-paddle-ocr» nella
            cartella paddle-ocr.
          </span>
        </div>
      )}

      {log && (
        <pre
          ref={logRef}
          className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-surface-2 px-3 py-2 font-mono text-[11px] text-muted"
        >
          {log}
        </pre>
      )}

      <label className="block">
        <span className="mb-1.5 block text-sm font-medium text-ink">Indirizzo del server locale</span>
        <input
          value={form.paddleLocalEndpoint || ''}
          onChange={set('paddleLocalEndpoint')}
          placeholder={defaults.paddleLocalEndpoint}
          spellCheck={false}
          className={inputClass}
        />
      </label>

      <div className="flex items-center gap-3 text-xs">
        <button
          type="button"
          onClick={verify}
          className="rounded-md px-1.5 py-0.5 text-muted hover:bg-surface-2 hover:text-ink"
        >
          Prova adesso
        </button>
        {check && (
          <span className={check.ok ? 'text-success' : 'text-warning'}>
            {check.ok ? `● ${check.detail}` : `○ ${check.detail}`}
          </span>
        )}
      </div>
    </>
  );
}

function ModeButton({ active, onClick, title, sub }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-lg border px-3 py-2 text-left transition-colors ${
        active ? 'border-primary bg-primary-soft text-ink' : 'border-border bg-surface-2 text-muted hover:text-ink'
      }`}
    >
      <span className="block text-sm font-semibold">{title}</span>
      <span className="block text-xs text-faint">{sub}</span>
    </button>
  );
}
