// src/services/notes/network.ts
// The single REST client for the notes contract on the VPS.
//
// `/api/notes/*` is the source of truth: every read comes from it and every
// write must succeed against it. The `/webhook/notes` notification lives in
// webhook.ts and never decides whether a write succeeded.

import { getVpsBaseUrl } from '../baseUrl';
import { EncryptionService, isLockedNote } from '../../utils/encryption';
import { slugify, stampEdit } from './types';
import type { Note, RemoteNoteContent, RemoteNoteMeta, RemoteWriteResult } from './types';

/** A non-2xx answer from the notes API. */
export class NotesHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'NotesHttpError';
    this.status = status;
  }
}

/** fetch with a per-attempt timeout and exponential backoff on network errors. */
export async function fetchWithRetry(
  url: string,
  options: RequestInit = {},
  attempts = 2,
  timeoutMs = 8000,
): Promise<Response> {
  let lastError = new Error('fetchWithRetry failed');

  for (let i = 0; i < attempts; i++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetch(url, { ...options, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    } catch (err: any) {
      lastError = err;
      if (err?.name === 'AbortError') {
        console.warn(`[Fetch Timeout] ${url} timed out on attempt ${i + 1}`);
      } else {
        console.warn(`[Fetch Error] ${url} failed on attempt ${i + 1}`, err);
      }
      if (i < attempts - 1) {
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, i)));
      }
    }
  }
  throw lastError;
}

function notesUrl(path: string): string {
  return `${getVpsBaseUrl()}/api/notes/${path}`;
}

async function failure(res: Response, what: string): Promise<NotesHttpError> {
  const text = await res.text().catch(() => '');
  return new NotesHttpError(`${what}: ${res.status}${text ? ` - ${text}` : ''}`, res.status);
}

/** Raw REST calls. Each throws on a network error or a non-2xx status. */
export const notesRest = {
  async list(): Promise<RemoteNoteMeta[]> {
    const res = await fetchWithRetry(notesUrl('list'));
    if (!res.ok) throw await failure(res, 'Failed to list notes');
    return res.json();
  },

  async read(name: string): Promise<RemoteNoteContent> {
    const res = await fetchWithRetry(notesUrl(`read/${encodeURIComponent(name)}`));
    if (!res.ok) throw await failure(res, `Failed to read note "${name}"`);
    return res.json();
  },

  /**
   * `title` is the display title, kept apart from `name` (the object name /
   * id). It is sent along so a server that stores it can return it on list and
   * read; the client falls back to its cached title when the server does not.
   */
  async write(name: string, content: string, title?: string): Promise<RemoteWriteResult> {
    const res = await fetchWithRetry(notesUrl(`write/${encodeURIComponent(name)}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(title ? { content, title } : { content }),
    });
    if (!res.ok) throw await failure(res, `Failed to write note "${name}"`);
    return res.json();
  },

  async remove(name: string): Promise<void> {
    const res = await fetchWithRetry(notesUrl(`delete/${encodeURIComponent(name)}`), {
      method: 'DELETE',
    });
    if (!res.ok) throw await failure(res, `Failed to delete note "${name}"`);
  },
};

// ── Note-level operations on top of the REST client ──────────────────────────

/**
 * Creates a note on the VPS and returns its id: the object name the server
 * reports, falling back to the slug the note was written under.
 */
export async function remoteCreate(note: Note): Promise<string> {
  stampEdit(note);
  const name = slugify(note.title);
  const data = await notesRest.write(name, note.content, note.title);
  return data?.name || name;
}

/** Overwrites an existing note. `id` is the object name, used verbatim. */
export async function remoteUpdate(id: string, note: Note): Promise<void> {
  stampEdit(note);
  await notesRest.write(id, note.content, note.title);
}

/** Deletes a note. A 404 means it is already gone, which is what we wanted. */
export async function remoteDelete(id: string): Promise<void> {
  try {
    await notesRest.remove(id);
  } catch (e) {
    if (e instanceof NotesHttpError && e.status === 404) return;
    throw e;
  }
}

/**
 * Turns stored content into plaintext: content is either plain markdown, a raw
 * `ENC:v1:` payload, or markdown wrapping one in a comment. Returns null when
 * an encrypted payload cannot be decrypted.
 */
export async function decodeRemoteContent(content: string): Promise<string | null> {
  // Per-note envelopes stay locked: only the user's passphrase opens them.
  if (isLockedNote(content)) return content;
  let encrypted: string | null = null;
  if (content.startsWith('ENC:v1:')) {
    encrypted = content.trim();
  } else {
    const parts = content.split('ENC:v1:');
    if (parts.length > 1) {
      encrypted = 'ENC:v1:' + parts[1].split('-->')[0].trim();
    }
  }
  if (!encrypted) return content;

  try {
    return await EncryptionService.decryptOrThrow(encrypted);
  } catch (e) {
    console.warn('Decryption failed safely:', e);
    return null;
  }
}

// ── Named notes (raw object access for NamedNotesBrowser) ────────────────────

export const namedNotes = {
  async list(): Promise<RemoteNoteMeta[]> {
    try {
      return await notesRest.list();
    } catch (e) {
      console.warn('[API] listNamedNotes failed', e);
      return [];
    }
  },

  async load(name: string): Promise<RemoteNoteContent | null> {
    try {
      return await notesRest.read(name);
    } catch (e) {
      console.warn('[API] loadNamedNote failed', e);
      return null;
    }
  },

  async save(name: string, content: string): Promise<RemoteWriteResult | null> {
    try {
      return await notesRest.write(name, content);
    } catch (e) {
      console.warn('[API] saveNamedNote failed', e);
      return null;
    }
  },

  async remove(name: string): Promise<boolean> {
    try {
      await notesRest.remove(name);
      return true;
    } catch (e) {
      console.warn('[API] deleteNamedNote failed', e);
      return false;
    }
  },
};

// ── Samples ──────────────────────────────────────────────────────────────────

/** Long enough for a multi-MB body on a slow link. */
const UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

export async function uploadFile(
  file: File,
  author: string,
  description = '',
): Promise<{ success: boolean; id?: string }> {
  try {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('author', author);
    formData.append('description', description);

    const res = await fetchWithRetry(`${getVpsBaseUrl()}/api/samples`, {
      method: 'POST',
      body: formData,
    }, 1, UPLOAD_TIMEOUT_MS); // one attempt: a re-send could store the sample twice
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    return { success: true, id: data.id };
  } catch (e) {
    console.error('[API] Upload failed', e);
    return { success: false };
  }
}
