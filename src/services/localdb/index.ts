// src/services/localdb/index.ts
// LocalIndex: the main-thread client of the SQLite worker (localdb.worker.ts).
//
// Phase (a) of the block graph: every write to the IndexedDB note cache is
// mirrored here (src/services/notes/cache.ts calls indexNote / removeNote /
// syncList), and on start-up the worker reconciles against that cache. Phase
// (b): graph and backlinks read links from SQL. Reads resolve to null when the
// index is unavailable (no Worker/WASM/IndexedDB, init failed, or turned off
// with localStorage `cloud_notes_local_index = "off"`), and callers fall back
// to their previous code path. Writes never throw.

import type { Block } from '../../types/blocks';
import type {
  BacklinkRow,
  IndexNoteInput,
  LinkEdge,
  ListEntryInput,
  LocalDbOp,
  LocalDbOps,
  LocalDbResponse,
  LocalIndexStats,
  ReconcileResult,
  TaskRow,
} from './protocol';

export type { BacklinkRow, LinkEdge, LocalIndexStats, ReconcileResult, TaskRow } from './protocol';

const DISABLE_KEY = 'cloud_notes_local_index';
/** Writes are coalesced for this long, so a burst of saves indexes once. */
const FLUSH_DELAY_MS = 150;

let worker: Worker | null = null;
let readyPromise: Promise<boolean> | null = null;
let available = false;
let lastError: string | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

function disabledByUser(): boolean {
  try {
    return localStorage.getItem(DISABLE_KEY) === 'off';
  } catch {
    return false;
  }
}

function send<K extends LocalDbOp>(op: K, args: LocalDbOps[K]['args']): Promise<LocalDbOps[K]['result']> {
  if (!worker) return Promise.reject(new Error(lastError ?? 'Local index is not running'));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    worker!.postMessage({ seq: id, op, args });
  });
}

function shutDown(reason: string) {
  lastError = reason;
  available = false;
  worker?.terminate();
  worker = null;
  outbox.length = 0;
  for (const p of pending.values()) p.reject(new Error(reason));
  pending.clear();
}

function start(): Promise<boolean> {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    if (disabledByUser()) {
      lastError = 'turned off';
      return false;
    }
    if (typeof Worker === 'undefined' || typeof indexedDB === 'undefined' || typeof WebAssembly === 'undefined') {
      lastError = 'Worker, IndexedDB or WebAssembly is not available';
      return false;
    }
    try {
      worker = new Worker(new URL('./localdb.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (event: MessageEvent<LocalDbResponse>) => {
        const msg = event.data;
        const p = pending.get(msg.seq);
        if (!p) return;
        pending.delete(msg.seq);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error));
      };
      worker.onerror = (event) => {
        console.warn('[LocalIndex] worker error', event.message);
        shutDown(event.message || 'worker error');
      };
      const result = await send('init', {});
      available = true;
      if (result.indexed || result.removed) {
        console.info(`[LocalIndex] ready: ${result.indexed} indexed, ${result.removed} removed, ${result.unchanged} unchanged`);
      }
      return true;
    } catch (e) {
      console.warn('[LocalIndex] unavailable, using the IndexedDB fallbacks:', e);
      shutDown(e instanceof Error ? e.message : String(e));
      return false;
    }
  })();
  return readyPromise;
}

// ── Writes: an ordered outbox, coalesced per note ───────────────────────────

type OutboxEntry =
  | { op: 'indexNote'; id: string; note: IndexNoteInput }
  | { op: 'removeNote'; id: string }
  | { op: 'syncList'; entries: ListEntryInput[] };

const outbox: OutboxEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function enqueue(entry: OutboxEntry) {
  start(); // creates the worker synchronously when it can run at all
  if (!worker) return; // unsupported, turned off or failed: nothing to keep in step
  // Only the latest write for a note, and the latest list, matter; a later
  // entry replaces an earlier one and moves to the back to keep order.
  for (let i = outbox.length - 1; i >= 0; i--) {
    const e = outbox[i];
    const sameNote = 'id' in e && 'id' in entry && e.id === entry.id;
    const bothLists = e.op === 'syncList' && entry.op === 'syncList';
    if (sameNote || bothLists) outbox.splice(i, 1);
  }
  outbox.push(entry);
  flushTimer ??= setTimeout(flushNow, FLUSH_DELAY_MS);
}

function flushNow() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (!worker) {
    outbox.length = 0;
    return;
  }
  for (const entry of outbox.splice(0)) {
    const done =
      entry.op === 'indexNote'
        ? send('indexNote', { id: entry.id, note: entry.note })
        : entry.op === 'removeNote'
          ? send('removeNote', { id: entry.id })
          : send('syncList', { entries: entry.entries });
    done.catch(e => console.warn(`[LocalIndex] ${entry.op} failed`, e));
  }
}

/** Only the fields the index reads; never the whole object graph. */
function pickNote(note: IndexNoteInput): IndexNoteInput {
  return {
    title: note.title,
    content: note.content,
    subject: note.subject,
    section: note.section,
    tags: note.tags,
    updatedAt: note.updatedAt,
    lastEdited: note.lastEdited,
  };
}

// ── Reads ───────────────────────────────────────────────────────────────────

async function read<K extends LocalDbOp>(op: K, args: LocalDbOps[K]['args']): Promise<LocalDbOps[K]['result'] | null> {
  if (!(await start())) return null;
  // The worker runs operations in order, so queued writes posted now are
  // applied before this read.
  flushNow();
  try {
    return await send(op, args);
  } catch (e) {
    console.warn(`[LocalIndex] ${op} failed`, e);
    return null;
  }
}

export const LocalIndex = {
  /** Starts the worker if needed; true once SQLite is open and reconciled. */
  ready: start,
  isAvailable: () => available,
  lastError: () => lastError,

  indexNote(id: string, note: IndexNoteInput) {
    if (id) enqueue({ op: 'indexNote', id, note: pickNote(note) });
  },
  removeNote(id: string) {
    if (id) enqueue({ op: 'removeNote', id });
  },
  syncList(list: { id: string; name: string }[]) {
    enqueue({ op: 'syncList', entries: list.map(m => ({ id: m.id, name: m.name })) });
  },
  /** Posts queued writes now and waits until the worker has applied them. */
  async flush(): Promise<void> {
    await read('stats', {});
  },

  /** Resolved note-to-note edges; null means "use the fallback". */
  graphLinks: (): Promise<LinkEdge[] | null> => read('graphLinks', {}),
  /** Notes that link to `id`, by id or by [[Title]]. */
  backlinks: (id: string): Promise<BacklinkRow[] | null> => read('backlinks', { id }),
  tasks: (includeDone = false): Promise<TaskRow[] | null> => read('tasks', { includeDone }),
  noteBlocks: (id: string): Promise<Block[] | null> => read('noteBlocks', { id }),
  stats: (): Promise<LocalIndexStats | null> => read('stats', {}),
  reconcile: (): Promise<ReconcileResult | null> => read('reconcile', {}),
};
