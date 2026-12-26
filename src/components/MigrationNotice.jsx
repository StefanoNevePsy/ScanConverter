/*
  Primo avvio della nuova app: porta qui i documenti della precedente PRIMA che
  l'app legga sessioni e impostazioni (per questo avvolge <App/>).
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import { runImport } from '../lib/migration.js';

function migrationBridge() {
  const bridge = typeof window !== 'undefined' ? window.scanConverterDesktop : null;
  return bridge?.migrationStatus ? bridge : null;
}

export default function MigrationGate({ children }) {
  const bridge = migrationBridge();
  // checking | importing | error | ready
  const [state, setState] = useState(bridge ? 'checking' : 'ready');
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const running = useRef(false);

  const start = useCallback(async () => {
    if (!bridge || running.current) return;
    running.current = true;
    setError('');
    setState('checking');
    try {
      const status = await bridge.migrationStatus();
      if (status?.available && !status.done) {
        setState('importing');
        const { conflicts } = await runImport(bridge, status, setProgress);
        if (conflicts) {
          setNotice(`Documenti importati. ${conflicts} elementi esistevano già con un contenuto diverso: è rimasta la versione di questa app, e la copia di quella precedente è ancora sul disco.`);
        }
      } else if (status && !status.available && status.oldData && !status.done) {
        setNotice('Ci sono documenti nella versione precedente. Per portarli qui apri una volta quella versione (si può riscaricare da GitHub) e aggiorna da lì. Finché non lo fai restano dove sono.');
      }
      setState('ready');
    } catch (e) {
      setError(e?.message || String(e));
      setState('error');
    } finally {
      running.current = false;
    }
  }, [bridge]);

  useEffect(() => {
    start();
  }, [start]);

  if (state === 'ready') {
    return (
      <>
        {notice && (
          <div role="status" className="flex items-start justify-between gap-3 border-b border-warning/40 bg-warning/10 px-4 py-3 text-sm text-ink">
            <p>{notice}</p>
            <button type="button" className="button-secondary shrink-0" onClick={() => setNotice('')}>
              Ho capito
            </button>
          </div>
        )}
        {children}
      </>
    );
  }

  const pct = progress?.total ? Math.round((progress.done / progress.total) * 100) : 0;
  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <div className="card w-full max-w-md space-y-4 p-5">
        {state === 'error' ? (
          <>
            <h1 className="font-display text-xl text-ink">Importazione non riuscita</h1>
            <p role="alert" className="text-sm text-danger">{error}</p>
            <p className="text-xs leading-relaxed text-muted">
              La copia dei documenti della versione precedente è ancora sul disco. Puoi riprovare ora,
              oppure continuare: l’importazione verrà ritentata al prossimo avvio.
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className="button-secondary" onClick={() => setState('ready')}>
                Continua senza importare
              </button>
              <button type="button" className="button-primary" onClick={start}>Riprova</button>
            </div>
          </>
        ) : (
          <div aria-live="polite">
            <p className="text-sm text-ink">
              {state === 'checking'
                ? 'Un momento…'
                : progress?.stage === 'write' ? `Importazione dei documenti… ${pct}%` : `Controllo della copia… ${pct}%`}
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
