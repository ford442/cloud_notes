/**
 * VPS Storage Adapter for contabo_storage_manager / rain_edit
 * Base URL: https://storage.noahcohn.com (configurable via localStorage 'api_url')
 *
 * Raw access to the `/api/notes/*` objects, for tools that work on objects
 * directly (settings re-encryption, migration). It shares the REST client the
 * sync engine uses in ./notes/network.ts.
 */

import { notesRest } from './notes/network';
import type { RemoteNoteContent, RemoteNoteMeta, RemoteWriteResult } from './notes/types';

export { getVpsBaseUrl } from './baseUrl';

export type VpsNoteMeta = RemoteNoteMeta;

export interface VpsNoteDetailedMeta extends VpsNoteMeta {
  wordCount?: number;
  lastEdited?: string;
  version?: number;
  dailyDate?: string;
}

export type VpsNoteContent = RemoteNoteContent;

export const vpsStorageAPI = {
  listNotes: (): Promise<VpsNoteMeta[]> => notesRest.list(),

  readNote: (name: string): Promise<VpsNoteContent> => notesRest.read(name),

  writeNote: (name: string, content: string): Promise<RemoteWriteResult> =>
    notesRest.write(name, content),

  async deleteNote(name: string): Promise<boolean> {
    await notesRest.remove(name);
    return true;
  },
};
