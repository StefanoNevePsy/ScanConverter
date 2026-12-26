import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadSettings, saveSettings } from './lib/storage.js';
import { requiredKeys, phaseConfig, ENGINE_LABELS } from './lib/phases.js';
import { fixEverywhereLike, fixWholeTypst } from './lib/typstSelectionFix.js';
import { fixTypstBullets } from './lib/bullets.js';
import { formatBytes } from './lib/files.js';
import { findBestEditorLocation } from './lib/editorScroll.js';
import { cursorSearchText } from './lib/pdfPreview.js';
import { usePipeline } from './hooks/usePipeline.js';
import { initNativeShell, onBackButton, setNativeTheme } from './lib/native.js';
import { getSharedFile, onSharedFile } from './lib/incoming.js';
import UpdateDialog from './components/UpdateDialog.jsx';
import { useAppUpdate } from './hooks/useAppUpdate.js';
import SettingsModal from './components/SettingsModal.jsx';
import Dropzone from './components/Dropzone.jsx';
import PipelineStepper from './components/PipelineStepper.jsx';
import TypstEditor from './components/TypstEditor.jsx';
import PdfPreview from './components/PdfPreview.jsx';
import RestylePanel from './components/RestylePanel.jsx';
import FigureReviewPanel from './components/FigureReviewPanel.jsx';
import PagesReviewPanel from './components/PagesReviewPanel.jsx';
import FidelityPanel from './components/FidelityPanel.jsx';
import StrictReportPanel from './components/StrictReportPanel.jsx';
import SpellPanel from './components/SpellPanel.jsx';
import OcrTextPanel from './components/OcrTextPanel.jsx';
import TranslatePanel from './components/TranslatePanel.jsx';
import SessionsList from './components/SessionsList.jsx';
import {
  IconSettings,
  IconRefresh,
  IconAlert,
  IconFile,
  IconCheck,
  IconX,
  IconArrowLeft,
  IconDownload,
  IconUpload,
  IconSun,
  IconMoon,
  IconSpinner,
} from './components/Icons.jsx';

/** Le chiavi richieste dalla configurazione sono tutte presenti. */
function hasRequiredKeys(settings) {
  const need = requiredKeys(settings);
  return Boolean((!need.nvidia || settings.nvidiaApiKey) && (!need.google || settings.googleApiKey));
}

function initialTheme() {
  try {
    const stored = localStorage.getItem('scanconverter:theme');
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    /* storage non disponibile */
  }
  // Scuro di base: l'app nasce come tipografia di notte. Il chiaro resta a un clic.
  return 'dark';
}

