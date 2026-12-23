# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**cloud-notes** is a React + TypeScript Vite application — a client-side, offline-first note-taking app with a rich block-based editor (Tiptap), extensible plugin architecture, client-side AI features (via Web Worker), a local SQLite (WASM) index of blocks and links, and bidirectional sync with a VPS backend. It supports multiple editing modes (rich editor, graph view, canvas, flashcards, task lists), music library management, and optional AES-GCM encryption.

## Development Commands

```bash
npm run dev           # Start dev server (Vite HMR enabled)
npm run build         # Typecheck src/ (and its tests), vite.config.ts and e2e/, then Vite production build
npm run lint          # Run ESLint on all TS/TSX files
npm run preview       # Preview production build locally
npm run test:unit     # Vitest unit and property tests (src/**/*.test.ts)
npm test              # Playwright smoke suite (starts the dev server itself)
npm run test:ui       # Playwright interactive UI mode
npm run index-mods    # Index mods (runs Python script in sibling contabo_storage_manager)
```

To run a single file/glob through linting:
```bash
npx eslint src/components/MyComponent.tsx
```

## Architecture Overview

### Core Layers

1. **App.tsx** — Root component; manages global state (notes list, selected note, editor mode, dialogs, theme). Lazy-loads heavy components (GraphView, CanvasEditor, etc.) via React.lazy().

2. **Services** — Core application logic:
   - `api.ts` (StorageService) — Thin facade over `services/notes/`: `network.ts` (REST
     client, the single source of truth), `webhook.ts` (signed fire-and-forget change
     notifications, never a write path), `cache.ts` (IndexedDB), `pendingOps.ts` + `replay.ts`
     (offline queue), `listing.ts` (notes list), `repository.ts` (reads/optimistic writes),
     `vpsSync.ts` (`syncWithVps`), `conflicts.ts` (resolve/defer divergent notes that sync
     reports in `SyncResult.conflictDetails`; `ConflictDialog.tsx` is the UI, `utils/merge.ts` the hunks). See `storage-migration.md` for the contract.
   - `localdb/` (`LocalIndex`) — SQLite via `wa-sqlite` in `localdb.worker.ts`, stored in IndexedDB
     by `IDBBatchAtomicVFS` (no SharedArrayBuffer needed). Tables `notes`, `blocks`, `links` plus the
     `resolved_links` view. A derived index: `notes/cache.ts` mirrors every cache write into it and
     it reconciles against the IndexedDB cache on start. Graph view and Linked References read it,
     falling back to parsing when it is unavailable. See `docs/local-db.md`.
   - `ai.ts` / `ai.worker.ts` — Client-side AI via `@xenova/transformers` (summarization, tagging, embeddings, transcription) in a Web Worker
   - `semantic.ts` — Semantic search indexing
   - `plugin.ts` (PluginRegistry) — Plugin registration and lifecycle management
   - `presetsAPI.ts` — Preset management

3. **Components** — React UI:
   - `Sidebar.tsx` — Note navigation / list
   - `BlockEditor.tsx` — Rich Tiptap editor with slash commands
   - `Editor.tsx` — Simple plain-text editor fallback
   - Multiple specialized views: GraphView, CanvasEditor, FlashcardView, TaskView, MusicLibraryView, PlaylistView, etc.
   - Modal/dialog components: CommandPalette, SearchModal, SettingsModal, HistoryModal, Backlinks, RelatedNotes, Toast, Dialog

4. **Plugins** — Extensible plugin system (PluginRegistry):
   - Built-in plugins in `src/plugins/core.tsx` (aggregates AI, canvas, daily notes, flashcards, focus mode, E2E, music, readwise, tasks, templates, voice, cluster plugins)
   - Each plugin registers commands, event handlers, and UI extensions
   - Plugins communicate via PluginRegistry callbacks

5. **Utils** — Shared utilities:
   - `db.ts` — IndexedDB wrapper with note storage/retrieval
   - `encryption.ts` — the only AES-GCM/PBKDF2 implementation: one `ENC:v1:` envelope, vault
     (Settings key) and per-note (palette passphrase) keying; still reads legacy
     `---ENCRYPTED_V1---` notes. See `docs/encryption.md`.
   - `serialization.ts` — Markdown ↔ HTML conversion (Turndown + marked)
   - `metadata.ts` — Pack/unpack note metadata into description strings
   - `block-bridge.ts` — Markdown ↔ blocks (`markdownToBlocks`/`blocksToMarkdown`), lossless by
     construction: blocks own exact source lines. Types in `src/types/blocks.ts`.
   - `graphLinks.ts` — `extractLinks` (target + kind) and the parse-everything graph fallback
   - `backlinks.ts` — Wiki-link parsing and backlink resolution
   - `media.ts` — Image processing (WebP conversion)
   - `keywords.ts` — Keyword extraction

