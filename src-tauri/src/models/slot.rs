//! Il «posto» unico dei modelli locali: in memoria ce n'è uno solo alla volta
//! (llama.cpp o Neutrino), e le preparazioni passano tutte dalla stessa coda.
//!
//! - Si cambia modello solo quando nessuno lo sta usando («prestiti»).
//! - Il processo vecchio deve essere davvero uscito prima di avviare il nuovo.
//! - Il modello «residente» (Neutrino acceso per le altre app) torna da sé
//!   quando gli altri sono fermi da un po'.
//!
//! Non sa niente di Tauri né di come si avvia un modello: si prova con un processo finto.

use super::catalog::Entry;
use super::jobs::lock;
use super::proc::ProcHandle;
use futures_util::future::{BoxFuture, FutureExt, Shared};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tokio::task::AbortHandle;
use tokio::time::Instant;

const CLOSING: &str = "L’app si sta chiudendo.";
const INTERRUPTED: &str = "Avvio interrotto.";

#[derive(Clone, Debug, PartialEq)]
pub struct Info {
    pub port: u16,
    pub endpoint: String,
}

pub type Progress = Arc<dyn Fn(serde_json::Value) + Send + Sync>;
/// Si può chiamare di nuovo: un motore può ripartire (senza scheda grafica) nello stesso avvio.
pub type OnSpawn = Box<dyn Fn(ProcHandle) + Send + Sync>;

pub trait Launcher: Send + Sync + 'static {
    /// Avvia il server e aspetta che risponda. `on_spawn` consegna subito il processo.
    fn launch(
        &self,
        entry: Arc<Entry>,
        progress: Progress,
        on_spawn: OnSpawn,
    ) -> BoxFuture<'static, Result<Info, String>>;
    fn healthy(&self, info: Info, entry: Arc<Entry>) -> BoxFuture<'static, bool>;
    /// Il modello da tenere acceso (`None` = nessuno).
    fn resident(&self) -> Option<Arc<Entry>>;
    /// Modelli da spegnere dopo un po' di inattività.
    fn stops_when_idle(&self, id: &str) -> bool;
}

#[derive(Clone, Copy)]
pub struct Timing {
    pub idle_stop: Duration,
    pub resume: Duration,
    pub retry: Duration,
    pub max_failures: u32,
    pub grace: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            idle_stop: Duration::from_secs(10 * 60),
            resume: Duration::from_secs(2 * 60),
            retry: Duration::from_secs(5),
            max_failures: 3,
            grace: Duration::from_secs(5),
        }
    }
}

#[derive(Debug)]
pub struct Snapshot {
    pub id: Option<String>,
    pub ready: bool,
    pub info: Option<Info>,
    #[cfg_attr(not(test), allow(dead_code))]
    pub leases: usize,
    pub error: String,
    pub gave_up: bool,
}

struct Current {
    serial: u64,
    entry: Arc<Entry>,
    proc: Option<ProcHandle>,
    info: Option<Info>,
}

type Gone = Shared<BoxFuture<'static, ()>>;

struct State {
    leases: HashMap<u64, String>, // gettone → proprietario
    current: Option<Current>,
    dying: Gone,
    dying_procs: Vec<ProcHandle>,
    timer: Option<AbortHandle>,
    last_used: Instant,
    failures: u32,
    last_error: String,
    next_token: u64,
    next_serial: u64,
    closed: bool,
}

struct Inner {
    state: Mutex<State>,
    queue: tokio::sync::Mutex<()>, // equa: le preparazioni restano in ordine
    released: watch::Sender<()>,
    launcher: Arc<dyn Launcher>,
    timing: Timing,
}

#[derive(Clone)]
pub struct Slot(Arc<Inner>);

impl Slot {
    pub fn new(launcher: Arc<dyn Launcher>, timing: Timing) -> Self {
        let state = State {
            leases: HashMap::new(),
            current: None,
            dying: futures_util::future::ready(()).boxed().shared(),
            dying_procs: Vec::new(),
            timer: None,
            last_used: Instant::now(),
            failures: 0,
            last_error: String::new(),
            next_token: 1,
            next_serial: 1,
            closed: false,
        };
        Slot(Arc::new(Inner {
            state: Mutex::new(state),
            queue: tokio::sync::Mutex::new(()),
            released: watch::channel(()).0,
            launcher,
            timing,
        }))
    }