export default function App() {
  const [settings, setSettings] = useState(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [file, setFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [livePreview, setLivePreview] = useState(false);
  const [followCursor, setFollowCursor] = useState(false);
  const [projectNotice, setProjectNotice] = useState(null);
  const [theme, setTheme] = useState(initialTheme);

  const pipe = usePipeline(settings);
  const lastCompiledRef = useRef('');
  const previewUrlRef = useRef(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute(
      'content',
      theme === 'dark' ? '#14161c' : '#f2eee6',
    );
    try {
      localStorage.setItem('scanconverter:theme', theme);
    } catch {
      /* preferenza non persistibile */
    }
    setNativeTheme(theme);
  }, [theme]);

  // Quali chiavi servono dipende da quali motori usano le fasi che partono da
  // sole: la regola vive in phases.js, così interfaccia e pipeline non possono
  // dare risposte diverse.
  const keysReady = hasRequiredKeys(settings);

  // Anteprima locale (thumbnail) del file sorgente.
  useEffect(() => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    if (file && file.type.startsWith('image/')) {
      const url = URL.createObjectURL(file);
      previewUrlRef.current = url;
      setPreviewUrl(url);
    } else {
      previewUrlRef.current = null;
      setPreviewUrl(null);
    }
    return () => {
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    };
  }, [file]);

  const handleFile = useCallback(
    (f) => {
      setFile(f);
      if (!keysReady) {
        setSettingsOpen(true);
        return;
      }
      lastCompiledRef.current = '';
      pipe.runPipeline(f);
    },
    [keysReady, pipe],
  );

  // La traduzione sostituisce il documento nel workspace: `file` è ciò che
  // dà il nome all'intestazione e al PDF scaricato, e va seguito.
  const renameDocument = useCallback((name) => {
    setFile({ name, size: 0, type: '' });
  }, []);

  // Le lingue si scelgono dove si traduce, non nelle impostazioni: restano
  // comunque impostazioni salvate, così il documento successivo le ritrova.
  const changeLanguages = useCallback(
    (patch) => {
      setSettings((prev) => {
        const next = { ...prev, ...patch };
        saveSettings(next);
        return next;
      });
    },
    [],
  );

  const handleSaveSettings = useCallback(
    (next) => {
      saveSettings(next);
      setSettings(next);
      // Se un file era in attesa delle chiavi, avvia ora la pipeline — ma solo
      // se le chiavi effettivamente richieste dalla nuova configurazione ci sono.
      if (file && hasRequiredKeys(next) && pipe.phase === 'idle') {
        lastCompiledRef.current = '';
        pipe.runPipeline(file);
      }
    },
    [file, pipe],
  );

  // Registra il sorgente appena compilato dalla pipeline, così la live
  // preview non lo ricompila inutilmente.
  useEffect(() => {
    if (pipe.phase === 'done') lastCompiledRef.current = pipe.typstCode;
  }, [pipe.phase, pipe.typstCode]);

  // Live preview con debounce sulle modifiche manuali del codice.
  useEffect(() => {
    if (!livePreview || pipe.aiFixing || !pipe.typstCode.trim()) return;
    if (pipe.typstCode === lastCompiledRef.current) return;
    const t = setTimeout(async () => {
      // Anteprima mentre si scrive: si compila e si mostra, senza il confronto
      // testuale pagina per pagina che su un libro costa minuti. La verifica
      // torna con «Genera PDF», con il download o su richiesta.
      const ok = await pipe.recompile(pipe.typstCode, { verify: false });
      if (ok) lastCompiledRef.current = pipe.typstCode;
    }, 700);
    return () => clearTimeout(t);
  }, [livePreview, pipe.typstCode, pipe]);

  const manualCompile = useCallback(async () => {
    // Documenti già generati: i pallini LaTeX si sistemano a ogni «Genera PDF».
    const { code } = fixTypstBullets(pipe.typstCode);
    if (code !== pipe.typstCode) pipe.setTypstCode(code);
    const ok = await pipe.recompile(code);
    if (ok) lastCompiledRef.current = code;
  }, [pipe]);

  const download = useCallback(
    (mode) => {
      const base = (file?.name || 'documento').replace(/\.[^.]+$/, '');
      pipe.downloadPdf(`${base}-typst`, mode);
    },
    [pipe, file],
  );

  const startOver = useCallback(() => {
    pipe.reset();
    setFile(null);
    lastCompiledRef.current = '';
  }, [pipe]);

  // Apre/riprende una sessione salvata: l'immagine originale non serve più
  // (OCR già fatto), basta un file segnaposto per aprire il workspace.
  const openSavedSession = useCallback(
    async (meta) => {
      if (!meta) return;
      setFile({ name: meta.fileName || 'documento', size: 0, type: '' });
      lastCompiledRef.current = '';
      await pipe.openSession(meta);
    },
    [pipe],
  );

  const exportProject = useCallback(async (summary = null) => {
    setProjectNotice(null);
    try {
      const result = await pipe.exportProject(summary);
      if (!result.cancelled) {
        setProjectNotice({
          kind: 'success',
          text: `Progetto esportato: ${result.fileName} · ${result.figures} figure${result.pages ? ` · ${result.pages} pagine da riprendere` : ''}.`,
        });
      }
    } catch (error) {
      setProjectNotice({ kind: 'error', text: error.message || 'Esportazione non riuscita.' });
    }
  }, [pipe]);

  const importProject = useCallback(async (projectFile) => {
    setProjectNotice(null);
    try {
      const meta = await pipe.importProject(projectFile);
      if (meta.status === 'ocr' && !keysReady) {
        setProjectNotice({
          kind: 'success',
          text: `“${meta.fileName}” importato. Configura le chiavi API, poi riprendilo dall’elenco.`,
        });
        return;
      }
      setFile({ name: meta.fileName || 'documento', size: 0, type: '' });
      lastCompiledRef.current = '';
      await pipe.openSession(meta);
      setProjectNotice({ kind: 'success', text: `Progetto “${meta.fileName}” importato.` });
    } catch (error) {
      setProjectNotice({ kind: 'error', text: error.message || 'Importazione non riuscita.' });
    }
  }, [keysReady, pipe]);

  const hasWorkspace = file && pipe.phase !== 'idle';

  // Gestione del tasto/gesture "indietro" di Android. Un ref tiene sempre
  // aggiornata la logica senza dover ri-registrare il listener nativo.
  const backRef = useRef(() => false);
  backRef.current = () => {
    if (settingsOpen) {
      setSettingsOpen(false);
      return true;
    }
    if (hasWorkspace) {
      startOver();
      return true;
    }
    return false; // nessuno stato da chiudere: l'app può uscire
  };

  useEffect(() => {
    initNativeShell();
    const off = onBackButton(() => backRef.current());
    return off;
  }, []);

  // File condiviso verso l'app (menu Condividi / "Apri con" di Android): un
  // ref tiene aggiornato handleFile senza ri-registrare il listener nativo.
  const handleFileRef = useRef(handleFile);
  handleFileRef.current = handleFile;
  useEffect(() => {
    let alive = true;
    getSharedFile().then((f) => {
      if (alive && f) handleFileRef.current(f);
    });
    const off = onSharedFile((f) => handleFileRef.current(f));
    return () => {
      alive = false;
      off();
    };
  }, []);

  return (
    <div className="app-shell flex min-h-dvh flex-col">
      <TopBar
        pipelineBusy={isPipelineBusy(pipe)}
        keysReady={keysReady}
        onOpenSettings={() => setSettingsOpen(true)}
        onDashboard={hasWorkspace ? startOver : null}
        status={pipe.status}
        running={pipe.phase === 'running'}
        theme={theme}
        onToggleTheme={() => setTheme((value) => value === 'light' ? 'dark' : 'light')}
      />

      <main className="mx-auto flex w-full max-w-[1400px] flex-1 flex-col px-4 py-6 sm:px-6 lg:px-8">
        {!hasWorkspace ? (
          <Landing
            keysReady={keysReady}
            onFile={handleFile}
            onOpenSettings={() => setSettingsOpen(true)}
            sessions={pipe.sessions}
            onOpenSession={openSavedSession}
            onDeleteSession={pipe.deleteSavedSession}
            onExportSession={exportProject}
            onImportProject={importProject}
            projectBusy={pipe.projectBusy}
            projectNotice={projectNotice}
          />
        ) : (
          <Workspace
            settings={settings}
            file={file}
            previewUrl={previewUrl}
            pipe={pipe}
            fixTypos={settings.fixTypos}
            sourceLang={settings.sourceLang}
            targetLang={settings.targetLang}
            onLanguageChange={changeLanguages}
            onDocumentRenamed={renameDocument}
            livePreview={livePreview}
            followCursor={followCursor}
            onToggleFollow={() => setFollowCursor((v) => !v)}
            onToggleLive={() => setLivePreview((v) => !v)}
            onCompile={manualCompile}
            onDownload={download}
            onStartOver={startOver}
            onRetry={() => pipe.runPipeline(file)}
            onExportProject={() => exportProject(null)}
            projectBusy={pipe.projectBusy}
            projectNotice={projectNotice}
          />
        )}
      </main>

      <SettingsModal
        open={settingsOpen}
        initial={settings}
        onClose={() => setSettingsOpen(false)}
        onSave={handleSaveSettings}
        pipelineBusy={isPipelineBusy(pipe)}
      />
    </div>
  );
}

