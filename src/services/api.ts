// src/services/api.ts
// Facade over the notes services in ./notes. Callers keep using
// `StorageService`; the implementation is split by concern:
//
//   notes/network.ts     REST client for /api/notes/* — the single source of truth
//   notes/webhook.ts     signed, fire-and-forget change notifications (never a write path)
//   notes/cache.ts       IndexedDB list/content cache and per-id side stores
//   notes/pendingOps.ts  offline op queue storage and the temp-id → object-name map
//   notes/replay.ts      replays the queue; the only place temp ids are mapped
//   notes/listing.ts     builds the notes list (server + queue + local-only notes)
//   notes/repository.ts  reads and optimistic writes
//   notes/vpsSync.ts     "Sync with VPS" pull/push reconciliation
//
// Identity: a note's id is its VPS object name, used verbatim. See notes/types.ts.

import { getVpsBaseUrl } from './baseUrl';
import { getCachedList } from './notes/cache';
import { loadNotesList } from './notes/listing';
import { namedNotes, uploadFile } from './notes/network';
import { replayPendingOps } from './notes/replay';
import {
  createNote,
  deleteNote,
  getCachedNoteResolved,
  getNoteContent,
  updateNote,
} from './notes/repository';
import { syncWithVps } from './notes/vpsSync';
import { deferConflict, resolveConflict } from './notes/conflicts';

export type { Note, CloudItemMeta, NotesListResult, SyncResult, SyncConflict } from './notes/types';
export type { ConflictChoice } from './notes/conflicts';
export { resolveAndSaveNote } from './notes/vpsSync';
export { NOTE_ID_REMAPPED_EVENT, type NoteIdRemappedDetail } from './notes/replay';

/** VPS base URL at load time; services read `getVpsBaseUrl()` per request. */
export const API_BASE_URL = getVpsBaseUrl();

export const StorageService = {
  // Cache
  getCachedNotes: getCachedList,
  getCachedNote: getCachedNoteResolved,

  // Lists and reads
  /** The merged list with a report of how it was built; see notes/listing.ts. */
  loadNotesList,
  async getNotes(skipCacheUpdate = false) {
    return (await loadNotesList(!skipCacheUpdate)).notes;
  },
  getNoteContent,

  // Writes (optimistic, queued when offline)
  saveNote: createNote,
  updateNote,
  deleteNote,

  // Queue and reconciliation
  syncPending: replayPendingOps,
  syncWithVps,
  resolveConflict,
  deferConflict,

  // Raw named-object access
  listNamedNotes: namedNotes.list,
  loadNamedNote: namedNotes.load,
  saveNamedNote: namedNotes.save,
  deleteNamedNote: namedNotes.remove,

  uploadFile,
};