    /// Mette il processo tra quelli in uscita; il futuro finisce quando sono usciti tutti.
    fn retire(&self, st: &mut State, proc: Option<ProcHandle>) -> Gone {
        if let Some(proc) = proc {
            st.dying_procs.retain(ProcHandle::alive);
            st.dying_procs.push(proc.clone());
            let grace = self.0.timing.grace;
            // In un task proprio: va avanti anche se nessuno lo aspetta.
            let task = tokio::spawn(async move { proc.stop(grace).await });
            let previous = st.dying.clone();
            st.dying = async move {
                previous.await;
                let _ = task.await;
            }
            .boxed()
            .shared();
        }
        st.dying.clone()
    }

    /// Spegne il modello in memoria (anche se in uso: eliminazione, chiusura).
    fn stop_locked(&self, st: &mut State, id: Option<&str>) -> Gone {
        match st.current.take() {
            Some(c) if id.map_or(true, |id| id == c.entry.id) => {
                st.leases.clear();
                self.0.released.send_replace(());
                self.retire(st, c.proc)
            }
            other => {
                st.current = other;
                st.dying.clone()
            }
        }
    }

    fn halt(&self, id: Option<&str>) -> Gone {
        self.stop_locked(&mut lock(&self.0.state), id)
    }

    pub async fn stop(&self, id: Option<&str>) {
        self.halt(id).await;
        self.arm();
    }

