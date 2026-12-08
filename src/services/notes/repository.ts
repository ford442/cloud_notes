// src/services/notes/repository.ts
// Public note reads and writes. Writes update the local cache optimistically,
// then go straight to the REST API when that is safe, and otherwise join the
// pending-ops queue. They report success either way, so the UI stays
// responsive offline; the queue makes the write real later.

import { BacklinkService } from '../BacklinkService';
import {
  deleteCachedNote,
  getCachedList,
  getCachedNote,
  noteToMeta,
  patchListEntry,
  removeListEntry,
  saveToHistory,
  setCachedList,
  setCachedNote,
  upsertListEntry,
} from './cache';
import { createPackedDescription } from '../../utils/metadata';
import { decodeRemoteContent, notesRest, remoteCreate, remoteDelete, remoteUpdate } from './network';
import { clearOpsFor, enqueue, hasOpsFor, latestPendingNote, resolveId } from './pendingOps';
import { replayPendingOps } from './replay';
import { notifyChanges } from './webhook';
import { isTempId, newTempId } from './types';
import type { Note } from './types';

function indexBacklinks(id: string, note: Note) {
  if (note.title !== undefined && note.content !== undefined) {
    BacklinkService.updateBacklinks(id, note.title, note.content).catch(console.warn);
  }
}

export async function getCachedNoteResolved(id: string): Promise<Note | undefined> {
  return getCachedNote(await resolveId(id));
}

/** Queued local content wins; then the server; then the cache when offline. */
export async function getNoteContent(requestedId: string): Promise<Note> {
  const id = await resolveId(requestedId);
  try {
    const pending = await latestPendingNote(id);
    if (pending) return pending;

    const data = await notesRest.read(id);
    const content = await decodeRemoteContent(data.content || '');
    if (content === null) {
      const cached = await getCachedNote(id);
      if (cached) return cached;
    }

    const note: Note = {
      id,
      // Server title, else the one this client saved, else the object name.
      title: data.title || (await getCachedNote(id))?.title || data.name || id,
      content: content ?? data.content ?? '',
      subject: 'General',
      section: 'Inbox',
      tags: '',
    };
    setCachedNote(id, note).catch(console.warn);
    return note;
  } catch (e) {
    console.warn(`[Network] Offline. Attempting to load ${id} from local DB.`);
    const cached = await getCachedNote(id);
    if (cached) return cached;
    throw e;
  }
}

/** Creates a note. Offline (or on failure) it gets a temp id until the queue replays it. */
export async function createNote(note: Note, author = 'User'): Promise<{ success: boolean; id?: string }> {
  let id: string | null = null;
  if (navigator.onLine) {
    try {
      id = await remoteCreate(note);
    } catch (e) {
      console.warn('[Sync Engine] Direct create failed, queueing', e);
    }
  }

  if (id) {
    // The note exists on the server now: local bookkeeping failures must not
    // fall through to the offline path and create a second copy.
    // Queued ops for this object name are superseded by this write.
    await clearOpsFor(id).catch(console.warn);
    setCachedNote(id, note).catch(console.warn);
    // Keep the display title in the cached list: the server's list only knows
    // the slug. Awaited so a reload right after saving still finds it.
    await upsertListEntry(noteToMeta(id, note, author, new Date().toISOString())).catch(console.warn);
    saveToHistory(id, note, author);
    indexBacklinks(id, note);
    notifyChanges([{ type: 'create', noteId: id, note, author }]);
    return { success: true, id };
  }

  const tempId = newTempId();
  console.log('[Sync Engine] Queueing offline creation with temp ID:', tempId);

  await enqueue({ type: 'create', noteId: tempId, note, author });
  await setCachedNote(tempId, note);
  saveToHistory(tempId, note, author);
  indexBacklinks(tempId, note);

  // Show it in the sidebar while offline.
  const list = await getCachedList();
  await setCachedList([noteToMeta(tempId, note, author, new Date().toISOString()), ...list]);

  return { success: true, id: tempId };
}

export async function updateNote(
  requestedId: string,
  note: Note,
  author = 'User',
): Promise<{ success: boolean; id?: string }> {
  if (!requestedId) throw new Error('ID required for update');
  const id = await resolveId(requestedId);

  setCachedNote(id, note).catch(console.warn);
  saveToHistory(id, note, author);
  indexBacklinks(id, note);

  // A temp id has no object yet, and a note with queued ops must stay in
  // order behind them: both go through the queue, which is flushed now.
  const online = navigator.onLine;
  const behindQueue = isTempId(id) || (await hasOpsFor(id));
  if (online && !behindQueue) {
    try {
      await remoteUpdate(id, note);
      await patchListEntry(id, { name: note.title, description: createPackedDescription(note) }).catch(console.warn);
      notifyChanges([{ type: 'update', noteId: id, note, author }]);
      return { success: true, id };
    } catch (e) {
      console.warn('[Sync Engine] Direct update failed, queueing', e);
    }
  }

  console.log('[Sync Engine] Queueing offline update for', id);
  await enqueue({ type: 'update', noteId: id, note, author });
  await patchListEntry(id, { name: note.title, description: createPackedDescription(note) });
  if (online && behindQueue) replayPendingOps().catch(console.warn);
  return { success: true, id };
}

export async function deleteNote(requestedId: string): Promise<boolean> {
  if (!requestedId) throw new Error('ID required for delete');
  const id = await resolveId(requestedId);

  await deleteCachedNote(id);
  await removeListEntry(id);
  BacklinkService.removeLinks(id).catch(console.warn);

  // Never reached the server: dropping its queued create is the whole delete.
  if (isTempId(id)) {
    await clearOpsFor(id);
    return true;
  }

  const online = navigator.onLine;
  const behindQueue = await hasOpsFor(id);
  if (online && !behindQueue) {
    try {
      await remoteDelete(id);
      notifyChanges([{ type: 'delete', noteId: id }]);
      return true;
    } catch (e) {
      console.warn('[Sync Engine] Direct delete failed, queueing', e);
    }
  }

  console.log('[Sync Engine] Queueing offline delete for', id);
  await enqueue({ type: 'delete', noteId: id });
  if (online && behindQueue) replayPendingOps().catch(console.warn);
  return true;
}
