import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconArrowLeft, IconImage, IconTrash, IconX } from './Icons.jsx';
import {
  AREA_IGNORE, AREA_IMAGE, MIN_SIDE, areaCountLabel, clampRect, rectFromPoints, resizeRect, rotateRect,
} from '../lib/pageAreas.js';

/*
  Vista grande di una pagina per segnare le aree da non leggere: si trascina
  un riquadro (mouse, dito o penna), lo si sposta, lo si ridimensiona dalle
  maniglie. Le aree arrivano e tornano nelle coordinate della pagina
  ORIGINALE; qui si lavora su quelle ruotate come si vedono.
*/

// Sopra una scansione (carta chiara in entrambi i temi) i segni hanno colori
// fissi. I due tipi differiscono anche per tratto, trama ed etichetta.
const LOOK = {
  [AREA_IGNORE]: {
    name: 'Ignora',
    color: '#b23a26',
    style: {
      border: '2px solid #b23a26',
      background:
        'repeating-linear-gradient(45deg, rgb(178 58 38 / 0.3) 0 3px, rgb(178 58 38 / 0.08) 3px 9px)',
    },
  },
  [AREA_IMAGE]: {
    name: 'Immagine',
    color: '#2f5597',
    style: { border: '2px dashed #2f5597', background: 'rgb(47 85 151 / 0.12)' },
  },
};

const boxStyle = (a) => ({
  left: `${a.x * 100}%`,
  top: `${a.y * 100}%`,
  width: `${a.w * 100}%`,
  height: `${a.h * 100}%`,
});

/** Le aree disegnate sopra una miniatura (sola lettura). */
export function AreaMarks({ areas }) {
  return (areas || []).map((a, i) => (
    <span
      key={i}
      aria-hidden="true"
      className="pointer-events-none absolute grid place-items-center overflow-hidden"
      style={{ ...boxStyle(a), ...LOOK[a.kind].style }}
    >
      {a.kind === AREA_IMAGE && <IconImage width={12} height={12} style={{ color: LOOK[a.kind].color }} />}
    </span>
  ));
}

const HANDLES = [
  ['nw', 0, 0], ['n', 0.5, 0], ['ne', 1, 0], ['e', 1, 0.5],
  ['se', 1, 1], ['s', 0.5, 1], ['sw', 0, 1], ['w', 0, 0.5],
];
const CURSORS = { n: 'ns', s: 'ns', e: 'ew', w: 'ew', nw: 'nwse', se: 'nwse', ne: 'nesw', sw: 'nesw' };
const ZOOMS = [1, 1.5, 2, 3];
const STEP = 0.005;

const sameRect = (a, b) =>
  a.kind === b.kind && ['x', 'y', 'w', 'h'].every((k) => Math.abs(a[k] - b[k]) < 0.002);

