import { useCallback, useEffect, useRef, useState } from 'react';
import { runDesktopExport } from '../lib/migration.js';

const SEIORE = 6 * 60 * 60 * 1000;
export const BUSY_MESSAGE = 'Finisci o ferma l’elaborazione in corso, poi aggiorna.';

/** L'aggiornamento passa alla nuova app, che ha un archivio suo. */
export function needsCopy(info) {
  return /-app\.tar\.gz$/i.test(info?.asset?.name || '');
}

/** Ponte desktop, solo nell'app Electron (altrove è null). */
export function desktopUpdater() {
  const d = typeof window !== 'undefined' ? window.scanConverterDesktop : null;
  return d?.updateCheck ? d : null;
}

/**
 * Controlla gli aggiornamenti dell'app desktop: una volta all'avvio e poi ogni
 * sei ore. `check()` forza il controllo e dice com'è andata.
 * phase: idle | checking | downloading | copying | error
 * `pipelineBusy`: con un'elaborazione in corso i documenti non si copiano.
 */
export function useAppUpdate({ auto = false, pipelineBusy = false } = {}) {
  const bridge = desktopUpdater();
  const [info, setInfo] = useState(null);
  const [phase, setPhase] = useState('idle');
  const [progress, setProgress] = useState({ pct: 0, received: 0, total: 0 });
  const [error, setError] = useState('');
  const [checked, setChecked] = useState(false);
  const busy = useRef(false);
  const pipelineRef = useRef(pipelineBusy);
  pipelineRef.current = pipelineBusy;

  const check = useCallback(async () => {
    if (!bridge || busy.current) return null;
    setPhase('checking');
    try {
      const result = await bridge.updateCheck();
      setInfo(result);
      setError(result?.error || '');
      setChecked(true);
      setPhase('idle');
      return result;
    } catch (e) {
      setError('Controllo non riuscito.');
      setPhase('idle');
      return null;
    }
  }, [bridge]);

  useEffect(() => {
    if (!auto || !bridge) return undefined;
    check();
    const id = setInterval(check, SEIORE);
    return () => clearInterval(id);
  }, [auto, bridge, check]);

  const install = useCallback(async () => {
    if (!bridge) return;
    busy.current = true;
    setError('');
    setProgress({ pct: 0, received: 0, total: 0 });
    setPhase('downloading');
    const off = bridge.onUpdateProgress?.((p) => setProgress(p));
    try {
      if (needsCopy(info) && pipelineRef.current) {
        setError(BUSY_MESSAGE);
        setPhase('error');
        return;
      }
      let result = await bridge.updateInstall();
      if (result?.needsExport) {
        try {
          if (pipelineRef.current) throw new Error(BUSY_MESSAGE);
          setProgress({ pct: 0, received: 0, total: 0 });
          setPhase('copying');
          // L'editor salva con un piccolo ritardo: si aspetta che abbia finito.
          await new Promise((resolve) => setTimeout(resolve, 1500));
          await runDesktopExport(bridge, ({ done, total }) =>
            setProgress({ pct: total ? (done / total) * 100 : 100, received: done, total }));
        } catch (e) {
          setError(`Aggiornamento non installato: copia dei documenti non riuscita (${e.message}) Non è cambiato nulla, i documenti sono al loro posto.`);
          setPhase('error');
          return;
        }
        setPhase('downloading');
        setProgress({ pct: 100, received: 0, total: 0 });
        result = await bridge.updateInstall({ copied: true });
      }
      if (!result?.ok) {
        setError(result?.error || 'Aggiornamento non riuscito.');
        setPhase('error');
      }
    } catch (e) {
      setError('Aggiornamento non riuscito.');
      setPhase('error');
    } finally {
      off?.();
      busy.current = false;
    }
  }, [bridge, info]);

  return { pipelineBusy, supported: Boolean(bridge), info, phase, progress, error, checked, check, install };
}
