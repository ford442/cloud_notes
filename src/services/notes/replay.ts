// src/services/notes/replay.ts
// Replays the offline queue against the REST API.
//
// Ops are grouped per note and collapsed into one action. A create replays
// under the note's real object name, and adoptRealId() is the only place a
// temp `offline-*` id becomes that name: content, list entry, history,
// embedding, backlinks and any still-queued ops all move with it.

import { migrateNoteId } from './cache';
import { loadNotesList } from './listing';
import { remoteCreate, remoteDelete, remoteUpdate } from './network';
import {
  deleteOp,
  getIdRemap,
  getPendingOps,
  putOp,
  recordIdRemap,
  retargetOps,
  type StoredOp,
} from './pendingOps';
import { notifyChanges, type NoteChange } from './webhook';
import { isTempId } from './types';
import type { Note, PendingOp } from './types';

const MAX_PENDING_OP_RETRIES = 5;
const INITIAL_PENDING_OP_BACKOFF_MS = 1000;
const MAX_PENDING_OP_BACKOFF_MS = 30000;

/** Fired on window when a temp id is replaced by its real object name. */
export const NOTE_ID_REMAPPED_EVENT = 'note-id-remapped';
export interface NoteIdRemappedDetail {
  from: string;
  to: string;
}

export type ReplayAction =
  | { kind: 'create'; note: Note; author: string }
  | { kind: 'update'; note: Note; author: string }
  | { kind: 'delete' }
  /** Nothing to send: the note was created and deleted without reaching the server. */
  | { kind: 'cancel' };

/** Collapses one note's queued ops (oldest first) into the single action to replay. */
export function consolidate(noteId: string, ops: PendingOp[]): ReplayAction {
  let action: ReplayAction = { kind: 'cancel' };
  for (const op of ops) {
    const author = op.author || 'User';
    if (op.type === 'create' && op.note) {
      action = { kind: 'create', note: op.note, author };
    } else if (op.type === 'update' && op.note) {
      action = { kind: action.kind === 'create' ? 'create' : 'update', note: op.note, author };
    } else if (op.type === 'delete') {
      action = action.kind === 'create' ? { kind: 'cancel' } : { kind: 'delete' };
    }
  }

  // A temp id has never reached the server, whatever its ops say: an update
  // means the note still has to be created, a delete means there is nothing to do.
  if (isTempId(noteId)) {
    if (action.kind === 'update') return { ...action, kind: 'create' };
    if (action.kind === 'delete') return { kind: 'cancel' };
  }
  return action;
}

async function adoptRealId(tempId: string, realId: string, note: Note): Promise<Note> {
  const migrated = await migrateNoteId(tempId, realId, note);
  await retargetOps(tempId, realId);
  await recordIdRemap(tempId, realId);
  window.dispatchEvent(
    new CustomEvent<NoteIdRemappedDetail>(NOTE_ID_REMAPPED_EVENT, { detail: { from: tempId, to: realId } }),
  );
  return migrated;
}

function setStatus(detail: 'Offline' | 'Syncing...' | 'Synced' | 'Failed') {
  window.dispatchEvent(new CustomEvent('sync-status', { detail }));
}

async function groupReadyOps(): Promise<{ total: number; ready: Array<[string, StoredOp[]]> }> {
  const all = await getPendingOps();
  const remap = await getIdRemap();
  const groups = new Map<string, StoredOp[]>();
  for (const op of all) {
    const id = remap[op.value.noteId] ?? op.value.noteId;
    const group = groups.get(id);
    if (group) group.push(op);
    else groups.set(id, [op]);
  }

  // A group waits until none of its ops is still backing off, so a newer op
  // can never overtake an older one for the same note.
  const now = Date.now();
  const ready = [...groups.entries()].filter(([, ops]) =>
    ops.every(o => !o.value.nextRetry || o.value.nextRetry <= now),
  );
  return { total: all.length, ready };
}

async function replayGroup(noteId: string, group: StoredOp[], changes: NoteChange[]): Promise<void> {
  const action = consolidate(noteId, group.map(o => o.value));
  try {
    if (action.kind === 'create') {
      const realId = await remoteCreate(action.note);
      const note = isTempId(noteId) ? await adoptRealId(noteId, realId, action.note) : action.note;
      changes.push({ type: 'create', noteId: realId, note, author: action.author });
    } else if (action.kind === 'update') {
      await remoteUpdate(noteId, action.note);
      changes.push({ type: 'update', noteId, note: action.note, author: action.author });
    } else if (action.kind === 'delete') {
      await remoteDelete(noteId);
      changes.push({ type: 'delete', noteId });
    }
    for (const { key } of group) await deleteOp(key);
  } catch (e) {
    console.error(`[Sync Engine] Error replaying ${action.kind} for ${noteId}`, e);
    const retries = Math.max(...group.map(o => o.value.retries || 0)) + 1;
    // A create is never dropped: it is the only copy of a local-only note.
    if (retries >= MAX_PENDING_OP_RETRIES && action.kind !== 'create') {
      console.error(`[Sync Engine] Max retries exceeded for ${noteId}. Dropping its ${group.length} op(s).`);
      for (const { key } of group) await deleteOp(key);
    } else {
      const backoff = INITIAL_PENDING_OP_BACKOFF_MS * Math.pow(2, Math.min(retries, 10));
      const nextRetry = Date.now() + Math.min(MAX_PENDING_OP_BACKOFF_MS, backoff);
      for (const { key, value } of group) await putOp(key, { ...value, retries, nextRetry });
    }
    throw e;
  }
}

let inFlight: Promise<void> | null = null;
let rerunRequested = false;

/**
 * Replays every ready queued op and reports progress through `sync-status`
 * window events. Only one replay runs at a time; a call made during a run
 * gets one more pass afterwards, so ops queued mid-run are not stranded.
 */
export function replayPendingOps(): Promise<void> {
  if (inFlight) {
    rerunRequested = true;
    return inFlight;
  }
  inFlight = (async () => {
    do {
      rerunRequested = false;
      await runReplay();
    } while (rerunRequested);
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runReplay(): Promise<void> {
  if (!navigator.onLine) {
    setStatus('Offline');
    return;
  }

  try {
    setStatus('Syncing...');
    const { total, ready } = await groupReadyOps();
    if (total === 0) {
      setStatus('Synced');
      return;
    }
    if (ready.length === 0) {
      // Ops exist but are all waiting out a backoff.
      setStatus('Failed');
      return;
    }

    console.log(`[Sync Engine] Replaying queued ops for ${ready.length} note(s)...`);
    const changes: NoteChange[] = [];
    let hasFailures = false;
    for (const [noteId, group] of ready) {
      try {
        await replayGroup(noteId, group, changes);
      } catch {
        hasFailures = true;
      }
    }

    notifyChanges(changes);
    loadNotesList(true).catch(console.warn);
    setStatus(hasFailures ? 'Failed' : 'Synced');
  } catch (e) {
    console.error('[Sync Engine] Failed to run sync queue', e);
    setStatus('Failed');
  }
}
