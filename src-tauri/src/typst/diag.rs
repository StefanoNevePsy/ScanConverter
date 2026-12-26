//! Lettura delle diagnostiche di Typst (formato «short»).

use std::sync::LazyLock;

use regex::Regex;

static DIAGNOSTIC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i):\d+:\d+(?:-\d+:\d+)?:\s*(?:error|warning|hint):").expect("regex valida")
});
static ERROR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i):\s*error:").expect("regex valida"));
static TERMINAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]").expect("regex valida")
});

pub fn short_diagnostics(stderr: &str) -> Vec<String> {
    stderr
        .split('\n')
        .map(str::trim)
        .filter(|line| DIAGNOSTIC.is_match(line))
        .map(str::to_string)
        .collect()
}

/// La riga che meglio spiega il fallimento: il primo errore, o la prima nota.
pub fn main_error(diagnostics: &[String]) -> Option<&String> {
    diagnostics.iter().find(|line| ERROR.is_match(line)).or_else(|| diagnostics.first())
}

pub fn strip_terminal_control(value: &str) -> String {
    TERMINAL.replace_all(value, "").replace('\r', "\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filtra_le_diagnostiche() {
        let stderr = "watching x\r\nmain.typ:1:6: error: unknown variable\n  a.typ:2:1-2:4: warning: w\nrumore";
        let found = short_diagnostics(stderr);
        assert_eq!(found, ["main.typ:1:6: error: unknown variable", "a.typ:2:1-2:4: warning: w"]);
        assert!(main_error(&found).unwrap().contains("error"));
    }

    #[test]
    fn toglie_i_codici_di_terminale() {
        assert_eq!(strip_terminal_control("\x1b]0;t\x07\x1b[2J\x1b[1;32mok\x1b[0m\r"), "ok\n");
    }
}
