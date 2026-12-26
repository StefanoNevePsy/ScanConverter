import { useEffect, useMemo, useState } from 'react';
import { IconCheck, IconImage, IconAlert } from './Icons.jsx';
import PageAreasEditor, { AreaMarks } from './PageAreasEditor.jsx';
import { areaCountLabel } from '../lib/pageAreas.js';

/*
  Anteprima delle pagine PRIMA dell'OCR: qui si raddrizzano le pagine ruotate
  (↻ a passi di 90°) e si dividono le doppie pagine (spread) in due pagine.
  Le doppie pagine sono rilevate automaticamente dal rapporto d'aspetto e
  proposte già selezionate; tutto è modificabile pagina per pagina.
  Da ogni pagina si apre anche l'editor delle aree da non leggere.
*/

// Cornice 3:4 della miniatura, in unità arbitrarie.
const FRAME_W = 0.75;

/**
 * Miniatura con le aree sopra. Immagine e riquadri ruotano insieme, quindi le
 * aree (in coordinate della pagina originale) restano al loro posto.
 */
function Thumb({ item, label, rotate, areas }) {
  const [ratio, setRatio] = useState(FRAME_W);
  const sideways = rotate % 180 !== 0;
  const shown = sideways ? 1 / ratio : ratio;
  const width = Math.min(FRAME_W, shown);
  const height = width / shown;
  return (
    <span
      className="absolute left-1/2 top-1/2 block transition-transform"
      style={{
        width: `${((sideways ? height : width) / FRAME_W) * 100}%`,
        height: `${(sideways ? width : height) * 100}%`,
        transform: `translate(-50%, -50%) rotate(${rotate}deg)`,
      }}
    >
      <img
        src={item.url}
        alt={label}
        loading="lazy"
        onLoad={(e) => setRatio(e.target.naturalWidth / e.target.naturalHeight || FRAME_W)}
        className="size-full object-contain"
      />
      <AreaMarks areas={areas} />
    </span>
  );
}

