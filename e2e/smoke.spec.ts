import type { Page } from '@playwright/test';
import { test, expect, toast, sidebarNotes } from './fixtures';

/**
 * Smoke coverage for cloud-notes. These are deliberately shallow: each one
 * proves a major surface still mounts and its primary interaction works.
 * The VPS notes host and GCS are mocked in `fixtures.ts`, so the suite runs
 * offline and in CI.
 */

test('app shell loads with the sidebar and rich editor mounted', async ({ app }) => {
  await expect(app.getByPlaceholder('Note Title...')).toBeVisible();
  await expect(app.getByRole('button', { name: '+ New' })).toBeVisible();

  // 'rich' is the default editor mode, so Tiptap's ProseMirror root must exist.
  await expect(app.locator('.ProseMirror').first()).toBeVisible();
  await expect(app.getByRole('button', { name: 'Rich' })).toBeVisible();
});

test('existing notes from the VPS are listed in the sidebar', async ({ app, backend }) => {
  backend.seed({
    name: 'seeded-note',
    content: '# Seeded\n\nLoaded from the mocked notes host.',
    updated_at: '2026-01-01T00:00:00.000Z',
  });

  await app.reload();
  await expect(app.getByText('seeded-note').first()).toBeVisible();
});

test('creating and saving a note writes it to the notes host', async ({ app, backend }) => {
  await app.getByRole('button', { name: '+ New' }).click();

  const title = app.getByPlaceholder('Note Title...');
  await title.fill('Smoke Test Note');

  // The simple editor is a plain textarea, which is the most stable place to
  // type note body text without depending on Tiptap's internals.
  await app.getByRole('button', { name: 'Simple' }).click();
  const body = app.getByPlaceholder('Start writing your note in Markdown...');
  await expect(body).toBeVisible();
  await body.fill('Body written by the smoke suite.');

  await app.getByRole('button', { name: 'Save Note' }).click();

  await expect
    .poll(() => [...backend.notes.keys()], { timeout: 15_000 })
    .toContain('smoke-test-note');
  expect(backend.notes.get('smoke-test-note')?.content).toContain(
    'Body written by the smoke suite.',
  );
});

test('command palette opens on Cmd/Ctrl+K and filters', async ({ app }) => {
  await app.locator('body').click();
  await app.keyboard.press('ControlOrMeta+k');

  const input = app.getByRole('dialog').getByRole('textbox');

  // Explicitly wait for the input to be attached, visible, and ready for events
  await input.waitFor({ state: 'visible', timeout: 10000 });

  // CommandPalette focuses the input from a requestAnimationFrame
  // after opening; typing before that lands would be silently discarded. (No longer true, but focus still happens async)
  await expect(input).toBeFocused();

  await expect(app.getByText('New Note')).toBeVisible();

  // Now fill the input safely
  await input.fill('backlinks');
  await expect(app.getByText('Show Backlinks')).toBeVisible();
  await expect(app.getByText('New Note')).toBeHidden();

  await app.keyboard.press('Escape');
  await expect(input).toBeHidden();
});

test('sync control reports its result through a toast', async ({ app, backend }) => {
  backend.seed({
    name: 'remote-only-note',
    content: 'Only on the server.',
    updated_at: new Date().toISOString(),
  });

  await app.getByTitle('Sync with VPS').click();
  await expect(toast(app, /sync|pulled|pushed|up to date/i).first()).toBeVisible({
    timeout: 20_000,
  });
});

test('a failing sync surfaces an error instead of hanging', async ({ app, backend }) => {
  backend.failWith = 500;

  await app.getByTitle('Sync with VPS').click();
  await expect(toast(app, /fail|error/i).first()).toBeVisible({ timeout: 20_000 });
});

