# Local database: SQLite index and block graph

Notes are still Markdown strings. They sync to the VPS as Markdown files and export as
Markdown, and the IndexedDB key-value cache in `src/utils/db.ts` is still the local source of
truth. Next to that cache sits a **SQLite database (WASM)** that holds a structural view of
every cached note: its blocks and the links between notes. Features that used to re-parse
every note body on each render can query it instead.

```
 REST (VPS, Markdown files)
        │  read / write / sync
        ▼
 IndexedDB kv cache  ── cloud_notes_db: notes_list, notes_content, pending_ops, …
        │  every write is mirrored (src/services/notes/cache.ts)
        ▼
 LocalIndex client  ── src/services/localdb/index.ts  (main thread)
        │  postMessage, in order
        ▼
 SQLite worker      ── src/services/localdb/localdb.worker.ts
        │  wa-sqlite (Asyncify build) + IDBBatchAtomicVFS
        ▼
 IndexedDB          ── cloud-notes-sqlite  (the SQLite file, stored as pages)
```

## Pieces

| File | What it does |
|---|---|
| `src/utils/block-bridge.ts` | `markdownToBlocks` / `blocksToMarkdown` / `setTaskChecked` |
| `src/types/blocks.ts` | `Block`, `BlockType`, `BlockProps` |
| `src/services/localdb/schema.ts` | Tables, migrations (`PRAGMA user_version`) |
| `src/services/localdb/localdb.worker.ts` | Opens SQLite, indexes notes, answers queries |
| `src/services/localdb/index.ts` | `LocalIndex`: the client the app calls |
| `src/services/localdb/protocol.ts` | Message and result types |
| `src/utils/graphLinks.ts` | `extractLinks`: link targets with their kind |

## BlockBridge

`markdownToBlocks(markdown, noteId)` splits a note into blocks in document order. The structure
comes from `marked`'s lexer, which the app already uses for Markdown → HTML:

| Markdown | Block `type` | `props` |
|---|---|---|
| `# Heading` | `heading` | `level` |
| paragraph | `paragraph` | |
| `- item` / `1. item` list | `list`, with `list_item` children | `ordered`, `start` |
| `- [ ] task` / `- [x] task` | `task` (child of its `list`) | `checked` |
| nested list | `list`, child of its item | |
| fenced code | `code` | `lang` |
| `> quote` | `quote` | |
| table, `---`, HTML, `[ref]: url` | `table`, `hr`, `html`, `definition` | |

Each block owns a contiguous run of **source lines**: its `content` is the exact Markdown of
those lines, including the blank lines up to the next block but not its children's lines.
Concatenating `content` over a pre-order walk gives the note back byte for byte, so

```ts
blocksToMarkdown(markdownToBlocks(md, id)) === md   // for every string
```

holds by construction, CRLF line endings and odd indentation included. When the lexer's view
cannot be mapped back onto source lines (rare), the bridge falls back to coarser blocks (a list
without item children, or one `raw` block). It never drops text.

`text` is the block's own text without block syntax (`write tests` for `- [ ] write tests`),
and `startLine` is its 0-based line in the note, which is what line-oriented editors such as
the task dashboard need.

Block ids are UUIDs. Re-indexing a note reuses the id (and `updatedAt`) of every block whose
type and content did not change, so ids stay stable across edits to *other* blocks. An edited
block gets a new id; matching edited blocks to their old ids is future work, and is the
prerequisite for real-time collaboration (see "Yjs" below).

`setTaskChecked(blocks, blockId, checked)` edits a single task block's source;
`blocksToMarkdown` of the result is the new note. This is the block-level edit path.

## Schema (v1)

```sql
notes  (id PK, title, list_name, title_key, subject, section, tags,
        in_list, has_content, encrypted, content_hash, word_count, updated_at, indexed_at)
blocks (id PK, note_id → notes ON DELETE CASCADE, type, parent_id, position, depth,
        start_line, content, text, props JSON, checked, updated_at)
links  (from_id → notes ON DELETE CASCADE, block_id → blocks ON DELETE CASCADE,
        target, target_key, kind)            -- kind: markdown | mention | wiki
meta   (key PK, value)                       -- created_at
VIEW resolved_links (from_id, block_id, kind, target, to_id)
```

- `notes.id` is the note's id as everywhere else: the VPS object name, used verbatim, or a
  temporary `offline-<uuid>` until the queued create replays (`adoptRealId` moves the cached
  note, and the index follows the cache).
- A row exists for every note in the cached list (`in_list`) or with cached content
  (`has_content`). Only notes with content have blocks and links.
- `links.target` is the link as written. `resolved_links.to_id` resolves it at query time:
  the note whose id equals the target, else the first note whose display name matches it,
  case-insensitively (how `[[Title]]` is written). Resolving at query time means a link to a
  note that does not exist yet starts resolving as soon as that note is created.
- Encrypted notes (`ENC:v1:` vault or per-note envelopes, and the legacy `---ENCRYPTED_V1---`
  format) are stored by title only: `encrypted = 1`, no blocks, no links. The index never
  holds plaintext of a locked note.
- Schema changes go in `MIGRATIONS` in `schema.ts` as a new entry; never edit an entry
  that has shipped.

Full-text search (FTS5) is not in v1: the `wa-sqlite@1.0.0` build on npm is compiled without
it. Fuse.js stays the search engine for the command palette and search modal.

## Keeping the index in step (dual-write)

`src/services/notes/cache.ts` is the only writer of the note cache, and it mirrors each write:

