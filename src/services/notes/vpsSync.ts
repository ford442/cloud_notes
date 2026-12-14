// src/services/notes/vpsSync.ts
// Full two-way reconciliation with the VPS ("Sync with VPS"): compares local
// content with the server list by object name and pulls or pushes each note.
//
// The pending-ops queue owns any note it still has work for: sync drains the
// queue first, then leaves temp ids and queued notes alone, so it can neither
// push an `offline-*` id as an object nor resurrect a note queued for deletion.

import { db, STORE_NOTES_CONTENT } from '../../utils/db';
import {
  getAllCachedNotes,
  getCachedList,
  noteToMeta,
  setCachedList,
  setCachedNote,
  upsertListEntry,
} from './cache';
import { notesRest } from './network';
import { enqueue, getIdRemap, pendingNoteIds } from './pendingOps';
import { replayPendingOps } from './replay';
import { isTempId } from './types';
import { findBaseContent } from './conflicts';
import type { CloudItemMeta, Note, SyncResult } from './types';

const SYNC_CONFLICT_TOLERANCE_MS = 5000;

/**
 * Safely merges a server note into the local IndexedDB.
 * Forks the note if a simultaneous offline edit is detected.
 */
export async function resolveAndSaveNote(serverNote: Note, localLastSyncTime: string): Promise<void> {
  const serverId = serverNote.id;
  if (!serverId) return;

  const localNote = await db.get<Note>(STORE_NOTES_CONTENT, serverId);
  if (!localNote) {
    await db.set(STORE_NOTES_CONTENT, serverId, serverNote);
    return;
  }

  const serverTime = new Date(serverNote.updatedAt || 0).getTime();
  const localTime = new Date(localNote.updatedAt || 0).getTime();
  const syncTime = new Date(localLastSyncTime || 0).getTime();

  // Identical, or the server is the only side that changed: take the server's.
  if (serverTime === localTime) return;
  if (localTime <= syncTime) {
    await db.set(STORE_NOTES_CONTENT, serverId, serverNote);
    return;
  }
  // Only the local side changed: the push path handles it.
  if (serverTime <= syncTime) return;

  // Both changed since the last sync: keep the local edits as a fork whose id
  // is a valid object name of its own, and take the server's version.
  console.warn(`[Sync] Conflict detected for note: ${localNote.id}`);
  const conflictId = `${localNote.id}-conflict-${Date.now()}`;
  const conflictFork: Note = {
    ...localNote,
    id: conflictId,
    title: `${localNote.title || 'Untitled'} (Conflict copy)`,
    updatedAt: new Date().toISOString(),
  };

  await db.set(STORE_NOTES_CONTENT, conflictId, conflictFork);
  await db.set(STORE_NOTES_CONTENT, serverId, serverNote);

  try {
    const list = await getCachedList();
    const meta = noteToMeta(
      conflictId,
      conflictFork,
      conflictFork.subject || 'User',
      conflictFork.updatedAt || new Date().toISOString(),
    );
    await setCachedList([meta, ...list]);
  } catch (e) {
    console.warn('Failed to update cache for conflict fork', e);
  }
}

/**
 * Temp-id notes with no queued create and no recorded mapping were orphaned
 * (older builds dropped creates after too many retries). Queue them again
 * rather than silently leaving them local-only forever.
 */
async function requeueOrphanedTempNotes(local: Map<string, Note>): Promise<void> {
  const pending = await pendingNoteIds();
  const remap = await getIdRemap();
  for (const [id, note] of local) {
    if (isTempId(id) && !pending.has(id) && !remap[id]) {
      console.warn(`[Sync] Re-queueing orphaned local note ${id}`);
      await enqueue({ type: 'create', noteId: id, note, author: 'User' });
    }
  }
}

type Action = 'PULL' | 'PUSH' | 'NOOP';

