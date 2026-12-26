import './lib/tauriBridge.js';
import '@fontsource/libre-caslon-display/latin-400.css';
import '@fontsource/libre-caslon-text/latin-400.css';
import '@fontsource/libre-caslon-text/latin-400-italic.css';
import '@fontsource/libre-caslon-text/latin-700.css';
import '@fontsource/pinyon-script/latin-400.css';
import '@fontsource/libre-franklin/latin-400.css';
import '@fontsource/libre-franklin/latin-500.css';
import '@fontsource/libre-franklin/latin-600.css';
import '@fontsource/libre-franklin/latin-700.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import MigrationGate from './components/MigrationNotice.jsx';
import './index.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <MigrationGate>
      <App />
    </MigrationGate>
  </StrictMode>,
);
