// src/services/notes/cache.ts
// The local IndexedDB cache: the notes list, note content, and the per-id
// side stores (history, embeddings, backlinks) that must follow a note's id.
// List and content writes are mirrored into the SQLite index (../localdb).

import {
  db,
  CACHE_KEYS,
  STORE_NOTES_LIST,
  STORE_NOTES_CONTENT,
  STORE_HISTORY,
  STORE_EMBEDDINGS,
} from '../../utils/db';
import { createPackedDescription } from '../../utils/metadata';
import { BacklinkService } from '../BacklinkService';
import { LocalIndex } from '../localdb';
import type { CloudItemMeta, Note } from './types';

const HISTORY_LIMIT = 50;

// ── List ─────────────────────────────────────────────────────────────────────

export async function getCachedList(): Promise<CloudItemMeta[]> {
  try {
    return (await db.get<CloudItemMeta[]>(STORE_NOTES_LIST, CACHE_KEYS.ALL_NOTES)) || [];
  } catch (e) {
    console.warn('[Cache] Failed to load cached notes', e);
    return [];
  }
}

export async function setCachedList(list: CloudItemMeta[]): Promise<void> {
  LocalIndex.syncList(list);
  await db.set(STORE_NOTES_LIST, CACHE_KEYS.ALL_NOTES, list);
}

/** Replaces the entry with `meta.id`, or prepends it when absent. */
export async function upsertListEntry(meta: CloudItemMeta): Promise<void> {
  const list = await getCachedList();
  const index = list.findIndex(m => m.id === meta.id);
  if (index >= 0) {
    list[index] = meta;
    await setCachedList(list);
  } else {
    await setCachedList([meta, ...list]);
  }
}

/** Applies `patch` to the entry with `id`, if there is one. */
export async function patchListEntry(id: string, patch: Partial<CloudItemMeta>): Promise<void> {
  const list = await getCachedList();
  if (!list.some(m => m.id === id)) return;
  await setCachedList(list.map(m => (m.id === id ? { ...m, ...patch } : m)));
}

export async function removeListEntry(id: string): Promise<void> {
  const list = await getCachedList();
  await setCachedList(list.filter(m => m.id !== id));
}

export function noteToMeta(id: string, note: Note, author: string, date: string): CloudItemMeta {
  return {
    id,
    name: note.title || id,
    author,
    date,
    type: 'note',
    description: createPackedDescription(note),
  };
}

// ── Content ──────────────────────────────────────────────────────────────────

export async function getCachedNote(id: string): Promise<Note | undefined> {
  try {
    return await db.get<Note>(STORE_NOTES_CONTENT, id);
  } catch (e) {
    console.warn('[Cache] Failed to load note ' + id, e);
    return undefined;
  }
}

export async function getAllCachedNotes(): Promise<Map<string, Note>> {
  const entries = await db.getAll<Note>(STORE_NOTES_CONTENT);
  return new Map(entries.map(e => [e.key, e.value]));
}

// Content writes are mirrored into the local SQLite index (src/services/localdb),
// which derives blocks and links from them. The mirror is queued synchronously,
// so a read issued right after a write sees it; IndexedDB stays the source of
// truth, and the index reconciles against it on every start.

export async function setCachedNote(id: string, note: Note): Promise<void> {
  LocalIndex.indexNote(id, note);
  await db.set(STORE_NOTES_CONTENT, id, { ...note, id });
}

export async function deleteCachedNote(id: string): Promise<void> {
  LocalIndex.removeNote(id);
  await db.del(STORE_NOTES_CONTENT, id);
}

// ── History ──────────────────────────────────────────────────────────────────

export async function saveToHistory(id: string, note: Note, author: string): Promise<void> {
  try {
    const history = (await db.get<any[]>(STORE_HISTORY, id)) || [];
    const next = [...history, { timestamp: Date.now(), content: note.content, author }]
      .slice(-HISTORY_LIMIT);
    await db.set(STORE_HISTORY, id, next);
  } catch (e) {
    console.warn('Failed to save to history', e);
  }
}

// ── Identity migration ───────────────────────────────────────────────────────

/**
 * Moves everything stored under `fromId` to `toId`: content, list entry,
 * history, embedding and backlinks. Used once per note, when an offline-created
 * note gets its real object name. `fallback` is used when no content is cached.
 */
export async function migrateNoteId(fromId: string, toId: string, fallback: Note): Promise<Note> {
  const cached = await getCachedNote(fromId);
  const note: Note = { ...(cached ?? fallback), id: toId };

  await setCachedNote(toId, note);
  await deleteCachedNote(fromId);

  const list = await getCachedList();
  const old = list.find(m => m.id === fromId);
  const rest = list.filter(m => m.id !== fromId && m.id !== toId);
  const existing = list.find(m => m.id === toId);
  const entry = existing ?? (old ? { ...old, id: toId } : undefined);
  if (entry) await setCachedList([entry, ...rest]);
  else if (old) await setCachedList(rest);

  try {
    const history = await db.get<any[]>(STORE_HISTORY, fromId);
    if (history) {
      const target = (await db.get<any[]>(STORE_HISTORY, toId)) || [];
      await db.set(STORE_HISTORY, toId, [...target, ...history].slice(-HISTORY_LIMIT));
      await db.del(STORE_HISTORY, fromId);
    }
    const embedding = await db.get<number[]>(STORE_EMBEDDINGS, fromId);
    if (embedding) {
      await db.set(STORE_EMBEDDINGS, toId, embedding);
      await db.del(STORE_EMBEDDINGS, fromId);
    }
  } catch (e) {
    console.warn(`[Cache] Failed to move history/embedding ${fromId} -> ${toId}`, e);
  }

  await BacklinkService.removeLinks(fromId).catch(console.warn);
  if (note.title !== undefined && note.content !== undefined) {
    await BacklinkService.updateBacklinks(toId, note.title, note.content).catch(console.warn);
  }

  return note;
}