test('note content round-trips through AES-GCM encryption', async ({ app, backend }) => {
  const secret = 'classified smoke payload';

  await app.getByRole('button', { name: '+ New' }).click();
  await app.getByPlaceholder('Note Title...').fill('Encrypted Note');
  await app.getByRole('button', { name: 'Simple', exact: true }).click();
  await app.getByPlaceholder('Start writing your note in Markdown...').fill(secret);
  await app.getByRole('button', { name: 'Save Note' }).click();

  // Saving dispatches a webhook whose payload is encrypted by EncryptionService.
  await expect.poll(() => backend.webhooks.length, { timeout: 20_000 }).toBeGreaterThan(0);

  const payload = backend.webhooks[0] as { data?: { content?: string } };
  const cipher = payload?.data?.content ?? '';
  expect(cipher).toMatch(/^ENC:v1:/);
  expect(cipher).not.toContain(secret);

  // Feeding that exact ciphertext back through the read path must decrypt it,
  // which exercises both halves of the AES-GCM/PBKDF2 round-trip.
  backend.seed({
    name: 'encrypted-note',
    content: cipher,
    updated_at: new Date().toISOString(),
  });

  await app.reload();
  // Listed under the title it was saved with; the slug is only its object name.
  await app.getByText('Encrypted Note').first().click();
  await app.getByRole('button', { name: 'Simple', exact: true }).click();
  await expect(app.getByPlaceholder('Start writing your note in Markdown...')).toHaveValue(
    new RegExp(secret),
  );
});

test('effects media panel mounts and lists media', async ({ app }) => {
  await app.getByRole('button', { name: /Effects/ }).click();
  await expect(app.getByText(/smoke-sample\.png/).first()).toBeVisible({ timeout: 20_000 });
});

test('RAG chat modal opens on Cmd/Ctrl+J and accepts a question', async ({ app }) => {
  await app.locator('body').click();
  await app.keyboard.press('ControlOrMeta+j');

  await expect(app.getByText('Second Brain Q&A')).toBeVisible();

  const input = app.getByPlaceholder('Ask a question to synthesize your notes...');
  await expect(input).toBeVisible();
  await input.fill('What is in my notes?');
  await app.keyboard.press('Enter');

  // The answer needs a Transformers.js model download, which is out of scope
  // for a smoke; asserting the question was accepted into the transcript is
  // enough to prove the RAG entry point is wired up.
  await expect(app.getByText('What is in my notes?')).toBeVisible();

  await app.keyboard.press('Escape');
  await expect(app.getByText('Second Brain Q&A')).toBeHidden();
});

test('graph view mounts without crashing the app shell', async ({ app }) => {
  await app.getByRole('button', { name: 'Graph', exact: true }).click();
  await expect(app.locator('canvas').first()).toBeVisible({ timeout: 20_000 });

  await app.getByRole('button', { name: 'Rich', exact: true }).click();
  await expect(app.locator('.ProseMirror').first()).toBeVisible();
});

test('a note created offline syncs under its real name without duplicating', async ({ app, backend }) => {
  // Mount the editors first: under the dev server, lazy chunks cannot load
  // once the network is cut. Autosave only arms once the title has text.
  await expect(app.locator('.ProseMirror').first()).toBeVisible();
  await app.getByRole('button', { name: '+ New' }).click();
  await app.getByRole('button', { name: 'Simple', exact: true }).click();
  const body = app.getByPlaceholder('Start writing your note in Markdown...');
  await expect(body).toBeVisible();

  await app.context().setOffline(true);

  // The title deliberately slugs to `offline-draft`, which must not be mistaken
  // for a temporary `offline-<uuid>` id.
  await app.getByPlaceholder('Note Title...').fill('Offline Draft');
  await body.fill('Written offline.');
  await app.getByRole('button', { name: 'Save Note' }).click();

  await expect(sidebarNotes(app, 'Offline Draft')).toHaveCount(1);
  expect(backend.notes.has('offline-draft')).toBe(false);

  // Reconnecting replays the queued create; the temp id must become the real
  // object name in place rather than leave a second copy behind.
  await app.context().setOffline(false);
  await expect
    .poll(() => backend.notes.get('offline-draft')?.content ?? null, { timeout: 20_000 })
    .toContain('Written offline.');
  // The note is listed once, under the title the user typed (not its slug).
  await expect(sidebarNotes(app, 'Offline Draft')).toHaveCount(1);
  await expect(sidebarNotes(app, /offline.draft/i)).toHaveCount(1);
  expect([...backend.notes.keys()].filter(k => k.startsWith('offline-'))).toEqual(['offline-draft']);

  // A full reload rebuilds the list from cache + server: still exactly one.
  await app.reload();
  await expect(sidebarNotes(app, 'Offline Draft')).toHaveCount(1);
  await expect(sidebarNotes(app, /offline.draft/i)).toHaveCount(1);
});