export async function syncWithVps(onProgress?: (message: string) => void): Promise<SyncResult> {
  const result: SyncResult = { pulled: 0, pushed: 0, conflicts: 0, errors: [] };

  try {
    await requeueOrphanedTempNotes(await getAllCachedNotes());
    onProgress?.('Sending queued changes...');
    await replayPendingOps();
    const owned = await pendingNoteIds();

    onProgress?.('Fetching VPS notes...');
    const vpsNotes = await notesRest.list();
    const vpsByName = new Map(vpsNotes.map(n => [n.name, n]));
    const localNotes = await getAllCachedNotes();

    const allNames = new Set([...vpsByName.keys(), ...localNotes.keys()]);

    for (const name of allNames) {
      if (isTempId(name) || owned.has(name)) continue;

      const vpsNote = vpsByName.get(name);
      const localNote = localNotes.get(name);
      const vpsTime = vpsNote ? new Date(vpsNote.updated_at).getTime() : 0;
      const localTime = localNote?.updatedAt ? new Date(localNote.updatedAt).getTime() : 0;
      const lastSync = localNote?.lastSyncedAt || 0;
      const hasLocalChanges = localTime > lastSync;
      const hasServerChanges = vpsTime > lastSync + SYNC_CONFLICT_TOLERANCE_MS;

      let action: Action = 'NOOP';
      if (!localNote && vpsNote) action = 'PULL';
      else if (localNote && !vpsNote) action = 'PUSH';
      else if (localNote && vpsNote) {
        // When both changed, pull: resolveAndSaveNote forks on a real conflict.
        if (hasServerChanges) action = 'PULL';
        else if (hasLocalChanges) action = 'PUSH';
      }

      try {
        if (action === 'PULL') {
          onProgress?.(`Pulling "${name}"...`);
          const remote = await notesRest.read(name);
          const updatedNote: Note = {
            id: name,
            title: remote.title || localNote?.title || name,
            content: remote.content,
            subject: localNote?.subject || 'General',
            section: localNote?.section || 'Inbox',
            tags: localNote?.tags || '',
            updatedAt: remote.updated_at,
            // Trust the server's clock.
            lastSyncedAt: remote.updated_at ? new Date(remote.updated_at).getTime() : Date.now(),
          };

          if (localNote && hasLocalChanges && hasServerChanges && remote.content !== localNote.content) {
            // Leave the local note alone and let the user choose; the dialog's
            // dismiss path still forks a `-conflict-` backup.
            result.conflicts++;
            (result.conflictDetails ??= []).push({
              id: name,
              title: localNote.title || remote.title || name,
              localContent: localNote.content,
              remoteContent: remote.content,
              baseContent: await findBaseContent(name, localNote.lastSyncedAt),
              localUpdatedAt: localNote.updatedAt,
              remoteUpdatedAt: remote.updated_at,
              lastSyncedAt: localNote.lastSyncedAt,
            });
            continue;
          }
          await resolveAndSaveNote(updatedNote, new Date(lastSync).toISOString());

          const meta: CloudItemMeta = noteToMeta(
            name,
            updatedNote,
            localNote?.subject || 'User',
            remote.updated_at,
          );
          await upsertListEntry(meta);
          result.pulled++;
        } else if (action === 'PUSH' && localNote) {
          onProgress?.(`Pushing "${name}"...`);
          await notesRest.write(name, localNote.content, localNote.title);

          const pushedAt = Date.now();
          const synced: Note = { ...localNote, lastSyncedAt: pushedAt };
          await setCachedNote(name, synced);

          const meta: CloudItemMeta = noteToMeta(
            name,
            synced,
            synced.subject || 'User',
            synced.updatedAt || new Date(pushedAt).toISOString(),
          );
          await upsertListEntry(meta);
          result.pushed++;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result.errors.push(`"${name}": ${msg}`);
        console.warn(`[Sync] Failed to sync "${name}":`, err);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`Sync failed: ${msg}`);
    console.error('[Sync] Overall sync failed:', err);
  }

  return result;
}