export default function PagesReviewPanel({ items, onConfirm, busy }) {
  // Stato locale delle modifiche, inizializzato dal rilevamento automatico.
  const fresh = () => items.map((i) => ({ rotate: 0, split: !!i.split, areas: [] }));
  const [edits, setEdits] = useState(fresh);
  const [editing, setEditing] = useState(null); // indice della pagina aperta
  const [history, setHistory] = useState([]); // aree di prima di ogni modifica

  useEffect(() => {
    setEdits(fresh());
    setEditing(null);
    setHistory([]);
  }, [items]);

  // Le aree di tutte le pagine cambiano insieme, così «Annulla» vale anche
  // per la copia sulle pagine seguenti.
  const changeAreas = (next, { record = true } = {}) => {
    if (record) setHistory((h) => [...h.slice(-99), edits.map((e) => e.areas)]);
    setEdits((e) => e.map((x, k) => (next[k] ? { ...x, areas: next[k] } : x)));
  };
  const undo = () => {
    const previous = history[history.length - 1];
    if (!previous) return;
    setHistory((h) => h.slice(0, -1));
    setEdits((e) => e.map((x, k) => ({ ...x, areas: previous[k] || [] })));
  };
  const totalAreas = edits.reduce((n, e) => n + (e.areas?.length || 0), 0);

  const rotate = (i) =>
    setEdits((e) => e.map((x, k) => (k === i ? { ...x, rotate: (x.rotate + 90) % 360 } : x)));
  const toggleSplit = (i) =>
    setEdits((e) => e.map((x, k) => (k === i ? { ...x, split: !x.split } : x)));

  const finalCount = useMemo(
    () => edits.reduce((n, e) => n + (e.split ? 2 : 1), 0),
    [edits],
  );
  const autoSpreads = items.filter((i) => i.split).length;

  return (
    <section className="card overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2.5">
          <IconImage width={16} height={16} className="text-primary" />
          <h2 className="panel-title">
            Controlla le pagine prima dell’estrazione
          </h2>
        </div>
        <span className="text-xs text-faint">
          {items.length} caricate → {finalCount} da estrarre
        </span>
      </header>

      {autoSpreads > 0 && (
        <p className="flex items-start gap-2 border-b border-border bg-warning/5 px-4 py-2.5 text-xs text-muted">
          <IconAlert width={14} height={14} className="mt-0.5 shrink-0 text-warning" />
          {autoSpreads === 1
            ? 'Una pagina sembra una doppia pagina (libro aperto) e verrà divisa in due.'
            : `${autoSpreads} pagine sembrano doppie pagine (libro aperto) e verranno divise in due.`}{' '}
          Puoi cambiare la scelta pagina per pagina.
        </p>
      )}

      <div className="grid max-h-[46vh] grid-cols-2 gap-3 overflow-y-auto p-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
        {items.map((it, i) => {
          const e = edits[i] || { rotate: 0, split: false, areas: [] };
          const count = e.areas?.length || 0;
          return (
            <div
              key={it.index}
              className="overflow-hidden rounded-lg border border-border bg-white"
            >
              <button
                type="button"
                onClick={() => setEditing(i)}
                title="Apri la pagina e segna le aree da non leggere"
                aria-label={`Apri pagina ${i + 1}: ${count ? areaCountLabel(count) : 'nessuna area'}`}
                className="relative block aspect-[3/4] w-full cursor-zoom-in overflow-hidden"
              >
                <Thumb item={it} label={`Pagina ${i + 1}`} rotate={e.rotate} areas={e.areas} />
                {e.split && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-1 left-1/2 w-0 border-l-2 border-dashed border-primary"
                  />
                )}
                {e.rotate > 0 && (
                  <span className="absolute left-1 top-1 rounded bg-primary px-1 py-0.5 text-[10px] font-semibold text-primary-ink">
                    {e.rotate}°
                  </span>
                )}
                {count > 0 && (
                  <span className="absolute bottom-1 right-1 rounded border border-border bg-surface px-1.5 py-0.5 text-[10px] font-semibold text-ink">
                    {areaCountLabel(count)}
                  </span>
                )}
              </button>
              <div className="flex items-center justify-between gap-1 border-t border-border bg-surface px-1.5 py-1">
                <span className="pl-1 text-[11px] tabular-nums text-faint">{i + 1}</span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setEditing(i)}
                    aria-label={`Aree da non leggere, pagina ${i + 1}`}
                    className="rounded px-1.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-ink"
                  >
                    Aree
                  </button>
                  <button
                    onClick={() => rotate(i)}
                    title="Ruota di 90° (in senso orario)"
                    aria-label={`Ruota pagina ${i + 1}`}
                    className="rounded px-1.5 py-0.5 text-xs text-muted transition-colors hover:bg-surface-2 hover:text-ink"
                  >
                    ↻
                  </button>
                  <button
                    onClick={() => toggleSplit(i)}
                    title="Doppia pagina: dividi in due (sinistra poi destra)"
                    aria-label={`Dividi in due la pagina ${i + 1}`}
                    aria-pressed={e.split}
                    className={`rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                      e.split
                        ? 'bg-primary text-primary-ink'
                        : 'text-muted hover:bg-surface-2 hover:text-ink'
                    }`}
                  >
                    ⇹2
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <footer className="flex flex-col gap-2 border-t border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-faint">
          ↻ raddrizza una pagina storta · ⇹2 divide una doppia pagina in due
          (prima la sinistra, poi la destra) · «Aree» esclude dalla lettura scritte a
          mano, timbri e adesivi.
          {totalAreas > 0 && <strong className="text-ink"> {areaCountLabel(totalAreas)} in tutto.</strong>}
        </p>
        <button
          onClick={() => onConfirm(edits)}
          disabled={busy}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-ink transition-colors hover:bg-primary-strong disabled:opacity-60"
        >
          <IconCheck width={15} height={15} />
          Avvia estrazione ({finalCount} {finalCount === 1 ? 'pagina' : 'pagine'})
        </button>
      </footer>

      {editing != null && edits[editing] && (
        <PageAreasEditor
          items={items}
          edits={edits}
          index={editing}
          onIndex={setEditing}
          onAreas={changeAreas}
          onUndo={undo}
          canUndo={history.length > 0}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}
