// src/services/notes/types.ts
// Shared note types and the identity rules every notes module follows.
//
// Identity model: a note's id IS the VPS object name returned by the REST API
// (`/api/notes/list`, `/api/notes/write/:name`). It is used verbatim — never
// slugified again, never suffixed. The only other ids that exist are temporary
// `offline-<uuid>` ids for notes created while the network was unavailable; the
// pending-ops replay maps each one to its real object name exactly once.

export interface Note {
  id?: string;
  title: string;
  content: string;
  subject: string;
  section: string;
  tags: string;
  updatedAt?: string;
  lastEdited?: string;
  wordCount?: number;
  lastSyncedAt?: number;
}

export interface CloudItemMeta {
  id: string;
  name: string;
  author: string;
  date: string;
  type: string;
  description: string;
}

export type PendingOpType = 'create' | 'update' | 'delete';

export interface PendingOp {
  id: string;
  type: PendingOpType;
  /** Target note id. A temp `offline-*` id until the note's create replays. */
  noteId: string;
  note?: Note;
  author?: string;
  timestamp: number;
  retries?: number;
  nextRetry?: number;
}

/** Shape of a row from `GET /api/notes/list`. */
export interface RemoteNoteMeta {
  name: string;
  /** Display title, when the server stores one. Otherwise `name` (the slug) is all there is. */
  title?: string;
  updated_at: string;
  size: number;
}

/** Shape of `GET /api/notes/read/:name`. */
export interface RemoteNoteContent {
  name: string;
  /** Display title, when the server stores one. */
  title?: string;
  content: string;
  updated_at: string;
}

/** Shape of `POST /api/notes/write/:name`. */
export interface RemoteWriteResult {
  success: boolean;
  name: string;
  size: number;
  updated_at: string;
}

export interface SyncResult {
  pulled: number;
  pushed: number;
  conflicts: number;
  errors: string[];
  /** Divergent notes left for the user to resolve; local copies are untouched. */
  conflictDetails?: SyncConflict[];
}

/** A note both sides edited since the last sync. */
export interface SyncConflict {
  id: string;
  title: string;
  localContent: string;
  remoteContent: string;
  /** Best-effort common ancestor from local history; absent means two-way. */
  baseContent?: string;
  localUpdatedAt?: string;
  remoteUpdatedAt: string;
  lastSyncedAt?: number;
}

export interface NotesListResult {
  notes: CloudItemMeta[];
  /** Local-only notes kept because the server's list did not include them. */
  protectedCount: number;
  /** True when the server list was fetched; false means this is the cache. */
  synced: boolean;
}

export const TEMP_ID_PREFIX = 'offline-';

export function newTempId(): string {
  return `${TEMP_ID_PREFIX}${crypto.randomUUID()}`;
}

// The full shape, not just the prefix: a note titled "Offline plans" has the
// perfectly real object name `offline-plans`.
const TEMP_ID_PATTERN = /^offline-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isTempId(id: string | undefined | null): boolean {
  return !!id && TEMP_ID_PATTERN.test(id);
}

/** Turns a title into the object name a new note is written under. */
export function slugify(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
}

/** Stamps edit metadata in place, as the network layer always has. */
export function stampEdit(note: Note): Note {
  note.lastEdited = new Date().toISOString();
  note.wordCount = note.content ? note.content.trim().split(/\s+/).filter(Boolean).length : 0;
  return note;
}