| Cache write | Index call |
|---|---|
| `setCachedNote(id, note)` | `LocalIndex.indexNote(id, note)` |
| `deleteCachedNote(id)` | `LocalIndex.removeNote(id)` |
| `setCachedList(list)` | `LocalIndex.syncList(list)` |

(`vpsSync.ts` used to write `notes_content` directly; it now goes through `setCachedNote`.)

The client queues these synchronously, coalesces them for 150 ms (only the latest write per
note and the latest list matter), and posts them in order. The worker hashes the content and
skips notes whose content has not changed.

On every start the worker **reconciles**: it reads `notes_content` and the notes list straight
from IndexedDB, re-indexes notes whose hash differs, drops notes that are no longer cached,
and refreshes the list. Anything the mirror missed (a crash, another tab, an older build) is
repaired then, and deleting the `cloud-notes-sqlite` database loses nothing.

## Reads

| Feature | Reads | Fallback when the index is unavailable |
|---|---|---|
| Graph view (`GraphView.tsx`) | `LocalIndex.graphLinks()` → `resolved_links` | parse every cached body + kv backlink store (`buildGraphLinks`) |
| Linked references (`Backlinks.tsx`) | `LocalIndex.backlinks(id)` | kv `notes_backlinks` store (`BacklinkService`) |

Reads first post any queued writes; the worker runs operations in arrival order, so a read
sees every write issued before it. A read resolves to `null` when the index is unavailable,
and the caller uses its previous code path. The graph also falls back when SQL has no edges
between the listed notes. `data-link-source="sql" | "parsed"` on the graph container and
`data-source="sql" | "kv"` on the Linked References panel say which path ran.

Backlinks from SQL are a superset of the old ones: the kv store only knew `[text](id)` links,
while the index also resolves `[[Title]]` and rendered note links.

`LocalIndex.tasks()` returns open (or all) tasks with their note and line. The task dashboard
does not use it yet, because it also fetches notes that are not cached locally from the
network, which the index does not hold.

The index is unavailable when there is no `Worker`, `WebAssembly` or IndexedDB, when opening
SQLite fails, or when it is turned off with

```js
localStorage.setItem('cloud_notes_local_index', 'off') // reload to apply; removeItem to undo
```

## VFS and cross-origin isolation

The worker uses wa-sqlite's **Asyncify build with `IDBBatchAtomicVFS`**:

- the database file is stored in IndexedDB (`cloud-notes-sqlite`), so it survives reloads;
- it needs **no `SharedArrayBuffer`** and therefore no COOP/COEP headers;
- it takes Web Locks around SQLite's file locks, so two tabs can share the database safely;
- small transactions commit as one IndexedDB transaction (SQLite batch atomic writes), with
  no rollback journal.

The OPFS `AccessHandlePoolVFS` with the synchronous build would be faster, but it holds
exclusive access handles and does no locking, so a second tab would fail to open the
database. That trade-off is worth revisiting if the index grows large.

Cross-origin isolation stays **opt-in** (`VITE_CROSS_ORIGIN_ISOLATED=1 npm run dev`, see
`vite.config.ts`) for the reasons listed there: `require-corp` blocks cross-origin media,
model weights and Excalidraw assets that do not send `Cross-Origin-Resource-Policy`. The
SQLite worker works the same with or without it; this was checked in dev with the flag on
(`crossOriginIsolated === true`, graph edges from SQL, no console errors) and against the
production build without it. To host the build isolated, the static host must send
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`
on the HTML, and the cross-origin hosts must send `Cross-Origin-Resource-Policy: cross-origin`.

## Build and assets

- `wa-sqlite/dist/wa-sqlite-async.wasm` is imported with `?url`, so Vite emits it as a hashed
  asset (`dist/assets/wa-sqlite-async-*.wasm`, about 1.1 MB, 420 kB gzipped) and the worker
  passes that URL to Emscripten's `locateFile`. It is only fetched by the worker, after start-up.
- `vite.config.ts` excludes `wa-sqlite` from dependency pre-bundling (it is ESM already) and
  pre-bundles `@xenova/transformers`: Vite does not crawl workers for dependencies, and
  discovering either one late makes the dev server reload the page.
- There is no C/C++ in this repo: SQLite comes compiled from the `wa-sqlite` package.

## Debugging

In the dev server console:

```js
const { LocalIndex } = await import('/src/services/localdb/index.ts');
await LocalIndex.stats();            // vfs, sqlite version, row counts, createdAt
await LocalIndex.noteBlocks('my-note');
await LocalIndex.backlinks('my-note');
await LocalIndex.reconcile();        // force a re-check against the IndexedDB cache
```

`e2e/local-index.spec.ts` covers the bridge round trip, persistence across a reload (same
`createdAt` and block ids), the SQL-backed backlinks panel, and the graph with and without
the index.

## Yjs

Unchanged: Yjs with `y-indexeddb` (one `Y.Doc` per note, keyed by note id, in
`BlockEditor.tsx`) is the rich editor's **local undo history and draft persistence**, not a
sync channel. There is no `y-websocket`/`y-webrtc`. Realtime collaboration should only be
revisited once blocks have stable ids under edits; until then a second sync path would
compete with the REST API, the kv cache and this index as sources of truth.

## Phases

- **(a) dual-write, done.** SQLite next to the IndexedDB cache, mirrored on every write,
  reconciled on start.
- **(b) cut reads over, in progress.** Graph and backlinks read SQL. Next: the task dashboard
  (`LocalIndex.tasks()` plus a network fetch for uncached notes, with completion through
  `setTaskChecked`), then flashcards.
- **(c) remove duplicate kv indexes, not started.** Once nothing reads `notes_backlinks`, stop
  writing it (`BacklinkService`) and drop the store in a `db.ts` version bump.
