// What the Playwright smokes may call inside the page. Registered only when
// VITE_E2E=1 (`vite --mode e2e`, see .env.e2e), so production builds have none
// of it. Keep it tiny: prefer asserting on the DOM.
import { LocalIndex } from './services/localdb';

const hook = { LocalIndex };

export type TestHook = typeof hook;

export function installTestHook() {
  (window as Window & { __cloudNotesTest?: TestHook }).__cloudNotesTest = hook;
}
