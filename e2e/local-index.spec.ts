import type { Page } from '@playwright/test';
import { test, expect, sidebarNotes } from './fixtures';

/**
 * The local SQLite index (src/services/localdb). Assertions use the DOM where
 * there is something to see, and the VITE_E2E test hook (src/testHook.ts) for
 * the index's contents. BlockBridge itself is covered by Vitest.
 */

async function createNote(app: Page, title: string, body: string) {
  await app.getByRole('button', { name: '+ New' }).click();
  await app.getByPlaceholder('Note Title...').fill(title);
  await app.getByRole('button', { name: 'Simple', exact: true }).click();
  await app.getByPlaceholder('Start writing your note in Markdown...').fill(body);
  await app.getByRole('button', { name: 'Save Note' }).click();
  await expect(sidebarNotes(app, title)).toHaveCount(1);
}

/** Calls one LocalIndex method in the page, through the test hook. */
function localIndex(app: Page, method: string, ...args: unknown[]): Promise<any> {
  return app.evaluate(
    async ({ method, args }) => {
      const hook = (window as any).__cloudNotesTest;
      if (!hook) throw new Error('No test hook: is the server running in Vite `--mode e2e`?');
      return hook.LocalIndex[method](...args);
    },
    { method, args },
  );
}

test('the local SQLite index stores blocks and links and survives a reload', async ({ app }) => {
  await createNote(app, 'Beta', 'Target note.');
  await createNote(app, 'Alpha', '# Alpha\n\n- [ ] ship it\n- [x] done already\n\nSee [[Beta]].');

  await expect
    .poll(async () => (await localIndex(app, 'backlinks', 'beta'))?.map((b: any) => b.sourceId))
    .toEqual(['alpha']);

  const before = {
    stats: await localIndex(app, 'stats'),
    blocks: await localIndex(app, 'noteBlocks', 'alpha'),
    tasks: await localIndex(app, 'tasks'),
  };
  expect(before.stats.schemaVersion).toBe(1);
  expect(before.stats.vfs).toContain('IDBBatchAtomicVFS');
  expect(before.blocks.map((b: any) => b.type)).toEqual(['heading', 'list', 'task', 'task', 'paragraph']);
  expect(before.tasks.map((t: any) => [t.noteId, t.text, t.line])).toEqual([['alpha', 'ship it', 2]]);

  // An encrypted note is indexed by title only: no plaintext blocks or links.
  await localIndex(app, 'indexNote', 'locked', { title: 'Locked', content: 'ENC:v1:note:c2FsdA==:aXY=:Y3Q=' });
  expect(await localIndex(app, 'noteBlocks', 'locked')).toEqual([]);

  await app.reload();
  await expect(app.getByPlaceholder('Search notes...')).toBeVisible();

  // Same database file (created before the reload) and the same block ids:
  // start-up reconciliation found nothing to rebuild.
  const after = {
    stats: await localIndex(app, 'stats'),
    blocks: await localIndex(app, 'noteBlocks', 'alpha'),
    backlinks: await localIndex(app, 'backlinks', 'beta'),
  };
  expect(after.stats.createdAt).toBe(before.stats.createdAt);
  expect(after.blocks.map((b: any) => b.id)).toEqual(before.blocks.map((b: any) => b.id));
  expect(after.backlinks).toEqual([{ sourceId: 'alpha', sourceName: 'Alpha' }]);
  // `locked` never reached the IndexedDB cache, so reconciliation dropped it.
  expect(await localIndex(app, 'noteBlocks', 'locked')).toEqual([]);
});

test('the backlinks panel lists a [[Title]] link, read from SQL', async ({ app }) => {
  await createNote(app, 'Beta', 'Target note.');
  await createNote(app, 'Alpha', 'See [[Beta]] for details.');
  await expect
    .poll(async () => (await localIndex(app, 'backlinks', 'beta'))?.length)
    .toBe(1);

  await sidebarNotes(app, 'Beta').first().click();
  const panel = app.getByTestId('backlinks');
  await expect(panel).toHaveAttribute('data-source', 'sql');
  await expect(panel).toContainText('Alpha');
});

test('graph edges come from the SQLite index, and from parsing when it is off', async ({ app }) => {
  await createNote(app, 'Beta', 'Target note.');
  await createNote(app, 'Alpha', 'See [[Beta]].');
  await expect
    .poll(async () => (await localIndex(app, 'graphLinks'))?.map((l: any) => `${l.source}->${l.target}`))
    .toEqual(['alpha->beta']);

  await app.getByRole('button', { name: 'Graph', exact: true }).click();
  const graph = app.locator('[data-link-source]');
  await expect(graph).toHaveAttribute('data-link-source', 'sql');
  await expect(graph).toHaveAttribute('data-link-count', '1');

  await app.evaluate(() => localStorage.setItem('cloud_notes_local_index', 'off'));
  await app.reload();
  await expect(app.getByPlaceholder('Search notes...')).toBeVisible();
  if (!(await graph.isVisible())) await app.getByRole('button', { name: 'Graph', exact: true }).click();
  await expect(graph).toHaveAttribute('data-link-source', 'parsed');
  await expect(graph).toHaveAttribute('data-link-count', '1');
});