### Key Patterns

**State Management**: React hooks only (`useState`, `useRef`, `useEffect`). No Redux/Zustand. Global state lives in App.tsx and is passed down or accessed via context (e.g., ToastProvider, PluginRegistry).

**Async Operations**: Prefer async/await. Pending operations (create/update/delete) are queued in StorageService and replayed when the network returns.

**Error Handling**: Use toast notifications for user-facing errors (`useToast().addToast()`). Log to console for debugging.

**Component Code Splitting**: Heavy views (GraphView, CanvasEditor, FlashcardView, etc.) are lazy-loaded at the route level in App.tsx. Use React.lazy() and Suspense.

**Data Types**: Core types (Note, CloudItemMeta) live in `src/services/notes/types.ts` and are re-exported from `src/services/api.ts`; import them from `api.ts`. Keep type definitions close to where they're used; avoid type-only imports for widely-reused types.

**Editor Integration**: Tiptap extensions live in `src/components/editor/` and are configured in BlockEditor.tsx. Extensions use ProseMirror plugins for custom behavior (slash commands, suggestions, etc.).

**Offline Sync**: StorageService maintains a local note cache in IndexedDB and queues mutations. On network reconnect, the queue is replayed. See `src/services/notes/`.

**Local data model**: Markdown strings are the sync/export format and the IndexedDB kv cache is
the local source of truth. The SQLite index (`src/services/localdb/`) is derived from it — never
write to SQLite except through `notes/cache.ts`, and keep any new reader's fallback for when
`LocalIndex` returns `null`. Schema changes are new entries in `localdb/schema.ts` `MIGRATIONS`.
FTS5 is not compiled into `wa-sqlite@1.0.0`; Fuse.js remains the search engine.

**Note identity**: a note's id is its VPS object name, used verbatim (never re-slugified). Temporary `offline-<uuid>` ids exist only until the queued create replays; `adoptRealId` in `notes/replay.ts` is the only place they are mapped, and it fires a `note-id-remapped` window event. Never match notes by title or filename heuristics.

## Build & Runtime Notes

- **Vite config**: `base: './'` for relative asset paths (works in any deployment folder).
- **React Fast Refresh**: Enabled via `@vitejs/plugin-react`.
- **Tailwind CSS v4**: Compiled via `@tailwindcss/vite` plugin.
- **Transformers.js**: Runs in a Web Worker (`ai.worker.ts`) to avoid blocking the UI.
- **ESLint**: Relaxed rules (no unused vars, no explicit any checks, relaxed React Hooks rules) to allow rapid development. See `eslint.config.js`.
- **Cross-origin isolation**: COOP/COEP headers are wired into `vite.config.ts` but are off
  by default, because `require-corp` blocks cross-origin subresources this app does not
  control (VPS media URLs, the public GCS bucket, Hugging Face model weights, Excalidraw
  assets). Opt in for local WASM measurement with `VITE_CROSS_ORIGIN_ISOLATED=1 npm run dev`;
  the default single-threaded WASM path is the fallback. The SQLite worker works either way
  (its VFS needs no SharedArrayBuffer).
- **WASM assets**: `wa-sqlite-async.wasm` is imported with `?url` and emitted as a hashed asset.
  `optimizeDeps` excludes `wa-sqlite` and pre-bundles `@xenova/transformers`, because Vite does
  not crawl workers and a late-discovered dependency reloads the dev page. No C/C++/CMake here.

## Testing & Verification

Two suites: Vitest for logic, Playwright for the app.

