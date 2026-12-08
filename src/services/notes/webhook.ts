// src/services/notes/webhook.ts
// Signed change notifications to `POST /webhook/notes`.
//
// These are NOT a write path. The REST API in network.ts is the source of
// truth; a notification is sent only after the REST write it describes has
// succeeded, is fire-and-forget, and its failure never fails or re-queues the
// operation. The server uses it for its JSON/markdown export.

import { getVpsBaseUrl } from '../baseUrl';
import { EncryptionService } from '../../utils/encryption';
import { createPackedDescription } from '../../utils/metadata';
import { fetchWithRetry } from './network';
import type { Note } from './types';

export type NoteChange =
  | { type: 'create' | 'update'; noteId: string; note: Note; author: string }
  | { type: 'delete'; noteId: string };

/** HMAC-SHA256 of the payload with the `webhook_secret`, hex; '' if unset. */
export async function signPayload(payloadStr: string): Promise<string> {
  const secret = localStorage.getItem('webhook_secret');
  if (!secret) return '';

  const subtle = window.crypto?.subtle;
  if (!subtle) return '';

  try {
    const encoder = new TextEncoder();
    const key = await subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const signature = await subtle.sign('HMAC', key, encoder.encode(payloadStr));
    return Array.from(new Uint8Array(signature))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  } catch (e) {
    console.warn('Failed to generate HMAC signature', e);
    return '';
  }
}

async function noteData(id: string, note: Note, author: string) {
  return {
    id,
    title: note.title,
    content: await EncryptionService.encrypt(note.content),
    subject: note.subject || 'General',
    section: note.section || 'Inbox',
    tags: note.tags || '',
    author,
    description: createPackedDescription(note),
    updatedAt: note.updatedAt || new Date().toISOString(),
  };
}

async function buildPayload(change: NoteChange) {
  const timestamp = new Date().toISOString();
  if (change.type === 'delete') {
    return {
      source: 'cloud_notes',
      event: 'note.deleted',
      timestamp,
      noteId: change.noteId,
      data: { id: change.noteId },
    };
  }
  return {
    source: 'cloud_notes',
    event: change.type === 'create' ? 'note.created' : 'note.updated',
    timestamp,
    data: await noteData(change.noteId, change.note, change.author),
    noteId: change.noteId,
  };
}

async function buildBatchPayload(changes: NoteChange[]) {
  return {
    source: 'cloud_notes',
    event: 'batch.sync',
    timestamp: new Date().toISOString(),
    data: await Promise.all(changes.map(async change =>
      change.type === 'delete'
        ? { type: 'delete', noteId: change.noteId }
        : {
            type: change.type,
            noteId: change.noteId,
            data: await noteData(change.noteId, change.note, change.author),
          },
    )),
  };
}

async function post(payload: unknown): Promise<void> {
  const payloadStr = JSON.stringify(payload);
  const signature = await signPayload(payloadStr);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['X-Signature-256'] = signature;

  const res = await fetchWithRetry(`${getVpsBaseUrl()}/webhook/notes`, {
    method: 'POST',
    headers,
    body: payloadStr,
  });
  if (!res.ok) throw new Error(`webhook ${res.status}`);
}

/**
 * Notifies the server of committed changes: one event for a single change, a
 * `batch.sync` event for several. Never throws and need not be awaited.
 */
export function notifyChanges(changes: NoteChange[]): void {
  if (changes.length === 0) return;
  const build = changes.length === 1 ? buildPayload(changes[0]) : buildBatchPayload(changes);
  build
    .then(post)
    .catch(e => console.warn('[Webhook] Failed to dispatch notification:', e));
}
