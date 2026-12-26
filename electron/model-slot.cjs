/*
  Il «posto» unico dei modelli locali: in memoria ce n'è uno solo alla volta
  (llama.cpp o Neutrino), e le preparazioni passano tutte dalla stessa coda.

  - Si cambia modello solo quando nessuno lo sta usando («prestiti»).
  - Il processo vecchio deve essere davvero uscito prima di avviare il nuovo.
  - Il modello «residente» (Neutrino acceso per le altre app) torna da sé
    quando gli altri sono fermi da un po'.

  Non sa niente di Electron né di come si avvia un modello: si prova con un
  processo finto.
*/

/** Coda seriale: le preparazioni dei modelli non si pestano i piedi. */
function createSerialQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}

const alive = (proc) => Boolean(proc?.pid) && proc.exitCode === null && !proc.signalCode;

/** SIGTERM, attesa dell'uscita vera, e dopo `graceMs` SIGKILL. */
function stopProcess(proc, graceMs = 5000) {
  if (!alive(proc)) return Promise.resolve();
  return new Promise((resolve) => {
    let soft = null;
    let hard = null;
    const done = () => {
      clearTimeout(soft);
      clearTimeout(hard);
      resolve();
    };
    proc.once('exit', done);
    soft = setTimeout(() => {
      proc.kill('SIGKILL');
      hard = setTimeout(done, graceMs);
    }, graceMs);
    proc.kill('SIGTERM');
  });
}

/**
 * @param {object} o
 * @param {(entry, progress, onSpawn:(proc)=>void) => Promise<object>} o.launch avvia il server e aspetta che risponda
 * @param {(info, entry) => Promise<boolean>} o.healthy
 * @param {() => object|null} [o.resident] modello da tenere acceso (null = nessuno)
 * @param {(id:string) => boolean} [o.stopsWhenIdle] modelli da spegnere dopo un po' di inattività
 */
function createSlot({
  launch,
  healthy,
  resident = () => null,
  stopsWhenIdle = () => false,
  idleStopMs = 10 * 60_000,
  resumeMs = 2 * 60_000,
  retryMs = 5000,
  maxFailures = 3,
  graceMs = 5000,
}) {
  const enqueue = createSerialQueue();
  const leases = new Map(); // gettone → proprietario
  let waiters = [];
  let current = null; // { id, entry, proc, info }
  let dying = Promise.resolve();
  let timer = null;
  let lastUsed = 0;
  let failures = 0;
  let lastError = '';
  let nextToken = 1;
  let closed = false;

  const drained = () => (leases.size ? new Promise((r) => waiters.push(r)) : Promise.resolve());
  const wake = () => {
    if (leases.size) return;
    const w = waiters;
    waiters = [];
    for (const r of w) r();
  };

  /** Spegne il modello in memoria (anche se in uso: eliminazione, chiusura). */
  function stop(id) {
    if (!current || (id && current.id !== id)) return dying;
    const { proc } = current;
    current = null;
    leases.clear();
    wake();
    const previous = dying;
    dying = Promise.all([previous, stopProcess(proc, graceMs)]).then(() => {});
    return dying;
  }

  function onExit(slot) {
    if (current !== slot || !slot.info) return; // voluto, o ancora in avvio
    current = null;
    leases.clear();
    wake();
    if (resident()?.id === slot.id) {
      failures += 1;
      lastError = 'Il server si è fermato da solo.';
    }
    arm();
  }

  async function start(entry, progress) {
    if (current?.id === entry.id && current.info && alive(current.proc)) {
      // In uso: non si tocca, anche se ora è troppo occupato per rispondere.
      if (leases.size || (await healthy(current.info, entry))) return current;
    }
    await stop();
    if (closed) throw new Error('L’app si sta chiudendo.');
    const slot = { id: entry.id, entry, proc: null, info: null };
    current = slot;
    try {
      slot.info = await launch(entry, progress, (proc) => {
        slot.proc = proc;
        proc.once('exit', () => onExit(slot));
        if (current !== slot) proc.kill('SIGKILL'); // fermato mentre partiva
      });
    } catch (e) {
      if (current === slot) await stop();
      throw e;
    }
    if (current !== slot) throw new Error('Avvio interrotto.');
    return slot;
  }

  /**
   * Porta in memoria un modello. Con `hold` lo prende in prestito: finché non
   * si chiama `release(lease)` nessuno lo spegne.
   */
  function ensure(entry, { progress = () => {}, owner = null, hold = false, prepare, stale = () => false } = {}) {
    return enqueue(async () => {
      await prepare?.();
      if (current?.id !== entry.id) await drained();
      const slot = await start(entry, progress);
      let lease = null;
      if (hold && !stale()) {
        lease = nextToken++;
        leases.set(lease, owner);
      }
      lastUsed = Date.now();
      if (resident()?.id === entry.id) {
        failures = 0;
        lastError = '';
      }
      arm();
      return { ...slot.info, lease };
    });
  }

  function release(lease) {
    if (!leases.delete(lease)) return;
    lastUsed = Date.now();
    wake();
    arm();
  }

  function releaseOwner(owner) {
    for (const [lease, o] of leases) if (o === owner) release(lease);
  }

  /** Rimette al suo posto il residente, o programma lo spegnimento per inattività. */
  function arm() {
    clearTimeout(timer);
    timer = null;
    if (closed || leases.size) return;
    const keep = resident();
    if (keep) {
      if (current?.id === keep.id || failures >= maxFailures) return;
      const wait = current ? lastUsed + resumeMs - Date.now() : failures * retryMs;
      timer = setTimeout(restore, Math.max(0, wait));
    } else if (current && stopsWhenIdle(current.id)) {
      const slot = current;
      timer = setTimeout(
        () => enqueue(async () => {
          if (current === slot && !leases.size && !resident() && Date.now() - lastUsed >= idleStopMs - 5) await stop();
        }),
        Math.max(0, lastUsed + idleStopMs - Date.now()),
      );
    }
    timer?.unref?.();
  }

  function restore() {
    return enqueue(async () => {
      const keep = resident();
      if (!keep || closed || leases.size || current?.id === keep.id) return;
      if (current && Date.now() - lastUsed < resumeMs - 5) return;
      try {
        await start(keep, () => {});
        failures = 0;
        lastError = '';
      } catch (e) {
        failures += 1;
        lastError = e?.message || String(e);
      }
    }).finally(arm);
  }

  return {
    ensure,
    release,
    releaseOwner,
    stop: (id) => stop(id).then(arm),
    /** Dopo un cambio di impostazioni: azzera gli errori e rivaluta. */
    poke() {
      failures = 0;
      lastError = '';
      arm();
    },
    shutdown() {
      closed = true;
      clearTimeout(timer);
      return stop();
    },
    /** Ultima spiaggia all'uscita del processo principale. */
    killNow() {
      if (alive(current?.proc)) current.proc.kill('SIGKILL');
    },
    state: () => ({
      id: current?.id || null,
      ready: Boolean(current?.info && alive(current.proc)),
      info: current?.info || null,
      leases: leases.size,
      error: lastError,
      gaveUp: failures >= maxFailures,
    }),
  };
}

module.exports = { createSlot, createSerialQueue, stopProcess, alive };
