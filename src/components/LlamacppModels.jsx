import { useCallback, useEffect, useState } from 'react';
import { LLAMACPP_MODELS, llamacppBridge } from '../lib/llamacpp.js';

/*
  Modelli sul Mac (llama.cpp): scarica, elimina e assegna alle fasi.
  Un solo modello alla volta resta in memoria: l'app li alterna da sola.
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
  const remove = async (id) => {
    await bridge.llamacppDelete({ id }).catch(() => {});
    setProgress((p) => ({ ...p, [id]: undefined }));
    refresh();
  };

  if (!bridge) return null;
  return (
    <div>
      <span className="mb-1.5 block text-sm font-medium text-ink">Modelli sul Mac</span>
      <span className="mb-2 block text-xs text-faint">
        Girano dentro l’app con llama.cpp, senza Ollama. Sul MacBook Air un solo modello alla
        volta: l’app li alterna da sola.
        {status && ` Spazio usato: ${fmt(status.total || 0)}.`}
      </span>
      {status && status.supported === false && (
        <p className="mb-2 text-xs text-warning">Presto disponibile su questo sistema.</p>
      )}
      <ul className="flex flex-col gap-2">
        {LLAMACPP_MODELS.map((m) => {
          const info = status?.models?.[m.id];
          const state = progress[m.id];
          const ready = Boolean(info?.installed);
          const busy = state && !state.error && state.pct !== 100;
          return (
            <li key={m.id} className="rounded-lg border border-border bg-surface-2/40 px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <span className="block text-sm text-ink">
                    {m.label} <span className="font-mono text-xs text-faint">{m.id}</span>
                  </span>
                  <span className="block text-xs text-faint">
                    {m.note} · {ready ? `installato, ${fmt(info.size)}` : `~${fmt(m.size)}`}
                  </span>
                </span>
                <span className="flex shrink-0 flex-wrap gap-1.5">
                  {ready ? (
                    <>
                      {PHASES_BY_ROLE[m.role].map((phase) => (
                        <button key={phase} type="button" className="button-secondary" onClick={() => onUse?.(phase, m.id)}>
                          {PHASE_BUTTON[phase]}
                        </button>
                      ))}
                      <button type="button" className="button-secondary" onClick={() => remove(m.id)}>
                        Elimina
                      </button>
                    </>
                  ) : (
                    <button type="button" className="button-secondary" disabled={busy} onClick={() => download(m.id)}>
                      Scarica ({fmt(m.size)})
                    </button>
                  )}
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
            </li>
          );
        })}
      </ul>
    </div>
  );
}