export default function PageAreasEditor({
  items, edits, index, onIndex, onAreas, onUndo, canUndo, onClose,
}) {
  const item = items[index];
  const { rotate = 0, split, areas: stored = [] } = edits[index];
  const [selected, setSelected] = useState(null);
  const [draft, setDraft] = useState(null); // aree durante un trascinamento
  const [newKind, setNewKind] = useState(AREA_IGNORE);
  const [confirmCopy, setConfirmCopy] = useState(false);
  const [notice, setNotice] = useState('');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState(false);
  const [src, setSrc] = useState(item.url);
  const [natural, setNatural] = useState(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const dialogRef = useRef(null);
  const stageRef = useRef(null);
  const pageRef = useRef(null);
  const gesture = useRef(null);
  const focusNext = useRef(null);

  const areas = draft || stored.map((a) => rotateRect(a, rotate));
  const current = selected != null ? areas[selected] : null;
  const commit = (list, options) =>
    onAreas({ [index]: list.map((a) => rotateRect(a, -rotate)) }, options);

  // Pagina intera: la miniatura (320 px) resta finché non arriva.
  useEffect(() => {
    let alive = true;
    setSrc(item.url);
    setNatural(null);
    setSelected(null);
    setDraft(null);
    setConfirmCopy(false);
    setNotice('');
    setZoom(1);
    setPan(false);
    gesture.current = null;
    item.load?.().then((url) => alive && url && setSrc(url));
    return () => {
      alive = false;
    };
  }, [item]);

  useEffect(() => {
    const element = stageRef.current;
    const measure = () => setStage({ w: element.clientWidth, h: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const before = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      before?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (focusNext.current == null) return;
    pageRef.current?.querySelector(`[data-area="${focusNext.current}"]`)?.focus();
    focusNext.current = null;
  });

  // Misure della pagina così come si vede.
  const sideways = rotate % 180 !== 0;
  let width = 0;
  let height = 0;
  if (natural && stage.w) {
    const w = sideways ? natural.h : natural.w;
    const h = sideways ? natural.w : natural.h;
    const fit = Math.min((stage.w - 32) / w, (stage.h - 32) / h);
    width = w * fit * zoom;
    height = h * fit * zoom;
  }

  const pointAt = (event) => {
    const box = pageRef.current.getBoundingClientRect();
    return { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height };
  };

  const down = (event) => {
    if (pan || gesture.current || event.button !== 0 || !width) return;
    const handle = event.target.closest('[data-handle]')?.dataset.handle;
    const hit = event.target.closest('[data-area]')?.dataset.area;
    const start = pointAt(event);
    const base = areas;
    setConfirmCopy(false);
    setNotice('');
    if (handle) gesture.current = { type: 'resize', handle, at: selected, start, base };
    else if (hit != null) {
      gesture.current = { type: 'move', at: Number(hit), start, base };
      setSelected(Number(hit));
    } else {
      gesture.current = { type: 'draw', at: base.length, start, base };
      setSelected(null);
    }
    gesture.current.pointer = event.pointerId;
    stageRef.current.setPointerCapture(event.pointerId);
    event.preventDefault();
    dialogRef.current?.focus({ preventScroll: true });
  };

  const shape = (g, point) => {
    const list = [...g.base];
    if (g.type === 'draw') list[g.at] = { ...rectFromPoints(g.start, point), kind: newKind };
    else if (g.type === 'resize') list[g.at] = resizeRect(g.base[g.at], g.handle, point);
    else {
      const a = g.base[g.at];
      list[g.at] = clampRect({ ...a, x: a.x + point.x - g.start.x, y: a.y + point.y - g.start.y });
    }
    return list;
  };

  const move = (event) => {
    const g = gesture.current;
    if (!g || event.pointerId !== g.pointer) return;
    const point = pointAt(event);
    // Un tocco fermo non è un trascinamento.
    if (!g.moved && Math.hypot((point.x - g.start.x) * width, (point.y - g.start.y) * height) < 5) return;
    g.moved = true;
    setDraft(shape(g, point));
  };

  const up = (event) => {
    const g = gesture.current;
    if (!g || event.pointerId !== g.pointer) return;
    gesture.current = null;
    setDraft(null);
    if (event.type === 'pointercancel' || !g.moved) return;
    const list = shape(g, pointAt(event));
    if (g.type === 'draw') {
      const a = list[g.at];
      if (a.w < MIN_SIDE || a.h < MIN_SIDE) return;
      focusNext.current = g.at;
      setSelected(g.at);
    }
    commit(list);
  };

  const add = () => {
    const shift = (areas.length % 6) * 0.04;
    focusNext.current = areas.length;
    setSelected(areas.length);
    commit([...areas, clampRect({ x: 0.25 + shift, y: 0.42 + shift, w: 0.5, h: 0.12, kind: newKind })]);
  };

  const remove = () => {
    if (!current) return;
    commit(areas.filter((_, i) => i !== selected));
    setSelected(null);
    dialogRef.current?.focus();
  };

  const setKind = (kind) => {
    if (!current) setNewKind(kind);
    else if (current.kind !== kind) commit(areas.map((a, i) => (i === selected ? { ...a, kind } : a)));
  };

  const following = items.length - index - 1;
  const copyForward = () => {
    const next = {};
    let changed = 0;
    for (let i = index + 1; i < items.length; i++) {
      // Stessa posizione di come la si vede, anche sulle pagine ruotate.
      const rect = rotateRect(current, -(edits[i].rotate || 0));
      const list = edits[i].areas || [];
      if (list.some((a) => sameRect(a, rect))) continue;
      next[i] = [...list, rect];
      changed++;
    }
    if (changed) onAreas(next);
    setConfirmCopy(false);
    setNotice(changed
      ? `Area copiata su ${changed} ${changed === 1 ? 'pagina' : 'pagine'}. «Annulla» la toglie.`
      : 'Le pagine seguenti hanno già questa area.');
  };

  const undo = () => {
    setSelected(null);
    setNotice('');
    onUndo();
  };

  const go = (delta) => {
    const next = index + delta;
    if (next >= 0 && next < items.length) onIndex(next);
  };

  const keyDown = (event) => {
    const { key, shiftKey, ctrlKey, metaKey } = event;
    if (key === 'Escape') {
      event.preventDefault();
      if (confirmCopy) setConfirmCopy(false);
      else onClose();
    } else if (key === 'Tab') {
      // Il fuoco resta nella finestra.
      const all = [...dialogRef.current.querySelectorAll('button:not(:disabled), [tabindex="0"]')];
      const first = all[0];
      const last = all[all.length - 1];
      if (shiftKey && [first, dialogRef.current].includes(document.activeElement)) {
        event.preventDefault();
        last.focus();
      } else if (!shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    } else if ((ctrlKey || metaKey) && key.toLowerCase() === 'z') {
      event.preventDefault();
      if (canUndo) undo();
    } else if (key === 'PageUp' || key === 'PageDown') {
      event.preventDefault();
      go(key === 'PageUp' ? -1 : 1);
    } else if ((key === 'Delete' || key === 'Backspace') && current) {
      event.preventDefault();
      remove();
    } else if (key.startsWith('Arrow') && current) {
      event.preventDefault();
      const dx = key === 'ArrowLeft' ? -STEP : key === 'ArrowRight' ? STEP : 0;
      const dy = key === 'ArrowUp' ? -STEP : key === 'ArrowDown' ? STEP : 0;
      const changed = shiftKey
        ? clampRect({ ...current, w: Math.min(current.w + dx, 1 - current.x), h: Math.min(current.h + dy, 1 - current.y) })
        : clampRect({ ...current, x: current.x + dx, y: current.y + dy });
      commit(areas.map((a, i) => (i === selected ? changed : a)));
    }
  };

  const kind = current?.kind || newKind;
  const zoomAt = ZOOMS.indexOf(zoom);
  const setZoomTo = (z) => {
    setZoom(z);
    if (z === 1) setPan(false);
  };
  const tool = 'button-secondary !px-3';

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="areas-title"
      aria-describedby="areas-help"
      tabIndex={-1}
      onKeyDown={keyDown}
      className="fixed inset-0 flex flex-col bg-bg text-ink outline-none"
      style={{
        zIndex: 'var(--z-modal)',
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
      }}
    >
      <header className="flex items-center gap-3 border-b border-border bg-surface px-3 py-2 sm:px-4">
        <div className="min-w-0 flex-1">
          <h2 id="areas-title" className="panel-title">Aree da non leggere</h2>
          <p className="truncate text-xs text-faint">
            {areas.length ? areaCountLabel(areas.length) : 'Nessuna area'} su questa pagina
          </p>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" className={tool} onClick={() => go(-1)} disabled={index === 0} aria-label="Pagina precedente">
            <IconArrowLeft width={15} height={15} />
          </button>
          <span className="min-w-14 text-center text-xs tabular-nums text-muted" aria-live="polite">
            {index + 1} / {items.length}
          </span>
          <button type="button" className={tool} onClick={() => go(1)} disabled={!following} aria-label="Pagina successiva">
            <IconArrowLeft width={15} height={15} className="rotate-180" />
          </button>
        </div>
        <button type="button" className={tool} onClick={onClose} aria-label="Chiudi e tieni le aree (Esc)">
          <IconX width={15} height={15} />
          <span className="hidden sm:inline">Fatto</span>
        </button>
      </header>

      <p id="areas-help" className="border-b border-border px-3 py-1.5 text-xs text-muted sm:px-4">
        Trascina sulla pagina per segnare un’area.
        <span className="hidden sm:inline">
          {' '}Da tastiera: frecce per spostare, Maiusc+frecce per ridimensionare, Canc per eliminare.
        </span>
        {split && ' Pagina doppia: un’area a cavallo viene divisa fra le due metà.'}
      </p>

      <div
        ref={stageRef}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        className="flex min-h-0 flex-1 select-none overflow-auto bg-surface-3 p-4"
        style={{ touchAction: pan ? 'auto' : 'none', cursor: pan ? 'grab' : 'crosshair' }}
      >
        <div
          ref={pageRef}
          className="relative m-auto shrink-0 bg-white shadow-lg"
          style={{ width, height }}
        >
          <img
            src={src}
            alt={`Pagina ${index + 1}`}
            draggable={false}
            onLoad={(e) => setNatural({ w: e.target.naturalWidth, h: e.target.naturalHeight })}
            className="pointer-events-none absolute left-1/2 top-1/2 max-w-none"
            style={{
              width: sideways ? height : width,
              height: sideways ? width : height,
              transform: `translate(-50%, -50%) rotate(${rotate}deg)`,
            }}
          />
          {split && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-1/2 w-0 border-l-2 border-dashed border-primary"
            />
          )}
          {areas.map((a, i) => {
            const look = LOOK[a.kind];
            const active = i === selected;
            const inside = a.y < 0.035;
            return (
              <div
                key={i}
                data-area={i}
                role="button"
                tabIndex={0}
                aria-pressed={active}
                aria-label={`Area ${i + 1}, ${a.kind === AREA_IMAGE ? 'tieni come immagine' : 'ignora'}: a ${Math.round(a.x * 100)}% da sinistra e ${Math.round(a.y * 100)}% dall’alto, ${Math.round(a.w * 100)}% per ${Math.round(a.h * 100)}%`}
                onFocus={() => setSelected(i)}
                className="absolute cursor-move outline-none"
                style={{
                  ...boxStyle(a),
                  ...look.style,
                  zIndex: active ? 2 : 1,
                  boxShadow: active ? `0 0 0 2px #fff, 0 0 0 4px ${look.color}` : undefined,
                }}
              >
                <span
                  className="pointer-events-none absolute left-0 flex items-center gap-1 whitespace-nowrap rounded-sm px-1 text-[11px] font-semibold leading-4 text-white"
                  style={{ background: look.color, ...(inside ? { top: active ? 7 : 0, left: active ? 7 : 0 } : { bottom: '100%', marginBottom: active ? 5 : 1 }) }}
                >
                  {a.kind === AREA_IMAGE ? <IconImage width={11} height={11} /> : <IconX width={11} height={11} />}
                  {i + 1} · {look.name}
                </span>
                {active && HANDLES.map(([handle, x, y]) => (
                  // Bersaglio largo per dita e penna, segno piccolo.
                  <span
                    key={handle}
                    data-handle={handle}
                    aria-hidden="true"
                    className={`absolute grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center ${
                      // Sulle aree piccole bastano gli angoli.
                      (x === 0.5 && a.w * width < 60) || (y === 0.5 && a.h * height < 60) ? 'hidden' : ''
                    }`}
                    style={{ left: `${x * 100}%`, top: `${y * 100}%`, cursor: `${CURSORS[handle]}-resize` }}
                  >
                    <span className="size-2.5 border-2 bg-white" style={{ borderColor: look.color }} />
                  </span>
                ))}
              </div>
            );
          })}
        </div>
      </div>

      <footer className="border-t border-border bg-surface px-3 py-2 sm:px-4">
        {confirmCopy && current && (
          <div role="alert" className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/40 bg-primary-soft px-3 py-2 text-sm">
            <span>
              Copiare l’area {selected + 1} {following === 1 ? 'sulla pagina seguente' : `sulle ${following} pagine seguenti`}
              {' '}({following === 1 ? index + 2 : `da ${index + 2} a ${items.length}`})?
            </span>
            <span className="flex gap-2">
              <button type="button" className="button-primary" onClick={copyForward} autoFocus>
                Copia su {following}
              </button>
              <button type="button" className={tool} onClick={() => setConfirmCopy(false)}>No</button>
            </span>
          </div>
        )}
        {notice && <p role="status" className="mb-2 text-xs text-muted">{notice}</p>}

        <div className="flex flex-wrap items-center justify-center gap-2">
          <div
            role="group"
            aria-label={current ? `Tipo dell’area ${selected + 1}` : 'Tipo delle nuove aree'}
            className="flex w-full overflow-hidden rounded-md border border-border-strong sm:w-auto"
          >
            {[[AREA_IGNORE, 'Ignora', IconX], [AREA_IMAGE, 'Tieni come immagine', IconImage]].map(([value, label, Icon]) => (
              <button
                key={value}
                type="button"
                aria-pressed={kind === value}
                onClick={() => setKind(value)}
                className={`inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 px-3 text-[13px] font-semibold transition-colors sm:min-h-[38px] sm:flex-none ${
                  kind === value ? 'bg-ink text-bg' : 'text-muted hover:bg-surface-2 hover:text-ink'
                }`}
              >
                <Icon width={14} height={14} />
                {label}
              </button>
            ))}
          </div>
          <button type="button" className={tool} onClick={add}>+ Aggiungi area</button>
          <button type="button" className={tool} onClick={remove} disabled={!current}>
            <IconTrash width={14} height={14} />
            Elimina
          </button>
          <button type="button" className={tool} onClick={undo} disabled={!canUndo} title="Ctrl/⌘+Z">
            ↶ Annulla
          </button>
          <button
            type="button"
            className={tool}
            onClick={() => { setNotice(''); setConfirmCopy(true); }}
            disabled={!current || !following}
          >
            Copia sulle seguenti…
          </button>
          <div role="group" aria-label="Ingrandimento" className="flex items-center gap-1 sm:ml-auto">
            <button type="button" className={tool} disabled={zoomAt === 0} onClick={() => setZoomTo(ZOOMS[zoomAt - 1])} aria-label="Riduci">−</button>
            <button type="button" className={tool} onClick={() => setZoomTo(1)} aria-pressed={zoom === 1}>
              {zoom === 1 ? 'Adatta' : `${Math.round(zoom * 100)}% · adatta`}
            </button>
            <button type="button" className={tool} disabled={zoomAt === ZOOMS.length - 1} onClick={() => setZoomTo(ZOOMS[zoomAt + 1])} aria-label="Ingrandisci">+</button>
            {zoom > 1 && (
              <button
                type="button"
                className={`${tool} ${pan ? '!bg-ink !text-bg' : ''}`}
                onClick={() => setPan((p) => !p)}
                aria-pressed={pan}
                title="Scorri la pagina invece di disegnare"
              >
                ✥ Scorri
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>,
    document.body,
  );
}
