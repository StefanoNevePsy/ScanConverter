//! Installazioni e download in corso: una sola per chiave, annullabili.

use futures_util::future::{BoxFuture, FutureExt, Shared};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::watch;

pub const CANCELLED: &str = "Installazione annullata.";

/// Blocca un mutex anche se un altro filo è andato in panico.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Segnale di annullamento condiviso.
#[derive(Clone)]
pub struct Cancel(Arc<watch::Sender<bool>>);

impl Default for Cancel {
    fn default() -> Self {
        Cancel(Arc::new(watch::channel(false).0))
    }
}

impl Cancel {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }

    pub fn check(&self) -> Result<(), String> {
        if *self.0.borrow() {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }

    /// Esegue il futuro, abbandonandolo se arriva l'annullamento.
    pub async fn guard<T>(&self, fut: impl Future<Output = T>) -> Result<T, String> {
        let mut rx = self.0.subscribe();
        tokio::select! {
            biased;
            _ = rx.wait_for(|v| *v) => Err(CANCELLED.into()),
            v = fut => Ok(v),
        }
    }
}

type Job = Shared<BoxFuture<'static, Result<(), String>>>;

#[derive(Default)]
struct Inner {
    running: HashMap<String, (u64, Cancel, Job)>,
    next: u64,
    closed: bool,
}

#[derive(Clone, Default)]
pub struct Jobs(Arc<Mutex<Inner>>);

impl Jobs {
    /// Avvia il lavoro (in un task proprio), o si aggancia a quello già in corso con la stessa chiave.
    pub async fn run<F, Fut>(&self, key: &str, work: F) -> Result<(), String>
    where
        F: FnOnce(Cancel) -> Fut,
        Fut: Future<Output = Result<(), String>> + Send + 'static,
    {
        let job = {
            let mut inner = lock(&self.0);
            if inner.closed {
                return Err("L’app si sta chiudendo.".into());
            }
            match inner.running.get(key) {
                Some((_, _, job)) => job.clone(),
                None => {
                    inner.next += 1;
                    let serial = inner.next;
                    let cancel = Cancel::default();
                    let fut = work(cancel.clone());
                    let (map, name) = (self.0.clone(), key.to_string());
                    let task = tokio::spawn(async move {
                        let result = fut.await;
                        let mut inner = lock(&map);
                        if inner.running.get(&name).is_some_and(|(n, ..)| *n == serial) {
                            inner.running.remove(&name);
                        }
                        result
                    });
                    let job = async move {
                        task.await
                            .unwrap_or_else(|_| Err("Installazione interrotta.".into()))
                    }
                    .boxed()
                    .shared();
                    inner
                        .running
                        .insert(key.to_string(), (serial, cancel, job.clone()));
                    job
                }
            }
        };
        job.await
    }

    /// Il lavoro in corso con questa chiave, se c'è.
    pub fn current(&self, key: &str) -> Option<Job> {
        lock(&self.0)
            .running
            .get(key)
            .map(|(_, _, job)| job.clone())
    }

    pub async fn cancel(&self, key: &str) {
        let found = lock(&self.0)
            .running
            .get(key)
            .map(|(_, c, j)| (c.clone(), j.clone()));
        if let Some((cancel, job)) = found {
            cancel.cancel();
            let _ = job.await;
        }
    }

    pub async fn cancel_all(&self) {
        let keys: Vec<String> = lock(&self.0).running.keys().cloned().collect();
        for key in keys {
            self.cancel(&key).await;
        }
    }

    pub fn close(&self) {
        lock(&self.0).closed = true;
    }
}
