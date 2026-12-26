//! Errore dei comandi: arriva all'interfaccia come `{ message }`, la stessa
//! forma che il codice React legge dagli errori di Electron.

#[derive(Debug, Clone, serde::Serialize)]
pub struct Fail {
    pub message: String,
}

impl Fail {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into() }
    }
}

impl<E: std::error::Error> From<E> for Fail {
    fn from(error: E) -> Self {
        Self::new(error.to_string())
    }
}
