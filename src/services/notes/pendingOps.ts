// src/services/notes/pendingOps.ts
// Storage for the offline operation queue and the temp-id → object-name map.
// Replaying the queue against the network lives in replay.ts.

import { db, CACHE_KEYS, STORE_NOTES_LIST, STORE_PENDING_OPS } from '../../utils/db';
import { isTempId } from './types';
import type { Note, PendingOp } from './types';

export interface StoredOp {
  key: string;
  value: PendingOp;
}

/** All queued ops, oldest first. */
export async function getPendingOps(): Promise<StoredOp[]> {
  const ops = await db.getAll<PendingOp>(STORE_PENDING_OPS);
  return ops.sort((a, b) => a.value.timestamp - b.value.timestamp);
}

let lastTimestamp = 0;

export async function enqueue(op: Omit<PendingOp, 'id' | 'timestamp'>): Promise<PendingOp> {
  // Strictly increasing: the timestamp is the replay order, and two ops in the
  // same millisecond would otherwise sort by their random ids.
  lastTimestamp = Math.max(Date.now(), lastTimestamp + 1);
  const full: PendingOp = { ...op, id: crypto.randomUUID(), timestamp: lastTimestamp };
  await db.set(STORE_PENDING_OPS, `${full.timestamp}-${full.id}`, full);
  return full;
}

export async function deleteOp(key: string): Promise<void> {
  await db.del(STORE_PENDING_OPS, key);
}

export async function putOp(key: string, op: PendingOp): Promise<void> {
  await db.set(STORE_PENDING_OPS, key, op);
}

/** Drops every queued op for `noteId` (e.g. a direct write superseded them). */
export async function clearOpsFor(noteId: string): Promise<void> {
  for (const { key, value } of await getPendingOps()) {
    if (value.noteId === noteId) await deleteOp(key);
  }
}

export async function hasOpsFor(noteId: string): Promise<boolean> {
  return (await getPendingOps()).some(op => op.value.noteId === noteId);
}

/** Ids that still have queued work; sync must leave these to the queue. */
export async function pendingNoteIds(): Promise<Set<string>> {
  return new Set((await getPendingOps()).map(op => op.value.noteId));
}

/** The newest queued content for a note, if any op carries one. */
export async function latestPendingNote(noteId: string): Promise<Note | undefined> {
  const ops = await getPendingOps();
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i].value;
    if (op.noteId !== noteId) continue;
    if (op.type === 'delete') return undefined;
    if (op.note) return op.note;
  }
  return undefined;
}

/** Points any queued ops at `toId` once `fromId`'s create has replayed. */
export async function retargetOps(fromId: string, toId: string): Promise<void> {
  for (const { key, value } of await getPendingOps()) {
    if (value.noteId === fromId) await putOp(key, { ...value, noteId: toId });
  }
}

// ── Temp id map ──────────────────────────────────────────────────────────────

export async function getIdRemap(): Promise<Record<string, string>> {
  try {
    return (await db.get<Record<string, string>>(STORE_NOTES_LIST, CACHE_KEYS.ID_REMAP)) || {};
  } catch {
    return {};
  }
}

export async function recordIdRemap(tempId: string, realId: string): Promise<void> {
  const map = await getIdRemap();
  map[tempId] = realId;
  await db.set(STORE_NOTES_LIST, CACHE_KEYS.ID_REMAP, map);
}

/**
 * Resolves a possibly-stale temp id to the object name it was created as.
 * Anything else (or a temp id whose create has not replayed) is returned as is.
 */
export async function resolveId(id: string): Promise<string> {
  if (!isTempId(id)) return id;
  return (await getIdRemap())[id] ?? id;
}
