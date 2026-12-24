import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import 'tippy.js/dist/tippy.css' // Import tippy CSS

import { SemanticService } from './services/semantic';
import { installTestHook } from './testHook';

if (import.meta.env.VITE_E2E === '1') installTestHook();

// Debug handle for the console and verification/verify_rag_chat.py.
if (import.meta.env.DEV) {
  (window as any).SemanticService = SemanticService;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
