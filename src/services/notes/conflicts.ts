// src/services/notes/conflicts.ts
// Divergent edits found by "Sync with VPS". Sync no longer resolves these by
// itself: it leaves the local note untouched and reports a SyncConflict, which
// the conflict dialog resolves with keep-local, keep-remote or a merged body.
// Dismissing the dialog falls back to the old safety net: fork the local copy
// as `<id>-conflict-<ts>` and take the server's version.

import { db, STORE_HISTORY } from '../../utils/db';
import { getCachedNote, noteToMeta, saveToHistory, setCachedNote, upsertListEntry } from './cache';
import { notesRest } from './network';
import { resolveAndSaveNote } from './vpsSync';
import type { Note, SyncConflict } from './types';

/** Best-effort common ancestor: the newest history snapshot at or before the last sync. */
export async function findBaseContent(id: string, lastSyncedAt: number | undefined): Promise<string | undefined> {
  if (!lastSyncedAt) return undefined;
  try {
    const history = (await db.get<{ timestamp: number; content: string }[]>(STORE_HISTORY, id)) || [];
    const candidates = history.filter(h => h.timestamp <= lastSyncedAt);
    return candidates.length ? candidates[candidates.length - 1].content : undefined;
  } catch {
    return undefined;
  }
}

async function commit(conflict: SyncConflict, content: string, push: boolean): Promise<Note> {
  const local = (await getCachedNote(conflict.id)) ?? ({ id: conflict.id, title: conflict.title } as Note);
  if (local.content !== content) await saveToHistory(conflict.id, local, 'Conflict resolution');

  let updatedAt = conflict.remoteUpdatedAt;
  if (push) {
    const res = await notesRest.write(conflict.id, content, local.title || conflict.title);
    updatedAt = res?.updated_at || new Date().toISOString();
  }
  const note: Note = {
    ...local,
    id: conflict.id,
    content,
    updatedAt,
    lastSyncedAt: new Date(updatedAt).getTime() || Date.now(),
  };
  await setCachedNote(conflict.id, note);
  await upsertListEntry(noteToMeta(conflict.id, note, note.subject || 'User', updatedAt));
  return note;
}

export type ConflictChoice =
  | { kind: 'local' }
  | { kind: 'remote' }
  | { kind: 'merge'; content: string };

export async function resolveConflict(conflict: SyncConflict, choice: ConflictChoice): Promise<Note> {
  switch (choice.kind) {
    case 'remote':
      return commit(conflict, conflict.remoteContent, false);
    case 'local':
      return commit(conflict, conflict.localContent, true);
    case 'merge':
      return commit(conflict, choice.content, true);
  }
}

/** The user dismissed the dialog: keep local as a fork and take the server's copy. */
export async function deferConflict(conflict: SyncConflict): Promise<void> {
  const local = await getCachedNote(conflict.id);
  const serverNote: Note = {
    ...(local ?? ({ id: conflict.id } as Note)),
    id: conflict.id,
    title: conflict.title,
    content: conflict.remoteContent,
    updatedAt: conflict.remoteUpdatedAt,
    lastSyncedAt: new Date(conflict.remoteUpdatedAt).getTime() || Date.now(),
  };
  await resolveAndSaveNote(serverNote, new Date(conflict.lastSyncedAt || 0).toISOString());
  await upsertListEntry(noteToMeta(conflict.id, serverNote, serverNote.subject || 'User', conflict.remoteUpdatedAt));
}
