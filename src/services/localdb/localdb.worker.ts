// src/services/localdb/localdb.worker.ts
// The local SQLite index, in its own worker so parsing and SQL never block the UI.
//
// SQLite is wa-sqlite's Asyncify build with IDBBatchAtomicVFS: the database
// file lives in IndexedDB (database `cloud-notes-sqlite`), cross-tab access is
// serialised with Web Locks, and nothing needs SharedArrayBuffer or
// cross-origin isolation. See docs/local-db.md.
//
// Operations run one at a time, in the order they arrive: the Asyncify build is
// not re-entrant, and in-order processing is what lets the client post writes
// and then a read without waiting in between.

import SQLiteAsyncESMFactory from 'wa-sqlite/dist/wa-sqlite-async.mjs';
import wasmUrl from 'wa-sqlite/dist/wa-sqlite-async.wasm?url';
import * as SQLite from 'wa-sqlite';
import { IDBBatchAtomicVFS } from 'wa-sqlite/src/examples/IDBBatchAtomicVFS.js';
import { CACHE_KEYS, db as kv, STORE_NOTES_CONTENT, STORE_NOTES_LIST } from '../../utils/db';
import { markdownToBlocks } from '../../utils/block-bridge';
import { extractLinks } from '../../utils/graphLinks';
import { detectEnvelope } from '../../utils/encryption';
import type { Block, BlockProps, BlockType } from '../../types/blocks';
import { MIGRATIONS, SCHEMA_VERSION, titleKey } from './schema';
import type {
  BacklinkRow,
  IndexNoteInput,
  LinkEdge,
  ListEntryInput,
  LocalDbOp,
  LocalDbOps,
  LocalDbRequest,
  LocalDbResponse,
  LocalIndexStats,
  ReconcileResult,
  TaskRow,
} from './protocol';

/** IndexedDB database that holds the SQLite file (also the VFS name). */
const VFS_NAME = 'cloud-notes-sqlite';
const DB_FILE = 'cloud-notes.sqlite3';

type SqlValue = string | number | null;
type Row = Record<string, SqlValue>;

let sqlite3: ReturnType<typeof SQLite.Factory>;
let dbHandle = 0;
let opening: Promise<void> | null = null;

// ── SQL helpers ──────────────────────────────────────────────────────────────

function bindable(v: unknown): SqlValue {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'string') return v;
  return String(v);
}

async function query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  const rows: T[] = [];
  for await (const stmt of sqlite3.statements(dbHandle, sql)) {
    if (params.length) sqlite3.bind_collection(stmt, params.map(bindable));
    let columns: string[] | null = null;
    while ((await sqlite3.step(stmt)) === SQLite.SQLITE_ROW) {
      columns ??= sqlite3.column_names(stmt);
      const values = sqlite3.row(stmt);
      const row: Record<string, unknown> = {};
      columns.forEach((c, i) => (row[c] = values[i]));
      rows.push(row as T);
    }
  }
  return rows;
}

/** Runs one statement once per parameter row, preparing it once. */
async function runMany(sql: string, rows: unknown[][]): Promise<void> {
  if (rows.length === 0) return;
  for await (const stmt of sqlite3.statements(dbHandle, sql)) {
    for (const params of rows) {
      await sqlite3.reset(stmt);
      sqlite3.bind_collection(stmt, params.map(bindable));
      await sqlite3.step(stmt);
    }
  }
}

