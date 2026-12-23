import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newTempId, type Note, type PendingOp } from './types';

const note = (content: string, title = 'My Draft'): Note => ({
  title, content, subject: 'General', section: 'Inbox', tags: '',
});

const op = (type: PendingOp['type'], noteId: string, n?: Note): PendingOp => ({
  id: crypto.randomUUID(), type, noteId, note: n, timestamp: 0,
});

/** The notes API, in memory. */
const server = new Map<string, string>();
let failStatus: number | null = null;
const events = new EventTarget();

/** Fresh module instances: db.ts and replay.ts keep state at module level. */
async function load() {
  return {
    replay: await import('./replay'),
    ops: await import('./pendingOps'),
    cache: await import('./cache'),
    kv: await import('../../utils/db'),
  };
}

beforeEach(() => {
  vi.resetModules();
  server.clear();
  failStatus = null;
  globalThis.indexedDB = new IDBFactory();
  vi.stubGlobal('window', events);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const [, action, name] = /\/api\/notes\/(\w+)\/?(.*)$/.exec(url) ?? [];
    if (failStatus && action && action !== 'list') return new Response('nope', { status: failStatus });
    if (action === 'write') {
      server.set(decodeURIComponent(name), JSON.parse(init.body as string).content);
      return Response.json({ success: true, name: decodeURIComponent(name) });
    }
    if (action === 'delete') server.delete(decodeURIComponent(name));
    return Response.json([]);
  });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

describe('consolidate', () => {
  it.each([
    ['create, update', ['create', 'update'], 'create'],
    ['update, update', ['update', 'update'], 'update'],
    ['update, delete', ['update', 'delete'], 'delete'],
    ['create, delete', ['create', 'delete'], 'cancel'],
  ] as const)('%s collapses to %s', async (_, types, kind) => {
    const { replay } = await load();
    expect(replay.consolidate('x', types.map(t => op(t, 'x', note(t)))).kind).toBe(kind);
  });

  it('treats a temp id as never having reached the server', async () => {
    const { replay } = await load();
    const id = newTempId();
    expect(replay.consolidate(id, [op('update', id, note('u'))]).kind).toBe('create');
    expect(replay.consolidate(id, [op('delete', id)]).kind).toBe('cancel');
  });
});

describe('enqueue', () => {
  it('keeps the queue order of ops made in the same millisecond', async () => {
    const { ops } = await load();
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const bodies = Array.from({ length: 20 }, (_, i) => String(i));
    for (const body of bodies) await ops.enqueue({ type: 'update', noteId: 'n', note: note(body) });
    expect((await ops.getPendingOps()).map(o => o.value.note!.content)).toEqual(bodies);
    vi.mocked(Date.now).mockRestore();
  });
});

describe('replayPendingOps', () => {
  it('creates once under the real name and moves everything off the temp id', async () => {
    const { replay, ops, cache, kv } = await load();
    const temp = newTempId();
    await cache.setCachedNote(temp, note('latest'));
    await cache.setCachedList([cache.noteToMeta(temp, note('latest'), 'User', 'now')]);
    await cache.saveToHistory(temp, note('old'), 'User');
    await kv.db.set(kv.STORE_EMBEDDINGS, temp, [1, 2]);
    await ops.enqueue({ type: 'create', noteId: temp, note: note('first') });
    await ops.enqueue({ type: 'update', noteId: temp, note: note('latest') });

    const remapped: unknown[] = [];
    const listen = (e: Event) => remapped.push((e as CustomEvent).detail);
    events.addEventListener(replay.NOTE_ID_REMAPPED_EVENT, listen);
    await replay.replayPendingOps();
    events.removeEventListener(replay.NOTE_ID_REMAPPED_EVENT, listen);

    expect([...server]).toEqual([['my-draft', 'latest']]);
    expect(remapped).toEqual([{ from: temp, to: 'my-draft' }]);
    expect(await ops.getPendingOps()).toEqual([]);
    expect(await ops.resolveId(temp)).toBe('my-draft');
    expect(await cache.getCachedNote(temp)).toBeUndefined();
    expect(await cache.getCachedNote('my-draft')).toMatchObject({ id: 'my-draft', content: 'latest' });
    expect((await cache.getCachedList()).map(m => m.id)).not.toContain(temp);
    expect(await kv.db.get(kv.STORE_HISTORY, temp)).toBeUndefined();
    expect(await kv.db.get(kv.STORE_HISTORY, 'my-draft')).toHaveLength(1);
    expect(await kv.db.get(kv.STORE_EMBEDDINGS, 'my-draft')).toEqual([1, 2]);
  });

  it('sends nothing for a note created and deleted offline', async () => {
    const { replay, ops } = await load();
    const temp = newTempId();
    await ops.enqueue({ type: 'create', noteId: temp, note: note('x') });
    await ops.enqueue({ type: 'delete', noteId: temp });
    await replay.replayPendingOps();
    expect(server.size).toBe(0);
    expect(await ops.getPendingOps()).toEqual([]);
  });

  it('keeps a failed op queued with a backoff', async () => {
    const { replay, ops } = await load();
    failStatus = 500;
    await ops.enqueue({ type: 'update', noteId: 'kept', note: note('x') });
    await replay.replayPendingOps();
    const [queued] = await ops.getPendingOps();
    expect(queued.value.retries).toBe(1);
    expect(queued.value.nextRetry).toBeGreaterThan(Date.now());
  });

  it.each([
    ['update', 0],
    ['create', 1],
  ] as const)('after the last retry, keeps %s ops: %i', async (type, left) => {
    const { replay, ops } = await load();
    failStatus = 500;
    const id = type === 'create' ? newTempId() : 'kept';
    await ops.putOp('k', { ...op(type, id, note('x')), retries: 4 });
    await replay.replayPendingOps();
    expect(await ops.getPendingOps()).toHaveLength(left);
  });

  it('leaves the queue alone while offline', async () => {
    const { replay, ops } = await load();
    vi.stubGlobal('navigator', { onLine: false });
    await ops.enqueue({ type: 'update', noteId: 'n', note: note('x') });
    await replay.replayPendingOps();
    expect(server.size).toBe(0);
    expect(await ops.getPendingOps()).toHaveLength(1);
  });
});