/* ---------------------------------------------------------------- Top bar */

/** Qualcosa sta lavorando (o aspetta una conferma) sul documento aperto. */
function isPipelineBusy(pipe) {
  return ['running', 'review', 'pages'].includes(pipe.phase) || Boolean(
    pipe.aiFixing || pipe.spellBusy || pipe.proofreadBusy || pipe.selectionAiBusy || pipe.translateBusy
    || pipe.languageRepairBusy || pipe.duplicateRepairBusy || pipe.strictCorrectionBusy
    || pipe.strictIssueBusy || pipe.projectBusy,
  );
}

function TopBar({ pipelineBusy, keysReady, onOpenSettings, onDashboard, status, running, theme, onToggleTheme }) {
  // Solo nell'app desktop: controlla all'avvio e ogni 6 ore.
  const update = useAppUpdate({ auto: true, pipelineBusy });
  const [updateOpen, setUpdateOpen] = useState(false);
  const updateReady = update.supported && update.info?.available;
  return (
    <header
      className="safe-top scan-topbar sticky top-0"
      style={{ zIndex: 'var(--z-sticky)' }}
    >
      <div className="mx-auto flex w-full max-w-[1400px] items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-3">
          {onDashboard && (
            <button
              onClick={onDashboard}
              aria-label="Torna alla home"
              title="Torna alla home"
              className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-ink"
            >
              <IconArrowLeft width={18} height={18} />
            </button>
          )}
          <BrandMark />
          <div className="leading-tight">
            <h1 className="brand-wordmark whitespace-nowrap">
              Scan<em>Converter</em>
            </h1>
            <p className="hidden text-[11px] text-muted sm:block">
              Scansione · testo · pagina
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {running && (
            <span className="hidden items-center gap-2 rounded-full border border-border bg-surface px-3 py-1.5 text-xs text-muted md:flex">
              <span className="size-1.5 animate-pulse rounded-full bg-primary" />
              Elaborazione in corso
            </span>
          )}
          {updateReady && (
            <button
              type="button"
              onClick={() => setUpdateOpen(true)}
              className="topbar-settings"
              title="È disponibile una nuova versione"
            >
              <span className="size-2 rounded-full bg-primary" aria-hidden="true" />
              <span className="whitespace-nowrap">Aggiornamento {update.info.latest}{update.info.prerelease ? ' (versione di prova)' : ''}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleTheme}
            className="topbar-icon-button"
            aria-label={theme === 'light' ? 'Attiva il tema scuro' : 'Attiva il tema chiaro'}
            title={theme === 'light' ? 'Tema scuro' : 'Tema chiaro'}
          >
            {theme === 'light' ? <IconMoon width={16} height={16} /> : <IconSun width={16} height={16} />}
          </button>
          <button
            onClick={onOpenSettings}
            className="topbar-settings"
            aria-label={`Apri impostazioni. ${keysReady ? 'Chiavi API configurate' : 'Chiavi API mancanti'}`}
          >
            <IconSettings width={16} height={16} />
            <span className="hidden sm:inline">Impostazioni</span>
            <span
              className={`size-2 rounded-full ${keysReady ? 'bg-success' : 'bg-warning'}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>
      {updateReady && updateOpen && (
        <UpdateDialog update={update} onClose={() => setUpdateOpen(false)} />
      )}
    </header>
  );
}

/* ---------------------------------------------------------------- Landing */

function Landing({
  keysReady,
  onFile,
  onOpenSettings,
  sessions,
  onOpenSession,
  onDeleteSession,
  onExportSession,
  onImportProject,
  projectBusy,
  projectNotice,
}) {
  // Chi torna ha già letto la spiegazione: quando c'è lavoro in sospeso la
  // pagina guida alla ripresa, e «riprendi» e «nuovo documento» stanno
  // affiancate come azioni di pari grado invece che impilate.
  const hasSessions = sessions?.length > 0;

  return (
    <div
      className={`mx-auto flex w-full flex-1 flex-col ${
        // Con del lavoro in sospeso la pagina si ancora in alto: centrare due
        // colonne in un viewport alto lascia il contenuto a galleggiare nel
        // vuoto. Al primo avvio, invece, il blocco è compatto e il centro regge.
        hasSessions ? 'max-w-5xl justify-start pt-4 sm:pt-8' : 'max-w-2xl justify-center py-6'
      }`}
    >
      <header className={hasSessions ? 'mb-6' : 'mb-10 text-center'}>
        <h2 className="landing-title text-balance text-ink">
          {hasSessions ? 'Riprendi o inizia un documento' : 'Ridà vita ai documenti accademici'}
        </h2>
        {!hasSessions && (
          <p className="mx-auto mt-3 max-w-xl text-pretty text-[15px] leading-relaxed text-muted">
            Carica scansioni, dispense o un libro completo. L’app estrae il testo,
            ricostruisce un sorgente Typst modificabile e compila un PDF vettoriale
            pulito — con uno stato che puoi interrompere, esportare e riprendere.
          </p>
        )}
      </header>

      {!keysReady && (
        <button
          onClick={onOpenSettings}
          className="mb-6 flex w-full items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-left transition-colors hover:bg-warning/15"
        >
          <IconAlert width={18} height={18} className="shrink-0 text-warning" />
          <span className="text-sm text-ink">
            <span className="font-medium">Configura le chiavi API</span> — servono
            NVIDIA e Google per avviare l’elaborazione.
          </span>
        </button>
      )}

      {projectNotice && <ProjectNotice notice={projectNotice} />}

      <div className="mb-5 flex items-center justify-end">
        <ProjectImportButton onImport={onImportProject} busy={projectBusy === 'import'} />
      </div>

      <div className={hasSessions ? 'grid gap-5 lg:grid-cols-[1.15fr_1fr] lg:items-start' : ''}>
        {hasSessions && (
          <SessionsList
            sessions={sessions}
            onOpen={onOpenSession}
            onDelete={onDeleteSession}
            onExport={onExportSession}
            exportBusy={projectBusy === 'export'}
          />
        )}
        <Dropzone onFile={onFile} />
      </div>

      {/* La sequenza si spiega una volta sola, a chi non ha ancora documenti:
          per gli altri è già nella barra in alto. Una riga di testo, non tre
          schede identiche che ripetono la stessa forma. */}
      {!hasSessions && (
        <p className="mt-8 text-center text-[13px] leading-relaxed text-faint">
          <span className="text-muted">OCR strutturato</span> legge titoli, note e
          tabelle · <span className="text-muted">Motore di layout</span> ricostruisce
          l’impaginazione in Typst · <span className="text-muted">Typst locale</span>{' '}
          compila e diagnostica senza server intermedi
        </p>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- Workspace */

function Workspace({
  settings,
  file,
  previewUrl,
  pipe,
  fixTypos,
  sourceLang,
  targetLang,
  onLanguageChange,
  onDocumentRenamed,
  livePreview,
  followCursor,
  onToggleFollow,
  onToggleLive,
  onCompile,
  onDownload,
  onStartOver,
  onRetry,
  onExportProject,
  projectBusy,
  projectNotice,
}) {
  const workflow = ['strict', 'scan'].includes(pipe.workflow) ? pipe.workflow : 'legacy';
  const isScan = workflow === 'scan';
  const doneCount = useMemo(
    () => Object.values(pipe.status).filter((s) => s === 'done').length,
    [pipe.status],
  );
  // Su schermi stretti le due colonne diventano schede a tutta altezza.
  const [mobileTab, setMobileTab] = useState('code'); // 'code' | 'pdf'
  const [styleHint, setStyleHint] = useState(''); // scelte di impaginazione correnti
  const [autofixMsg, setAutofixMsg] = useState(null);
  const [searchReq, setSearchReq] = useState(null); // ricerca pilotata nell'editor
  const [pdfSearchTarget, setPdfSearchTarget] = useState(null);
  const [cursorFocus, setCursorFocus] = useState(null);
  const [reviewReturnLabel, setReviewReturnLabel] = useState('');
  // Parole che l'utente ha dichiarato buone per questo controllo: escluse
  // dall'invio all'AI e dalla revisione guidata, ma non ancora messe nel
  // dizionario personale (quello è un impegno che dura oltre la sessione).
  const [spellSkip, setSpellSkip] = useState(() => new Set());
  const [spellListOpen, setSpellListOpen] = useState(false);
  const [reviewToken, setReviewToken] = useState(0); // 0 = revisione chiusa
  const reviewOriginRef = useRef(null);
  const pdfSearchRequestRef = useRef(0);

  const spellToken = pipe.spellReport?.token || 0;
  const spellSuspects = pipe.spellReport?.suspects;

  // Un controllo NUOVO apre la revisione dalla prima fermata e richiude
  // l'elenco completo. Se la revisione è già aperta il token resta quello:
  // correggere una parola non deve riportare l'utente in cima al documento.
  useEffect(() => {
    if (!spellToken) return;
    setSpellListOpen(false);
    setReviewToken((current) => current || (spellSuspects?.length ? spellToken : 0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spellToken]);

  // Chiuso il pannello si azzera tutto: le esclusioni valgono per il controllo
  // a cui si riferiscono.
  useEffect(() => {
    if (pipe.spellReport) return;
    setReviewToken(0);
    setSpellSkip((current) => (current.size ? new Set() : current));
  }, [pipe.spellReport]);

  const reviewItems = useMemo(
    () => (spellSuspects || []).filter((s) => !spellSkip.has(s.word)),
    [spellSuspects, spellSkip],
  );

  const review = useMemo(
    () => (reviewToken
      ? { token: reviewToken, label: 'Controllo ortografico', items: reviewItems }
      : null),
    [reviewToken, reviewItems],
  );

  const toggleSpellSkip = useCallback((word) => {
    setSpellSkip((current) => {
      const next = new Set(current);
      if (next.has(word)) next.delete(word);
      else next.add(word);
      return next;
    });
  }, []);

  const startSpellReview = useCallback(() => {
    setReviewToken(Date.now());
    setSpellListOpen(false);
  }, []);

  const rememberReviewOrigin = useCallback((label) => {
    const active = document.activeElement;
    reviewOriginRef.current = active instanceof HTMLElement ? active : null;
    setReviewReturnLabel(label);
  }, []);

  const returnToReviewOrigin = useCallback(() => {
    const origin = reviewOriginRef.current;
    if (!origin?.isConnected) {
      setReviewReturnLabel('');
      return;
    }
    origin.scrollIntoView({ behavior: 'smooth', block: 'center' });
    requestAnimationFrame(() => origin.focus({ preventScroll: true }));
    setReviewReturnLabel('');
  }, []);

  // L'anteprima segue il punto in cui si sta scrivendo: la posizione nel
  // sorgente dà la pagina approssimata, la riga del cursore la conferma.
  const handleCaretMove = useCallback((offset) => {
    if (!followCursor) return;
    const code = pipe.typstCode;
    if (!code) return;
    setCursorFocus({
      ratio: offset / Math.max(1, code.length),
      text: cursorSearchText(code, offset),
      id: offset,
    });
  }, [followCursor, pipe.typstCode]);

  const handleSearchMatch = useCallback(async (match) => {
    const requestId = ++pdfSearchRequestRef.current;
    const target = await pipe.previewSearchMatch(match);
    if (requestId !== pdfSearchRequestRef.current) return;
    if (match && target) {
      setPdfSearchTarget(target);
    } else {
      if (requestId === pdfSearchRequestRef.current) setPdfSearchTarget(null);
    }
  }, [pipe.previewSearchMatch]);

  const handleAutofix = useCallback(async () => {
    const { changes } = await pipe.autofix();
    const visible = changes.slice(0, 8);
    const more = changes.length > visible.length ? ` · +${changes.length - visible.length} altre` : '';
    setAutofixMsg(
      changes.length
        ? `Applicate: ${visible.join(' · ')}${more}`
        : 'Nessuna correzione automatica applicabile.',
    );
    setTimeout(() => setAutofixMsg(null), 7000);
  }, [pipe]);

  // Correzione della formattazione Typst (selezione = esempio; nulla = tutto).
  const handleFixSelection = useCallback(
    ({ mode, example, document, onProgress }) =>
      mode === 'everywhere'
        ? fixEverywhereLike({ settings, document, example })
        : fixWholeTypst({ settings, document, onProgress }),
    [settings],
  );

  const handleAiFix = useCallback(async () => {
    const res = await pipe.aiFix();
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 15000);
  }, [pipe]);

  const handleSpellFixAll = useCallback(
    async (selectedWords) => {
      const res = await pipe.spellFixAll(selectedWords);
      setAutofixMsg(res?.message || null);
      setTimeout(() => setAutofixMsg(null), 15000);
    },
    [pipe],
  );

  // Azioni della barra di revisione, una parola alla volta.
  const handleReviewFix = useCallback(
    (word) => handleSpellFixAll([word]),
    [handleSpellFixAll],
  );

  const handleReviewDictionary = useCallback(
    (word) => pipe.ignoreSpellWords([word]),
    [pipe],
  );

  const handleReviewSkip = useCallback((word) => {
    setSpellSkip((current) => new Set(current).add(word));
  }, []);

  const handleReviewExit = useCallback(() => setReviewToken(0), []);

  const handleFixSpacing = useCallback(async () => {
    const res = await pipe.fixPunctuation();
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 12000);
  }, [pipe]);

  const handleProofread = useCallback(async () => {
    const res = await pipe.proofreadAI();
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 18000);
  }, [pipe]);

  const handleScanProofread = useCallback(async () => {
    const res = await pipe.proofreadScan();
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 20000);
  }, [pipe]);

  const handleTranslate = useCallback(async () => {
    const res = await pipe.translateSession();
    // Da qui in poi il workspace mostra la traduzione: l'intestazione e il
    // nome del PDF devono seguirla, non restare sull'originale.
    if (res?.ok && res.fileName) onDocumentRenamed(res.fileName);
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 20000);
  }, [pipe, onDocumentRenamed]);

  const handleRetranslate = useCallback(async (selection) => {
    const res = await pipe.retranslatePassages(selection);
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 20000);
    return res;
  }, [pipe]);

  const handleSelectionRevision = useCallback(async (selection) => {
    const res = await pipe.reviseTextSelection(selection);
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 20000);
    return res;
  }, [pipe]);

  const handleLanguageRecheck = useCallback(() => {
    const res = pipe.recheckLanguage();
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 20000);
    return res;
  }, [pipe]);

  const handleDuplicateRecheck = useCallback(() => {
    const res = pipe.recheckDuplicates();
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 20000);
    return res;
  }, [pipe]);

  const handleRemoveDuplicates = useCallback(async (selection) => {
    const res = await pipe.removeDuplicatePassages(selection);
    setAutofixMsg(res?.message || null);
    setTimeout(() => setAutofixMsg(null), 20000);
    return res;
  }, [pipe]);

  // Clic su una parola sospetta → cerca nell'editor (e mostra la scheda codice).
  const locateWord = useCallback((suspect) => {
    rememberReviewOrigin('Controllo ortografico');
    setMobileTab('code');
    setSearchReq({ query: suspect.word, wholeWord: true, id: Date.now() });
  }, [rememberReviewOrigin]);

  // Un solo comando coordina le due viste: seleziona il frammento realmente
  // presente nel Typst e passa la stessa occorrenza al layer testuale del PDF.
  const locatePassage = useCallback((item) => {
    const text = typeof item === 'string' ? item : item?.text || item?.sample || '';
    const duplicateTypes = new Set(['paragraph', 'sentence', 'fragment']);
    const returnLabel = item?.detectedLang || item?.reason
      ? 'Controllo lingua'
      : duplicateTypes.has(item?.type)
        ? 'Controllo duplicati'
        : 'Revisione del documento';
    rememberReviewOrigin(returnLabel);
    const canonicalStart = Number.isInteger(item?.start)
      ? item.start
      : Number.isInteger(item?.referenceStart)
        ? item.referenceStart
        : 0;
    const ratio = item?.sourceFormat === 'typst'
      ? canonicalStart / Math.max(1, pipe.typstCode.length)
      : canonicalStart / Math.max(1, pipe.canonicalText?.length || 1);
    const location = findBestEditorLocation(pipe.typstCode, text, ratio);
    if (!location) {
      setAutofixMsg('Il passaggio non è stato trovato nel Typst corrente: potrebbe essere già stato modificato o rimosso.');
      setTimeout(() => setAutofixMsg(null), 12000);
      return false;
    }
    setMobileTab('code');
    setSearchReq({
      query: location.query,
      occurrence: location.occurrence,
      wholeWord: false,
      id: Date.now(),
    });
    requestAnimationFrame(() => {
      document.getElementById('typst-editor-panel')?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    });
    return true;
  }, [pipe.canonicalText, pipe.typstCode, rememberReviewOrigin]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {/* Intestazione del documento: chi è, a che punto è, cosa si può fare. */}
      <section className="doc-head anim-settle" aria-label="Documento">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="size-12 shrink-0 overflow-hidden rounded-sm border border-border bg-surface-2 shadow-sm">
              {previewUrl ? (
                <img src={previewUrl} alt="" className="size-full object-cover" />
              ) : (
                <span className="grid size-full place-items-center text-faint">
                  <IconFile width={20} height={20} />
                </span>
              )}
            </div>
            <div className="min-w-0">
              <h2 className="truncate font-serif text-lg leading-tight text-ink" title={file.name}>
                {file.name}
              </h2>
              <p className="truncate text-xs text-faint">
                {formatBytes(file.size)} · {WORKFLOW_NAMES[workflow]} · {doneCount}/3 fasi
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {isScan && (
              <button
                onClick={handleScanProofread}
                disabled={pipe.proofreadBusy || pipe.phase === 'running'}
                className="button-secondary"
                title={`Rilegge refusi e accenti con ${pipe.proofModelLabel || 'il modello di rilettura'} e rifà il PDF, senza ripetere l’OCR`}
              >
                {pipe.proofreadBusy ? <IconSpinner width={15} height={15} /> : <IconRefresh width={15} height={15} />}
                {pipe.proofreadBusy ? `Rilettura ${pipe.proofreadDetail || '…'}` : 'Rileggi il testo'}
              </button>
            )}
            <button
              onClick={onExportProject}
              disabled={!!projectBusy}
              className="button-secondary"
              title="Salva sorgente, stato, figure e pagine ancora da elaborare, per riprendere più tardi"
            >
              {projectBusy === 'export' ? <IconSpinner width={15} height={15} /> : <IconDownload width={15} height={15} />}
              <span className="hidden sm:inline">Salva progetto</span>
            </button>
            <button onClick={onRetry} disabled={pipe.phase === 'running'} className="button-secondary">
              <IconRefresh width={15} height={15} />
              <span className="hidden sm:inline">{pipe.status.ocr === 'done' ? 'Rielabora' : 'Riprova'}</span>
            </button>
            <button onClick={onStartOver} className="button-quiet" aria-label="Chiudi e inizia un nuovo documento">
              <IconX width={15} height={15} />
              <span className="hidden sm:inline">Nuovo documento</span>
            </button>
          </div>
        </div>

        <div className="mt-5">
          <PipelineStepper status={pipe.status} workflow={workflow} detail={pipe.detail} />
        </div>
      </section>

      {isScan && autofixMsg && (
        <div role="status" className="anim-settle rounded-lg border border-primary/40 bg-primary-soft px-4 py-2.5 text-sm text-ink">
          {autofixMsg}
        </div>
      )}

      {/* Lettura finita ma fase 2 mai partita (app chiusa, documento riaperto,
          interruzione senza errore): senza questo avviso la pagina resta ferma
          senza dire cosa fare. «Rielabora» riparte dal testo già letto. */}
      {pipe.status.ocr === 'done' && pipe.status.format === 'pending' &&
        pipe.phase !== 'running' && !pipe.figureReview && !pipe.pageReview && !pipe.error && (
        <div role="status" className="anim-settle flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/40 bg-primary-soft px-4 py-3">
          <p className="min-w-0 text-sm text-ink">
            La lettura delle pagine è completa, ma la fase successiva non è partita.
            Il testo letto è salvato: si riprende da lì, senza rifare l’OCR.
          </p>
          {/* Un oggetto senza contenuto fa ripartire la pipeline dal testo già
              letto anche quando il file originale è ancora in memoria. */}
          <button onClick={() => pipe.runPipeline({ name: file.name })} className="button-primary">
            <IconRefresh width={15} height={15} />
            Continua
          </button>
        </div>
      )}

      {projectNotice && <ProjectNotice notice={projectNotice} />}

      {pipe.error && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-xl border border-danger/40 bg-danger-soft px-4 py-3"
        >
          <IconAlert width={18} height={18} className="mt-0.5 shrink-0 text-danger" />
          <div className="min-w-0 flex-1 text-sm">
            <div className="font-medium text-ink">La pipeline si è interrotta.</div>
            <p className="mt-0.5 text-muted">{pipe.error}</p>
          </div>
          {pipe.canResume && (
            <button
              onClick={() => pipe.resume()}
              className="inline-flex shrink-0 items-center gap-1.5 self-center rounded-lg bg-primary px-3.5 py-2 text-sm font-semibold text-primary-ink transition-colors hover:bg-primary-strong"
            >
              <IconRefresh width={15} height={15} />
              Riprendi
            </button>
          )}
        </div>
      )}

      {pipe.pageReview && (
        <PagesReviewPanel
          key={pipe.pageReview.length}
          items={pipe.pageReview}
          onConfirm={pipe.confirmPages}
          busy={pipe.phase === 'running'}
        />
      )}

      {pipe.figureReview && (
        <FigureReviewPanel
          key={pipe.figureReview.map((i) => i.path).join('|')}
          items={pipe.figureReview}
          onConfirm={pipe.confirmFigures}
        />
      )}

      <FidelityPanel warnings={pipe.fidelityWarnings} onLocate={locatePassage} />
      <StrictReportPanel
        report={pipe.strictReport}
        correctionBusy={pipe.strictCorrectionBusy}
        onReviewCorrection={pipe.reviewStrictCorrection}
        issueBusy={pipe.strictIssueBusy}
        onReviewIssue={pipe.reviewStrictIssue}
        onLocate={locatePassage}
        verificationPending={pipe.verificationPending}
        onVerify={pipe.verifyNow}
        verifying={pipe.compiling}
      />

      {pipe.proofNotice && (
        <div
          role="status"
          className="card flex min-w-0 items-start justify-between gap-3 border-warning/40 bg-warning/10 px-4 py-2.5"
        >
          <p className="min-w-0 text-xs text-ink">{pipe.proofNotice}</p>
          <button
            type="button"
            onClick={pipe.dismissProofNotice}
            aria-label="Nascondi avviso sulla rilettura"
            className="shrink-0 rounded-lg p-1 text-muted transition-colors hover:bg-surface-2 hover:text-ink"
          >
            <IconX width={14} height={14} />
          </button>
        </div>
      )}

      {pipe.spellReport && (
        <SpellPanel
          report={pipe.spellReport}
          busy={pipe.spellBusy}
          skip={spellSkip}
          onToggleSkip={toggleSpellSkip}
          expanded={spellListOpen}
          onToggleExpanded={() => setSpellListOpen((open) => !open)}
          reviewing={!!reviewToken}
          onReview={startSpellReview}
          onFixAll={handleSpellFixAll}
          onRecheck={pipe.runSpellcheck}
          onLocate={locateWord}
          onClose={pipe.closeSpellReport}
          onIgnore={pipe.ignoreSpellWords}
          onFixSpacing={handleFixSpacing}
          modelLabel={pipe.proofModelLabel}
        />
      )}

      {/* Strumenti secondari affiancati: due fisarmoniche chiuse impilate
          rubavano due righe intere allo spazio dell'editor, che è il lavoro. */}
      {pipe.rawText && (
        <div className={`workspace-tools grid gap-3 lg:items-start ${isScan ? '' : 'lg:grid-cols-2'}`}>
          {!pipe.figureReview && !isScan && (
            <RestylePanel
              onRestyle={pipe.strictReport ? null : (hint) => pipe.restyle(hint)}
              onApplyLocal={(sel) => pipe.applyLocalStyle(sel)}
              onHintChange={setStyleHint}
              initialSelection={pipe.layoutOptions}
              busy={pipe.phase === 'running'}
              disabled={pipe.phase === 'running'}
              strict={!!pipe.strictReport}
            />
          )}
          <OcrTextPanel
            text={pipe.strictReport ? pipe.canonicalText : pipe.rawText}
            styleHint={styleHint}
            fixTypos={fixTypos}
            scan={isScan}
          />
          {!isScan && <TranslatePanel
            sourceLang={sourceLang}
            targetLang={targetLang}
            onLanguageChange={onLanguageChange}
            onTranslate={handleTranslate}
            audit={pipe.languageAudit}
            onRetranslate={handleRetranslate}
            onRecheckLanguage={handleLanguageRecheck}
            repairReport={pipe.languageRepairReport}
            duplicateAudit={pipe.duplicateAudit}
            onRecheckDuplicates={handleDuplicateRecheck}
            onRemoveDuplicates={handleRemoveDuplicates}
            duplicateBusy={pipe.duplicateRepairBusy}
            duplicateDetail={pipe.duplicateRepairDetail}
            busy={pipe.translateBusy}
            detail={pipe.translateDetail}
            repairBusy={pipe.languageRepairBusy}
            repairDetail={pipe.languageRepairDetail}
            modelLabel={pipe.translationModelLabel}
            onLocate={locatePassage}
            disabled={pipe.phase === 'running'}
          />}
        </div>
      )}

      {/* Opzioni di vista e, su schermi stretti, scelta fra codice e anteprima.
          Nella scansione ricercabile non c'è codice da scrivere: solo il PDF. */}
      {!isScan && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1 rounded-md border border-border bg-surface p-1 lg:hidden">
            <TabButton active={mobileTab === 'code'} onClick={() => setMobileTab('code')}>
              Sorgente
            </TabButton>
            <TabButton active={mobileTab === 'pdf'} onClick={() => setMobileTab('pdf')}>
              Anteprima
            </TabButton>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-x-5 gap-y-2">
            <ViewToggle
              checked={followCursor}
              onChange={onToggleFollow}
              label="Segui il cursore"
              title="L’anteprima mostra la pagina in cui sta il cursore"
            />
            <ViewToggle
              checked={livePreview}
              onChange={onToggleLive}
              label="Anteprima mentre scrivi"
              title="Ricompone il PDF a ogni modifica"
            />
          </div>
        </div>
      )}

      {/* Doppia colonna: editor Typst | anteprima PDF.
          Su mobile una scheda alla volta. L'altezza segue la viewport ma è
          limitata: editor e PDF scorrono internamente invece di allungare la pagina. */}
      <div className={`flex h-[clamp(380px,70dvh,800px)] min-h-0 flex-none flex-col gap-4 ${isScan ? '' : 'lg:grid lg:grid-cols-2'}`}>
        <div className={`min-h-0 flex-1 flex-col ${!isScan && mobileTab === 'code' ? 'flex' : 'hidden'} ${isScan ? '' : 'lg:flex'}`}>
          {autofixMsg && (
            <div className="mb-2 rounded-lg border border-primary/40 bg-primary-soft px-3 py-2 text-xs text-ink">
              {autofixMsg}
            </div>
          )}
          <TypstEditor
            value={pipe.typstCode}
            onChange={pipe.setTypstCode}
            onCompile={onCompile}
            onAutofix={handleAutofix}
            onAiFix={handleAiFix}
            aiFixing={pipe.aiFixing}
            onSpellcheck={pipe.runSpellcheck}
            spellBusy={pipe.spellBusy}
            onProofread={handleProofread}
            proofreadBusy={pipe.proofreadBusy}
            proofreadDetail={pipe.proofreadDetail}
            proofModelLabel={pipe.proofModelLabel}
            onReviseSelection={pipe.strictWorkflow ? handleSelectionRevision : null}
            onFixSelection={handleFixSelection}
            fixModelLabel={`${ENGINE_LABELS[phaseConfig(settings, 'fix').engine]} · ${phaseConfig(settings, 'fix').model}`}
            selectionBusy={pipe.selectionAiBusy}
            selectionDetail={pipe.selectionAiDetail}
            translationModelLabel={pipe.translationModelLabel}
            enumMarker={pipe.layoutOptions?.enumNumbering || '1.'}
            review={review}
            reviewBusy={pipe.spellBusy}
            onReviewFix={handleReviewFix}
            onReviewDictionary={handleReviewDictionary}
            onReviewSkip={handleReviewSkip}
            onReviewExit={handleReviewExit}
            reviewReturnLabel={reviewReturnLabel}
            onReturnToReview={returnToReviewOrigin}
            searchRequest={searchReq}
            onSearchMatch={handleSearchMatch}
            onCaretMove={handleCaretMove}
            compiling={pipe.compiling}
            error={pipe.compileError}
            disabled={pipe.phase === 'running' && !pipe.typstCode}
          />
        </div>

        <div className={`min-h-0 flex-1 flex-col ${isScan || mobileTab === 'pdf' ? 'flex' : 'hidden'} lg:flex`}>
          <PdfPreview
            pdfBytes={pipe.previewPdf}
            compiling={pipe.compiling || pipe.status.compile === 'active'}
            downloading={pipe.downloading}
            onDownload={onDownload}
            searchTarget={pdfSearchTarget}
            documentKey={file.name}
            cursorFocus={followCursor ? cursorFocus : null}
          />
        </div>
      </div>
    </div>
  );
}

function ProjectImportButton({ onImport, busy }) {
  const inputRef = useRef(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".scanconverter,application/vnd.scanconverter.project+zip,application/zip"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const projectFile = event.target.files?.[0];
          event.target.value = '';
          if (projectFile) onImport(projectFile);
        }}
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        className="button-secondary"
      >
        {busy ? <span className="size-3.5 animate-spin rounded-full border border-current border-r-transparent" /> : <IconUpload width={15} height={15} />}
        {busy ? 'Importazione…' : 'Importa progetto'}
      </button>
    </>
  );
}

const WORKFLOW_NAMES = {
  legacy: 'impaginato da un modello',
  strict: 'testo ricomposto',
  scan: 'scansione ricercabile',
};

function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 40 40">
        <path d="M10 5.5h17l4 4v25H10z" />
        <path d="M27 5.5v5h4" />
        <path d="M15 14h10M15 19h11M15 24h8" />
        <path className="brand-margin" d="M12.5 5.5v29" />
      </svg>
    </span>
  );
}

function ProjectNotice({ notice }) {
  return (
    <div
      role={notice.kind === 'error' ? 'alert' : 'status'}
      className={`project-notice ${notice.kind === 'error' ? 'is-error' : 'is-success'}`}
    >
      {notice.kind === 'error' ? <IconAlert width={17} height={17} /> : <IconCheck width={17} height={17} />}
      <span>{notice.text}</span>
    </div>
  );
}

function ViewToggle({ checked, onChange, label, title }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs text-muted" title={title}>
      <span className="relative inline-flex">
        <input type="checkbox" checked={checked} onChange={onChange} className="peer sr-only" />
        <span className="h-5 w-9 rounded-full border border-border-strong transition-colors peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary peer-checked:border-primary peer-checked:bg-primary" />
        <span className="absolute left-[3px] top-[3px] size-3.5 rounded-full bg-ink transition-transform duration-200 peer-checked:translate-x-4 peer-checked:bg-primary-ink" />
      </span>
      {label}
    </label>
  );
}

function TabButton({ active, onClick, children }) {
  return (
    <button
      onClick={onClick}
      className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
        active ? 'bg-surface-2 text-ink' : 'text-muted hover:text-ink'
      }`}
    >
      {children}
    </button>
  );
}