**Unit tests** (`npm run test:unit`) live beside the code as `src/**/*.test.ts` and run in
Node (configured in `vite.config.ts`, typechecked by `tsconfig.test.json`). They cover
BlockBridge (fast-check properties: byte-for-byte round trip, id reuse, `setTaskChecked`),
merge hunks, both encryption envelopes, metadata, serialization, link extraction, `slugify`,
the offline replay queue (on `fake-indexeddb`) and the SQLite `MIGRATIONS` / `resolved_links`
view (wa-sqlite's synchronous build, in memory). Put pure logic tests here, not in `e2e/`.

**Smokes** (`npm test`) run from `e2e/`:

- On a fresh machine, install the browser once with
  `npx playwright install --with-deps chromium`. CI already does this in
  `.github/workflows/ci.yml`.
- `e2e/local-index.spec.ts` — 3 smokes for the local SQLite index: blocks/links persisting
  across a reload, Linked References from SQL (`[[Title]]`), and graph edges from SQL vs. the
  parsing fallback (`cloud_notes_local_index = "off"`).
- `e2e/smoke.spec.ts` — 24 smokes: app shell + rich editor mount, note list from the VPS,
  create/save a note, command palette (`Cmd/Ctrl+K`), sync success toast, sync failure
  toast, AES-GCM encrypt/decrypt round trip, palette per-note Encrypt/Decrypt, legacy
  `---ENCRYPTED_V1---` note decrypt, effects media panel, RAG chat (`Cmd/Ctrl+J`),
  graph view, offline create → reconnect without duplicates, writes to the exact object
  name, a queued delete surviving Sync with VPS, the sync conflict merge dialog (merge and dismiss),
  graph edges from note-body links, toolbar Flashcards/Library buttons, the Simple editor formatting toolbar, display titles
  surviving a reload, and an unsaved draft not outliving a reload.
- `e2e/fixtures.ts` — mocks the VPS notes host and the Google Cloud Storage JSON API so the
  suite is hermetic (`backend.failWith` / `backend.failRequest` inject server errors): no credentials, no outbound network. **Keep new smokes that way** —
  extend the mocks rather than reaching for the real services.
- Playwright's `webServer` boots Vite, so no second terminal is needed. Run a single smoke
  with `npx playwright test -g "command palette"`, or run everything against a production
  build with `E2E_USE_PREVIEW=1 E2E_PORT=4173 npm test` (it builds into `dist-e2e/` first;
  `E2E_SKIP_BUILD=1` reuses it).
- Never `import('/src/...')` from a page: a build has no source URLs. Assert on the DOM, or
  extend the small hook in `src/testHook.ts`. It is registered only in Vite's `e2e` mode
  (`.env.e2e` sets `VITE_E2E=1`), which both Playwright modes use, so a server you started
  yourself for `npm test` to reuse needs `npm run dev -- --mode e2e`.
- If every smoke fails with "Playwright was just installed or updated", the installed
  Chromium does not match the pinned Playwright. Point at the one you have:
  `PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chromium npm test`.

`verification/verify_rag_chat.py` is a standalone Python/Playwright script for the RAG chat
flow and needs `npm run dev` running. Prefer adding TypeScript smokes under `e2e/`.

CI (`.github/workflows/ci.yml`) runs lint, unit tests and build on every pull request, then
the smokes twice: against the dev server and against the `dist-e2e` artifact.

## Type Safety

- TypeScript 5.9 with strict mode (check `tsconfig.app.json`).
- No strict null checks in some files (intentional for flexibility).
- `@typescript-eslint` for linting; some rules are disabled (see eslint.config.js).

## Git & Collaboration

- Yjs + `y-indexeddb` is the rich editor's local undo history and draft persistence (one
  `Y.Doc` per note in `BlockEditor.tsx`), not a sync channel. Do not add `y-websocket`/`y-webrtc`
  until blocks keep stable ids under edits (see `docs/local-db.md`).
- Pending operations in StorageService enable offline-first UX.

## Adding New Features

1. **New UI View**: Create a component in `src/components/`, lazy-load it in App.tsx, add a mode case in `editorMode`.
2. **New Service**: Add to `src/services/` and expose via App context or PluginRegistry.
3. **New Plugin**: Create in `src/plugins/`, register in `CorePlugins` or manually in App.tsx. Implement command/event handlers via PluginRegistry.
4. **Storage**: Use `StorageService.getInstance()` to read/write notes. Mutations are automatically queued and synced.
5. **Styling**: Use Tailwind classes. Add custom CSS in component files (scoped CSS-in-JS or .css files alongside components).

## Deployment

`npm run build` emits a static `dist/` (`base: './'`, so it works from any subdirectory).
`scripts/deploy.sh` builds and rsyncs it over SSH, reading everything from the environment:

```bash
DEPLOY_HOST=your.host DEPLOY_USER=deploy DEPLOY_PATH=/var/www/notes ./scripts/deploy.sh
```

Optional: `DEPLOY_PORT`, `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`, `DEPLOY_SKIP_BUILD`,
`DEPLOY_DRY_RUN`. The sync uses `--delete`, so do a `DEPLOY_DRY_RUN=1` pass first.
`.github/workflows/deploy.yml` runs the same script on `workflow_dispatch` with repository
secrets. **Never commit deployment credentials.**

## Known Limitations & TODOs

- No component tests; the UI is covered by the Playwright smokes plus manual testing.
- React Compiler is not enabled (impacts build performance).
- Relaxed ESLint rules; future refactor may tighten type checking.
- Several bundle chunks exceed 500 kB; `vite build` warns about this.
- Web Worker AI has latency; long operations may block briefly.
