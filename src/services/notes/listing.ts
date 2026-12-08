// src/services/notes/listing.ts
// Builds the notes list: server list, then queued local ops, then any cached
// notes the server does not know about. Ids are matched exactly — the server's
// object name is the id — so there is no fuzzy matching and no invented ids.

import { createPackedDescription } from '../../utils/metadata';
import { getCachedList, noteToMeta, setCachedList } from './cache';
import { notesRest } from './network';
import { getIdRemap, getPendingOps } from './pendingOps';
import { isTempId } from './types';
import type { CloudItemMeta, NotesListResult } from './types';

function byDateDesc(a: CloudItemMeta, b: CloudItemMeta): number {
  return new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime();
}

/**
 * Loads the list from the VPS and merges in local state. If the server cannot
 * be reached, the cached list is returned unchanged (`synced: false`); a failed
 * fetch never shrinks the list.
 */
export async function loadNotesList(updateCache = true): Promise<NotesListResult> {
  const cached = await getCachedList();

  let remote;
  try {
    remote = await notesRest.list();
    if (!Array.isArray(remote)) throw new Error('Notes list is not an array');
  } catch (e) {
    console.warn('[Notes] Offline or API unreachable. Falling back to cache.', e);
    return { notes: cached, protectedCount: 0, synced: false };
  }

  // The object name is a slug of the title the note was created with. The
  // display title is the server's, if it stores one; else the one this client
  // cached when the note was saved; the slug is only the last resort.
  const cachedTitles = new Map(cached.map(m => [m.id, m.name]));

  const byId = new Map<string, CloudItemMeta>();
  for (const n of remote) {
    byId.set(n.name, {
      id: n.name,
      name: n.title || cachedTitles.get(n.name) || n.name,
      author: 'User',
      date: n.updated_at,
      type: 'note',
      description: '',
    });
  }

  // Queued ops are local truth the server has not seen yet.
  const pendingDeletes = new Set<string>();
  for (const { value: op } of await getPendingOps()) {
    const date = new Date(op.timestamp).toISOString();
    if (op.type === 'create' && op.note) {
      byId.set(op.noteId, noteToMeta(op.noteId, op.note, op.author || 'User', date));
      pendingDeletes.delete(op.noteId);
    } else if (op.type === 'update' && op.note) {
      const item = byId.get(op.noteId);
      if (item) {
        byId.set(op.noteId, {
          ...item,
          name: op.note.title,
          description: createPackedDescription(op.note),
          date,
        });
      }
    } else if (op.type === 'delete') {
      byId.delete(op.noteId);
      pendingDeletes.add(op.noteId);
    }
  }

  // Safety valve: keep local-only notes rather than dropping them, except
  // entries that are pending deletion or are a temp id already synced under
  // its real name (which would otherwise show up twice).
  const remap = await getIdRemap();
  let protectedCount = 0;
  for (const entry of cached) {
    if (byId.has(entry.id) || pendingDeletes.has(entry.id)) continue;
    if (isTempId(entry.id) && remap[entry.id]) continue;
    byId.set(entry.id, entry);
    protectedCount++;
  }

  const notes = Array.from(byId.values()).sort(byDateDesc);

  if (updateCache) {
    setCachedList(notes).catch(e => console.warn('[Cache] Failed to update notes list', e));
  }
  return { notes, protectedCount, synced: true };
}
