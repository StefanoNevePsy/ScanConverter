import { useCallback, useEffect, useState } from 'react';
import { LLAMACPP_MODELS, NEUTRINO_ID, llamacppBridge, neutrinoSupported } from '../lib/llamacpp.js';

/*
  Modelli sul Mac (llama.cpp): scarica, elimina e assegna alle fasi.
  Un solo modello alla volta resta in memoria: l'app li alterna da sola.
  Neutrino 2 usa il motore di Fermion Research e si può esporre ad altre app.
*/

const PHASES_BY_ROLE = {
  ocr: ['ocr'],
  text: ['proof', 'fix'],
  translate: ['translate'],
};
const PHASE_BUTTON = {
  proof: 'Usa per rilettura',
  fix: 'Usa per riparazione',
  translate: 'Usa per traduzione',
  ocr: 'Usa per OCR',
};
const fmt = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1).replace('.', ',')} GB` : `${Math.round(b / 1e6)} MB`);

export default function LlamacppModels({ onUse }) {
  const bridge = llamacppBridge();
  const [status, setStatus] = useState(null);
  const [progress, setProgress] = useState({});
  const [confirm, setConfirm] = useState(null);
  const [notice, setNotice] = useState(null); // { text, error }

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
    const off = bridge?.onLlamacppProgress?.((p) => {
      if (p?.id) setProgress((cur) => ({ ...cur, [p.id]: { text: p.text, pct: p.pct } }));
    });
    return () => off?.();
  }, [bridge]);

  const download = async (id) => {
    setProgress((p) => ({ ...p, [id]: { text: 'Avvio download…', pct: 0 } }));
    const r = await bridge.llamacppDownload({ id }).catch((e) => ({ ok: false, error: e.message }));
    setProgress((p) => ({ ...p, [id]: r?.ok ? { text: 'Installato.', pct: 100 } : { text: r?.error || 'Download non riuscito.', error: true } }));
    refresh();
  };
  const remove = async (model) => {
    setConfirm(null);
    const r = await bridge.llamacppDelete({ id: model.id }).catch((e) => ({ ok: false, error: e.message }));
    setNotice(
      r?.ok
        ? { text: `${model.label} eliminato: liberati ${fmt(r.freed || 0)}.` }
        : { text: `${model.label}: ${r?.error || 'eliminazione non riuscita.'}`, error: true },
    );
    setProgress((p) => ({ ...p, [model.id]: undefined }));
    refresh();
  };

  if (!bridge) return null;
  return (
    <div>
      <span className="mb-1.5 block text-sm font-medium text-ink">Modelli sul Mac</span>
      <span className="mb-2 block text-xs text-faint">
        Girano dentro l’app, senza Ollama: Neutrino 2 con il motore di Fermion Research, gli altri
        con llama.cpp. Sul MacBook Air un solo modello alla volta: l’app li alterna da sola.
        {status && ` Spazio usato: ${fmt(status.total || 0)}.`}
      </span>
      {status && status.supported === false && (
        <p className="mb-2 text-xs text-warning">Presto disponibile su questo sistema.</p>
      )}
      {notice && (
        <p role="status" className={`mb-2 text-xs ${notice.error ? 'text-danger' : 'text-muted'}`}>
          {notice.text}
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {LLAMACPP_MODELS.map((m) => {
          const info = status?.models?.[m.id];
          const state = progress[m.id];
          const ready = Boolean(info?.installed);
          const onDisk = ready || (info?.size || 0) > 0;
          const busy = state && !state.error && state.pct !== 100;
          const neutrino = m.id === NEUTRINO_ID;
          // I ritirati compaiono solo finché occupano spazio; Neutrino solo dove può girare.
          if (m.retired && !onDisk) return null;
          if (neutrino && !neutrinoSupported(bridge) && !onDisk) return null;
          return (
            <li key={m.id} className="rounded-lg border border-border bg-surface-2/40 px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <span className="block text-sm text-ink">
                    {m.label} <span className="font-mono text-xs text-faint">{m.id}</span>
                  </span>
                  <span className="block text-xs text-faint">
                    {m.retired ? 'sostituito da Neutrino 2' : m.note} ·{' '}
                    {ready ? `installato, ${fmt(info.size)}` : onDisk ? `${fmt(info.size)} su disco` : `~${fmt(m.size)}`}
                  </span>
                  {neutrino && <span className="block text-xs text-faint">Powered by Neutrino, Fermion Research</span>}
                  {neutrino && info?.unsupported && <span className="block text-xs text-warning">{info.unsupported}</span>}
                </span>
                <span className="flex shrink-0 flex-wrap gap-1.5">
                  {!m.retired && ready &&
                    PHASES_BY_ROLE[m.role].map((phase) => (
                      <button key={phase} type="button" className="button-secondary" onClick={() => onUse?.(phase, m.id)}>
                        {PHASE_BUTTON[phase]}
                      </button>
                    ))}
                  {!m.retired && !ready && !info?.unsupported && (
                    <button type="button" className="button-secondary" disabled={busy} onClick={() => download(m.id)}>
                      Scarica ({fmt(m.size)})
                    </button>
                  )}
                  {(onDisk || (neutrino && busy)) &&
                    (confirm === m.id ? (
                      <>
                        <button type="button" className="button-secondary text-danger" onClick={() => remove(m)}>
                          Conferma eliminazione
                        </button>
                        <button type="button" className="button-secondary" onClick={() => setConfirm(null)}>
                          Annulla
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="button-secondary"
                        disabled={busy && !neutrino}
                        onClick={() => setConfirm(m.id)}
                      >
                        Elimina
                      </button>
                    ))}
                </span>
              </div>
              {state && !ready && (
                <div className="mt-1.5 text-xs">
                  {Number.isFinite(state.pct) && !state.error && (
                    <div className="mb-1 h-1.5 overflow-hidden rounded bg-surface-2">
                      <div className="h-full bg-primary" style={{ width: `${state.pct}%` }} />
                    </div>
                  )}
                  <span className={state.error ? 'text-warning' : 'text-faint'}>{state.text}</span>
                </div>
              )}
              {neutrino && ready && <NeutrinoSharing bridge={bridge} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const STATE_LABEL = { acceso: 'acceso', spento: 'spento', pausa: 'in pausa (memoria usata da un altro modello)', avvio: 'in avvio…' };

/** «Per le altre app»: interruttore, stato, indirizzo, modello e chiave. */
function NeutrinoSharing({ bridge }) {
  const [info, setInfo] = useState(null);
  const [key, setKey] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    const poll = () =>
      bridge.neutrinoStatus().then((s) => alive && setInfo(s)).catch(() => {});
    poll();
    const timer = setInterval(poll, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [bridge]);

  const toggle = async (on) => setInfo(await bridge.neutrinoExpose({ on }));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(await bridge.neutrinoKey());
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      /* clipboard negata: con «Mostra» la si copia a mano */
    }
  };

  if (!info) return null;
  return (
    <div className="mt-2 border-t border-border pt-2 text-xs text-muted">
      <span className="mb-1 block font-medium text-ink">Per le altre app</span>
      <label className="flex cursor-pointer items-start gap-2">
        <input type="checkbox" checked={info.exposed} onChange={(e) => toggle(e.target.checked)} className="mt-0.5 accent-primary" />
        <span>
          <span className="block text-ink">Tieni acceso per le altre app</span>
          <span className="block text-faint">
            Occupa circa 6,5 GB di memoria finché ScanConverter è aperto; si spegne quando esci dall’app. Spento,
            Neutrino si ferma dopo 10 minuti di inattività.
          </span>
        </span>
      </label>
      <p className="mt-1.5">
        Stato: <span className="text-ink">{STATE_LABEL[info.state]}</span>
      </p>
      {info.error && <p className="text-warning">{info.error}</p>}
      <p>
        Indirizzo: <code className="select-all font-mono text-ink">{info.address}</code>
      </p>
      <p>
        Modello: <code className="select-all font-mono text-ink">{info.model}</code>
      </p>
      <p className="flex flex-wrap items-center gap-1.5">
        Chiave: <code className="select-all break-all font-mono text-ink">{key || '••••••••••••'}</code>
        <button type="button" className="button-secondary" onClick={async () => setKey(key ? '' : await bridge.neutrinoKey())}>
          {key ? 'Nascondi' : 'Mostra'}
        </button>
        <button type="button" className="button-secondary" onClick={copy}>
          {copied ? 'Copiata' : 'Copia'}
        </button>
      </p>
    </div>
  );
}
