import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DiagnosticsApp } from './DiagnosticsApp';

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Diagnostics root element was not found.');

createRoot(rootElement).render(
  <StrictMode>
    <DiagnosticsApp />
  </StrictMode>,
);