    async fn drained(&self) {
        let mut rx = self.0.released.subscribe();
        while !lock(&self.0.state).leases.is_empty() {
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    fn on_exit(&self, serial: u64) {
        {
            let mut st = lock(&self.0.state);
            // Voluto, o ancora in avvio: ci pensa chi l'ha chiesto.
            let ours = st
                .current
                .as_ref()
                .is_some_and(|c| c.serial == serial && c.info.is_some());
            if !ours {
                return;
            }
            let gone = st.current.take();
            st.leases.clear();
            self.0.released.send_replace(());
            if let (Some(keep), Some(gone)) = (self.0.launcher.resident(), gone) {
                if keep.id == gone.entry.id {
                    st.failures += 1;
                    st.last_error = "Il server si è fermato da solo.".into();
                }
            }
        }
        self.arm();
    }

    /// Ritorna il numero di serie e i dati del modello ora in memoria.
    async fn start(&self, entry: &Arc<Entry>, progress: Progress) -> Result<(u64, Info), String> {
        let running = {
            let st = lock(&self.0.state);
            st.current.as_ref().and_then(|c| {
                let alive = c.proc.as_ref().is_some_and(ProcHandle::alive);
                let info = c.info.clone().filter(|_| c.entry.id == entry.id && alive);
                info.map(|i| (c.serial, i, !st.leases.is_empty()))
            })
        };
        if let Some((serial, info, leased)) = running {
            // In uso: non si tocca, anche se ora è troppo occupato per rispondere.
            if leased || self.0.launcher.healthy(info.clone(), entry.clone()).await {
                let still = lock(&self.0.state)
                    .current
                    .as_ref()
                    .is_some_and(|c| c.serial == serial);
                if still {
                    return Ok((serial, info));
                }
            }
        }
        self.halt(None).await;
        let serial = {
            let mut st = lock(&self.0.state);
            if st.closed {
                return Err(CLOSING.into());
            }
            let serial = st.next_serial;
            st.next_serial += 1;
            st.current = Some(Current {
                serial,
                entry: entry.clone(),
                proc: None,
                info: None,
            });
            serial
        };
        let me = self.clone();
        let on_spawn: OnSpawn = Box::new(move |proc: ProcHandle| {
            let me = me.clone();
            let mut st = lock(&me.0.state);
            match st.current.as_mut().filter(|c| c.serial == serial) {
                Some(c) => c.proc = Some(proc.clone()),
                None => {
                    // Fermato mentre partiva.
                    proc.signal(libc::SIGKILL);
                    drop(me.retire(&mut st, Some(proc)));
                    return;
                }
            }
            drop(st);
            tokio::spawn(async move {
                proc.wait().await;
                me.on_exit(serial);
            });
        });
        match self
            .0
            .launcher
            .launch(entry.clone(), progress, on_spawn)
            .await
        {
            Ok(info) => {
                let exited = {
                    let mut st = lock(&self.0.state);
                    let Some(c) = st.current.as_mut().filter(|c| c.serial == serial) else {
                        return Err(INTERRUPTED.into());
                    };
                    c.info = Some(info.clone());
                    c.proc.as_ref().is_some_and(|p| !p.alive())
                };
                // Uscito prima che si sapesse pronto: chi sorvegliava l'ha ignorato.
                if exited {
                    self.on_exit(serial);
                }
                Ok((serial, info))
            }
            Err(e) => {
                let gone = {
                    let mut st = lock(&self.0.state);
                    let ours = st.current.as_ref().is_some_and(|c| c.serial == serial);
                    ours.then(|| self.stop_locked(&mut st, None))
                };
                if let Some(gone) = gone {
                    gone.await;
                }
                Err(e)
            }
        }
    }

    /// Porta in memoria un modello. Con `owner` lo prende in prestito: finché non
    /// si chiama `release` nessuno lo spegne. `stale` = chi l'ha chiesto non c'è più.
    pub async fn ensure<P>(
        &self,
        entry: Arc<Entry>,
        progress: Progress,
        owner: Option<String>,
        prepare: P,
        stale: impl Fn() -> bool,
    ) -> Result<(Info, Option<u64>), String>
    where
        P: Future<Output = Result<(), String>>,
    {
        let _turn = self.0.queue.lock().await;
        prepare.await?;
        let other = lock(&self.0.state)
            .current
            .as_ref()
            .map_or(true, |c| c.entry.id != entry.id);
        if other {
            self.drained().await;
        }
        let (serial, info) = self.start(&entry, progress).await?;
        let lease = {
            let mut st = lock(&self.0.state);
            if st.current.as_ref().map_or(true, |c| c.serial != serial) {
                return Err(INTERRUPTED.into());
            }
            // `stale` si valuta sotto il lucchetto: un ricaricamento non può infilarsi qui.
            let lease = owner.filter(|_| !stale()).map(|owner| {
                let token = st.next_token;
                st.next_token += 1;
                st.leases.insert(token, owner);
                token
            });
            st.last_used = Instant::now();
            if self.0.launcher.resident().is_some_and(|r| r.id == entry.id) {
                st.failures = 0;
                st.last_error.clear();
            }
            lease
        };
        self.arm();
        Ok((info, lease))
    }

    pub fn release(&self, lease: u64) {
        {
            let mut st = lock(&self.0.state);
            if st.leases.remove(&lease).is_none() {
                return;
            }
            st.last_used = Instant::now();
        }
        self.0.released.send_replace(());
        self.arm();
    }

    pub fn release_owner(&self, owner: &str) {
        let tokens: Vec<u64> = {
            let st = lock(&self.0.state);
            st.leases
                .iter()
                .filter(|(_, o)| *o == owner)
                .map(|(t, _)| *t)
                .collect()
        };
        for token in tokens {
            self.release(token);
        }
    }

    /// Rimette al suo posto il residente, o programma lo spegnimento per inattività.
    fn arm(&self) {
        let mut st = lock(&self.0.state);
        if let Some(timer) = st.timer.take() {
            timer.abort();
        }
        if st.closed || !st.leases.is_empty() {
            return;
        }
        let timing = self.0.timing;
        let id = st.current.as_ref().map(|c| c.entry.id.clone());
        let (wait, restore) = if let Some(keep) = self.0.launcher.resident() {
            if id.as_deref() == Some(&keep.id) || st.failures >= timing.max_failures {
                return;
            }
            let wait = match id {
                Some(_) => (st.last_used + timing.resume).saturating_duration_since(Instant::now()),
                None => timing.retry * st.failures,
            };
            (wait, true)
        } else if id.is_some_and(|id| self.0.launcher.stops_when_idle(&id)) {
            let until = st.last_used + timing.idle_stop;
            (until.saturating_duration_since(Instant::now()), false)
        } else {
            return;
        };
        let me = self.clone();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            // L'azione sta in un task a parte: `arm` può annullare l'attesa, non l'azione.
            tokio::spawn(async move {
                if restore {
                    me.restore().await;
                } else {
                    me.stop_idle().await;
                }
            });
        });
        st.timer = Some(timer.abort_handle());
    }