test('saving a note writes to its exact object name', async ({ app, backend }) => {
  // Not a slug: the id is the object name and must be used verbatim.
  backend.seed({ name: 'My_Note', content: 'before', updated_at: '2026-01-01T00:00:00.000Z' });
  await app.reload();

  await sidebarNotes(app, 'My_Note').first().click();
  await app.getByRole('button', { name: 'Simple', exact: true }).click();
  const body = app.getByPlaceholder('Start writing your note in Markdown...');
  await expect(body).toHaveValue('before');
  await body.fill('after');
  await app.getByRole('button', { name: 'Save Note' }).click();

  await expect.poll(() => backend.notes.get('My_Note')?.content, { timeout: 15_000 }).toBe('after');
  expect(backend.notes.has('my-note')).toBe(false);
});

async function saveNoteTitled(app: Page, title: string) {
  await app.getByRole('button', { name: '+ New' }).click();
  await app.getByPlaceholder('Note Title...').fill(title);
  await app.getByRole('button', { name: 'Simple' }).click();
  await app.getByPlaceholder('Start writing your note in Markdown...').fill('Body.');
  await app.getByRole('button', { name: 'Save Note' }).click();
}

test('the display title survives a reload when the server only stores the slug', async ({ app, backend }) => {
  await saveNoteTitled(app, 'Tester Bot test');
  await expect.poll(() => [...backend.notes.keys()], { timeout: 15_000 }).toContain('tester-bot-test');
  await expect(toast(app, /created successfully/i).first()).toBeVisible();
  // The title is kept apart from the object name and sent along with the write.
  expect(backend.notes.get('tester-bot-test')?.title).toBe('Tester Bot test');

  await app.reload();
  await expect(sidebarNotes(app, 'Tester Bot test')).toHaveCount(1);
  await expect(sidebarNotes(app, 'tester-bot-test')).toHaveCount(0);
});

test('the display title comes back from a server that stores it', async ({ app, backend }) => {
  backend.storesTitles = true;
  backend.seed({
    name: 'tester-bot-test',
    title: 'Tester Bot test',
    content: 'stored elsewhere',
    updated_at: '2026-01-01T00:00:00.000Z',
  });
  await app.reload();
  await expect(sidebarNotes(app, 'Tester Bot test')).toHaveCount(1);

  await sidebarNotes(app, 'Tester Bot test').first().click();
  await expect(app.getByPlaceholder('Note Title...')).toHaveValue('Tester Bot test');
});

test('a queued delete is not resurrected by Sync with VPS', async ({ app, backend }) => {
  backend.seed({ name: 'doomed-note', content: 'delete me', updated_at: '2026-01-01T00:00:00.000Z' });
  await app.reload();
  await sidebarNotes(app, 'doomed-note').first().click();

  // The server refuses deletes, so the delete has to wait in the queue.
  backend.failRequest = (method) => (method === 'DELETE' ? 500 : null);
  await app.getByRole('button', { name: 'Delete', exact: true }).click();
  await app.getByRole('button', { name: 'Confirm' }).click();
  await expect(sidebarNotes(app, 'doomed-note')).toHaveCount(0);

  // A full sync sees the note on the server but must leave it to the queue.
  await app.getByTitle('Sync with VPS').click();
  await expect(toast(app, /synced|sync completed/i).first()).toBeVisible({ timeout: 20_000 });
  await expect(sidebarNotes(app, 'doomed-note')).toHaveCount(0);
  expect(backend.notes.has('doomed-note')).toBe(true);

  // Once the server accepts deletes, the queued delete goes through.
  backend.failRequest = null;
  await expect
    .poll(
      async () => {
        await app.getByTitle('Sync with VPS').click();
        return backend.notes.has('doomed-note');
      },
      { timeout: 30_000, intervals: [3_000] },
    )
    .toBe(false);
  await expect(sidebarNotes(app, 'doomed-note')).toHaveCount(0);
});