let txDepth = 0;
/** BEGIN IMMEDIATE … COMMIT; nested calls join the outer transaction. */
async function transaction<T>(fn: () => Promise<T>): Promise<T> {
  if (txDepth > 0) return fn();
  txDepth++;
  await sqlite3.exec(dbHandle, 'BEGIN IMMEDIATE');
  try {
    const result = await fn();
    await sqlite3.exec(dbHandle, 'COMMIT');
    return result;
  } catch (e) {
    await sqlite3.exec(dbHandle, 'ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    txDepth--;
  }
}

// ── Open and migrate ─────────────────────────────────────────────────────────

async function open(): Promise<void> {
  const module = await SQLiteAsyncESMFactory({
    // Vite emits the .wasm as an asset; point Emscripten at its hashed URL.
    locateFile: (file: string) => (file.endsWith('.wasm') ? wasmUrl : file),
  });
  sqlite3 = SQLite.Factory(module);
  // wa-sqlite's typings for VFS.Base and SQLiteVFS disagree on xRead/xWrite; the class is a valid VFS.
  sqlite3.vfs_register(new IDBBatchAtomicVFS(VFS_NAME) as unknown as SQLiteVFS, true);
  dbHandle = await sqlite3.open_v2(
    DB_FILE,
    SQLite.SQLITE_OPEN_CREATE | SQLite.SQLITE_OPEN_READWRITE,
    VFS_NAME,
  );
  await sqlite3.exec(dbHandle, 'PRAGMA foreign_keys = ON');

  const [{ user_version: version }] = await query<{ user_version: number }>('PRAGMA user_version');
  for (let v = version; v < MIGRATIONS.length; v++) {
    await transaction(async () => {
      await sqlite3.exec(dbHandle, MIGRATIONS[v]);
      await sqlite3.exec(dbHandle, `PRAGMA user_version = ${v + 1}`);
    });
  }
  await query(`INSERT OR IGNORE INTO meta (key, value) VALUES ('created_at', ?)`, [String(Date.now())]);
}

function ensureOpen(): Promise<void> {
  opening ??= open();
  return opening;
}

// ── Writes ───────────────────────────────────────────────────────────────────

/** cyrb53: a fast 53-bit string hash; collisions only cost a skipped re-index. */
function hashContent(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${s.length.toString(36)}-${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
}

async function indexNoteTx(id: string, note: IndexNoteInput): Promise<'indexed' | 'unchanged'> {
  const content = typeof note.content === 'string' ? note.content : '';
  const title = (note.title ?? '').trim();
  const hash = hashContent(content);
  // Envelopes (per-note or vault) stay opaque: no plaintext blocks or links at rest.
  const encrypted = detectEnvelope(content) !== null;
  const words = encrypted ? 0 : content.trim().split(/\s+/).filter(Boolean).length;

  const [row] = await query<{ content_hash: string | null; list_name: string }>(
    'SELECT content_hash, list_name FROM notes WHERE id = ?',
    [id],
  );
  await query(
    `INSERT INTO notes (id, title, title_key, subject, section, tags, has_content, encrypted, word_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title, title_key = excluded.title_key, subject = excluded.subject,
       section = excluded.section, tags = excluded.tags, has_content = 1,
       encrypted = excluded.encrypted, word_count = excluded.word_count, updated_at = excluded.updated_at`,
    [
      id,
      title,
      titleKey(row?.list_name || title),
      note.subject ?? '',
      note.section ?? '',
      note.tags ?? '',
      encrypted,
      words,
      note.updatedAt ?? note.lastEdited ?? null,
    ],
  );
  if (row?.content_hash === hash) return 'unchanged';

  const previous = await query<{ id: string; type: BlockType; content: string; updated_at: number }>(
    'SELECT id, type, content, updated_at FROM blocks WHERE note_id = ?',
    [id],
  );
  await query('DELETE FROM links WHERE from_id = ?', [id]);
  await query('DELETE FROM blocks WHERE note_id = ?', [id]);

  if (!encrypted) {
    const blocks = markdownToBlocks(content, id, {
      previous: previous.map(p => ({ id: p.id, type: p.type, content: p.content, updatedAt: p.updated_at })),
    });
    await runMany(
      `INSERT INTO blocks (id, note_id, type, parent_id, position, depth, start_line, content, text, props, checked, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      blocks.map(b => [
        b.id,
        id,
        b.type,
        b.parentId,
        b.position,
        b.depth,
        b.startLine,
        b.content,
        b.text,
        JSON.stringify(b.props),
        b.type === 'task' ? !!b.props.checked : null,
        b.updatedAt,
      ]),
    );
    const linkRows: unknown[][] = [];
    for (const b of blocks) {
      for (const l of extractLinks(b.content)) linkRows.push([id, b.id, l.target, titleKey(l.target), l.kind]);
    }
    await runMany('INSERT INTO links (from_id, block_id, target, target_key, kind) VALUES (?, ?, ?, ?, ?)', linkRows);
  }

  await query('UPDATE notes SET content_hash = ?, indexed_at = ? WHERE id = ?', [hash, Date.now(), id]);
  return 'indexed';
}

async function removeNoteTx(id: string): Promise<void> {
  await query('DELETE FROM links WHERE from_id = ?', [id]);
  await query('DELETE FROM blocks WHERE note_id = ?', [id]);
  await query('DELETE FROM notes WHERE id = ? AND in_list = 0', [id]);
  await query(
    'UPDATE notes SET has_content = 0, encrypted = 0, content_hash = NULL, word_count = 0 WHERE id = ?',
    [id],
  );
}

async function syncListTx(entries: ListEntryInput[]): Promise<void> {
  const titles = new Map(
    (await query<{ id: string; title: string }>('SELECT id, title FROM notes')).map(r => [r.id, r.title]),
  );
  await query('UPDATE notes SET in_list = 0');
  await runMany(
    `INSERT INTO notes (id, list_name, title_key, in_list) VALUES (?, ?, ?, 1)
     ON CONFLICT(id) DO UPDATE SET list_name = excluded.list_name, title_key = excluded.title_key, in_list = 1`,
    entries
      .filter(e => e && typeof e.id === 'string' && e.id)
      .map(e => [e.id, e.name ?? '', titleKey(e.name || titles.get(e.id) || '')]),
  );
  await query('DELETE FROM notes WHERE in_list = 0 AND has_content = 0');
}

/**
 * Brings the index in line with the IndexedDB note cache: re-indexes notes
 * whose content changed, drops notes no longer cached, refreshes the list.
 * Runs at start-up, so the index heals from any write it missed.
 */
async function reconcile(): Promise<ReconcileResult> {
  const list = (await kv.get<{ id: string; name: string }[]>(STORE_NOTES_LIST, CACHE_KEYS.ALL_NOTES)) ?? [];
  const cached = await kv.getAll<IndexNoteInput>(STORE_NOTES_CONTENT);

  return transaction(async () => {
    const stale = new Set(
      (await query<{ id: string }>('SELECT id FROM notes WHERE has_content = 1')).map(r => r.id),
    );
    const result: ReconcileResult = { indexed: 0, removed: 0, unchanged: 0 };
    for (const { key, value } of cached) {
      if (!value || typeof value !== 'object') continue;
      const outcome = await indexNoteTx(key, value);
      result[outcome === 'indexed' ? 'indexed' : 'unchanged']++;
      stale.delete(key);
    }
    for (const id of stale) {
      await removeNoteTx(id);
      result.removed++;
    }
    await syncListTx(Array.isArray(list) ? list.map(m => ({ id: m.id, name: m.name })) : []);
    return result;
  });
}

// ── Reads ────────────────────────────────────────────────────────────────────

const DISPLAY_NAME = `COALESCE(NULLIF(n.list_name, ''), NULLIF(n.title, ''), n.id)`;

async function graphLinks(): Promise<LinkEdge[]> {
  return query<LinkEdge>(
    `SELECT DISTINCT from_id AS source, to_id AS target FROM resolved_links
     WHERE to_id IS NOT NULL AND to_id <> from_id`,
  );
}

async function backlinks(id: string): Promise<BacklinkRow[]> {
  return query<BacklinkRow>(
    `SELECT r.from_id AS sourceId, ${DISPLAY_NAME} AS sourceName
     FROM resolved_links r JOIN notes n ON n.id = r.from_id
     WHERE r.to_id = ? AND r.from_id <> ?
     GROUP BY r.from_id
     ORDER BY sourceName COLLATE NOCASE`,
    [id, id],
  );
}

async function tasks(includeDone: boolean): Promise<TaskRow[]> {
  const rows = await query<Omit<TaskRow, 'checked'> & { checked: number }>(
    `SELECT b.id AS blockId, b.note_id AS noteId, ${DISPLAY_NAME} AS noteTitle,
            b.text AS text, b.start_line AS line, b.checked AS checked
     FROM blocks b JOIN notes n ON n.id = b.note_id
     WHERE b.type = 'task' AND (b.checked = 0 OR ?)
     ORDER BY b.note_id, b.start_line`,
    [includeDone],
  );
  return rows.map(r => ({ ...r, checked: !!r.checked }));
}

async function noteBlocks(id: string): Promise<Block[]> {
  const rows = await query<{
    id: string; note_id: string; type: BlockType; parent_id: string | null; position: number; depth: number;
    start_line: number; content: string; text: string; props: string; updated_at: number;
  }>('SELECT * FROM blocks WHERE note_id = ? ORDER BY start_line, depth', [id]);
  return rows.map(r => ({
    id: r.id,
    noteId: r.note_id,
    type: r.type,
    parentId: r.parent_id,
    position: r.position,
    depth: r.depth,
    startLine: r.start_line,
    content: r.content,
    text: r.text,
    props: JSON.parse(r.props || '{}') as BlockProps,
    updatedAt: r.updated_at,
  }));
}

async function stats(): Promise<LocalIndexStats> {
  const count = async (sql: string) => Number((await query<{ c: number }>(sql))[0]?.c ?? 0);
  const [created] = await query<{ value: string }>(`SELECT value FROM meta WHERE key = 'created_at'`);
  return {
    vfs: `IDBBatchAtomicVFS (${VFS_NAME})`,
    sqliteVersion: sqlite3.libversion(),
    schemaVersion: SCHEMA_VERSION,
    crossOriginIsolated: !!(self as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated,
    notes: await count('SELECT COUNT(*) AS c FROM notes'),
    notesWithContent: await count('SELECT COUNT(*) AS c FROM notes WHERE has_content = 1'),
    blocks: await count('SELECT COUNT(*) AS c FROM blocks'),
    links: await count('SELECT COUNT(*) AS c FROM links'),
    createdAt: Number(created?.value ?? 0),
  };
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

type Handlers = { [K in LocalDbOp]: (args: LocalDbOps[K]['args']) => Promise<LocalDbOps[K]['result']> };

const handlers: Handlers = {
  init: async () => {
    await ensureOpen();
    return reconcile();
  },
  indexNote: async ({ id, note }) => {
    await transaction(() => indexNoteTx(id, note));
  },
  removeNote: async ({ id }) => {
    await transaction(() => removeNoteTx(id));
  },
  syncList: async ({ entries }) => {
    await transaction(() => syncListTx(entries));
  },
  reconcile: () => reconcile(),
  graphLinks: () => graphLinks(),
  backlinks: ({ id }) => backlinks(id),
  tasks: ({ includeDone }) => tasks(!!includeDone),
  noteBlocks: ({ id }) => noteBlocks(id),
  stats: () => stats(),
};

let chain: Promise<unknown> = Promise.resolve();

self.addEventListener('message', (event: MessageEvent<LocalDbRequest>) => {
  const { seq, op, args } = event.data;
  const handler = handlers[op] as (a: unknown) => Promise<unknown>;
  chain = chain
    .then(async () => {
      if (!handler) throw new Error(`Unknown local index op: ${String(op)}`);
      await ensureOpen();
      return handler(args);
    })
    .then(
      result => post({ seq, ok: true, result }),
      (error: unknown) => post({ seq, ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
});

function post(response: LocalDbResponse) {
  self.postMessage(response);
}
