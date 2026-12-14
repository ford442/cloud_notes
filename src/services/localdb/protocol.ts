// src/services/localdb/protocol.ts
// Messages between the LocalIndex client (main thread) and the SQLite worker.

import type { Block } from '../../types/blocks';

/** The fields of a cached note the index reads. */
export interface IndexNoteInput {
  title?: string;
  content?: string;
  subject?: string;
  section?: string;
  tags?: string;
  updatedAt?: string;
  lastEdited?: string;
}

export interface ListEntryInput {
  id: string;
  name: string;
}

export interface LinkEdge {
  source: string;
  target: string;
}

export interface BacklinkRow {
  sourceId: string;
  sourceName: string;
}

export interface TaskRow {
  blockId: string;
  noteId: string;
  noteTitle: string;
  text: string;
  /** 0-based line of the task's checkbox in the note's Markdown. */
  line: number;
  checked: boolean;
}

export interface LocalIndexStats {
  vfs: string;
  sqliteVersion: string;
  schemaVersion: number;
  crossOriginIsolated: boolean;
  notes: number;
  notesWithContent: number;
  blocks: number;
  links: number;
  /** When this database file was first created (epoch ms). Survives reloads. */
  createdAt: number;
}

export interface ReconcileResult {
  indexed: number;
  removed: number;
  unchanged: number;
}

/** Each operation and what it resolves to. */
export interface LocalDbOps {
  init: { args: Record<string, never>; result: ReconcileResult };
  indexNote: { args: { id: string; note: IndexNoteInput }; result: void };
  removeNote: { args: { id: string }; result: void };
  syncList: { args: { entries: ListEntryInput[] }; result: void };
  reconcile: { args: Record<string, never>; result: ReconcileResult };
  graphLinks: { args: Record<string, never>; result: LinkEdge[] };
  backlinks: { args: { id: string }; result: BacklinkRow[] };
  tasks: { args: { includeDone?: boolean }; result: TaskRow[] };
  noteBlocks: { args: { id: string }; result: Block[] };
  stats: { args: Record<string, never>; result: LocalIndexStats };
}

export type LocalDbOp = keyof LocalDbOps;

export interface LocalDbRequest<K extends LocalDbOp = LocalDbOp> {
  seq: number;
  op: K;
  args: LocalDbOps[K]['args'];
}

export type LocalDbResponse =
  | { seq: number; ok: true; result: unknown }
  | { seq: number; ok: false; error: string };