    async fn stop_idle(&self) {
        let _turn = self.0.queue.lock().await;
        let gone = {
            let mut st = lock(&self.0.state);
            let slack = Duration::from_millis(5);
            let idle = st.leases.is_empty()
                && self.0.launcher.resident().is_none()
                && st.last_used.elapsed() + slack >= self.0.timing.idle_stop
                && st
                    .current
                    .as_ref()
                    .is_some_and(|c| self.0.launcher.stops_when_idle(&c.entry.id));
            idle.then(|| self.stop_locked(&mut st, None))
        };
        if let Some(gone) = gone {
            gone.await;
        }
    }

    async fn restore(&self) {
        {
            let _turn = self.0.queue.lock().await;
            let keep = self.0.launcher.resident().filter(|keep| {
                let st = lock(&self.0.state);
                let slack = Duration::from_millis(5);
                let busy = st.current.as_ref().is_some_and(|c| {
                    c.entry.id == keep.id || st.last_used.elapsed() + slack < self.0.timing.resume
                });
                !st.closed && st.leases.is_empty() && !busy
            });
            let Some(keep) = keep else {
                drop(_turn);
                self.arm();
                return;
            };
            let result = self.start(&keep, Arc::new(|_| {})).await;
            let mut st = lock(&self.0.state);
            match result {
                Ok(_) => {
                    st.failures = 0;
                    st.last_error.clear();
                }
                Err(e) => {
                    st.failures += 1;
                    st.last_error = e;
                }
            }
        }
        self.arm();
    }

    /// Esegue `work` tenendo il turno, solo se in memoria non c'è niente.
    pub async fn while_empty(&self, work: impl Future<Output = ()>) {
        let _turn = self.0.queue.lock().await;
        let empty = lock(&self.0.state).current.is_none();
        if empty {
            work.await;
        }
    }

    /// Dopo un cambio di impostazioni: azzera gli errori e rivaluta.
    pub fn poke(&self) {
        {
            let mut st = lock(&self.0.state);
            st.failures = 0;
            st.last_error.clear();
        }
        self.arm();
    }

    /// Chiusura: ritorna quando il server è uscito davvero.
    pub async fn shutdown(&self) {
        let gone = {
            let mut st = lock(&self.0.state);
            st.closed = true;
            if let Some(timer) = st.timer.take() {
                timer.abort();
            }
            self.stop_locked(&mut st, None)
        };
        gone.await;
    }

    /// Ultima spiaggia all'uscita del processo principale.
    pub fn kill_now(&self) {
        let st = lock(&self.0.state);
        let current = st.current.as_ref().and_then(|c| c.proc.as_ref());
        for proc in current.into_iter().chain(st.dying_procs.iter()) {
            proc.signal(libc::SIGKILL);
        }
    }

    pub fn state(&self) -> Snapshot {
        let st = lock(&self.0.state);
        let c = st.current.as_ref();
        Snapshot {
            id: c.map(|c| c.entry.id.clone()),
            ready: c.is_some_and(|c| {
                c.info.is_some() && c.proc.as_ref().is_some_and(ProcHandle::alive)
            }),
            info: c.and_then(|c| c.info.clone()),
            leases: st.leases.len(),
            error: st.last_error.clone(),
            gave_up: st.failures >= self.0.timing.max_failures,
        }
    }
}
