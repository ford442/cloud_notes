/// <reference types="node" />
import { readFileSync } from 'node:fs';
import * as SQLite from 'wa-sqlite';
// The synchronous build with an in-memory database: no IndexedDB, no worker.
import SQLiteESMFactory from 'wa-sqlite/dist/wa-sqlite.mjs';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS, SCHEMA_VERSION, titleKey } from './schema';

let sqlite3: ReturnType<typeof SQLite.Factory>;
let db: number;

beforeAll(async () => {
  const wasm = new URL('../../../node_modules/wa-sqlite/dist/wa-sqlite.wasm', import.meta.url);
  sqlite3 = SQLite.Factory(await SQLiteESMFactory({ wasmBinary: readFileSync(wasm) }));
});

async function rows(sql: string): Promise<unknown[][]> {
  const out: unknown[][] = [];
  await sqlite3.exec(db, sql, row => out.push([...row]));
  return out;
}

/** What localdb.worker.ts does on open. */
async function migrate() {
  const [[version]] = await rows('PRAGMA user_version');
  for (let v = Number(version); v < MIGRATIONS.length; v++) {
    await sqlite3.exec(db, MIGRATIONS[v]);
    await sqlite3.exec(db, `PRAGMA user_version = ${v + 1}`);
  }
}

const addNote = (id: string, name: string, inList = 1) =>
  sqlite3.exec(
    db,
    `INSERT INTO notes (id, list_name, title_key, in_list) VALUES ('${id}', '${name}', '${titleKey(name)}', ${inList})`,
  );
const addLink = (from: string, target: string) =>
  sqlite3.exec(
    db,
    `INSERT INTO links (from_id, target, target_key, kind) VALUES ('${from}', '${target}', '${titleKey(target)}', 'wiki')`,
  );
const resolved = () => rows('SELECT target, to_id FROM resolved_links ORDER BY target');

beforeEach(async () => {
  db = await sqlite3.open_v2(':memory:');
  await sqlite3.exec(db, 'PRAGMA foreign_keys = ON');
  await migrate();
});

afterEach(async () => {
  await sqlite3.close(db);
});

describe('MIGRATIONS', () => {
  it('brings an empty database to the current version, once', async () => {
    await migrate();
    expect(await rows('PRAGMA user_version')).toEqual([[SCHEMA_VERSION]]);
    const names = await rows(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name`);
    expect(names.flat()).toEqual(['blocks', 'links', 'meta', 'notes', 'resolved_links']);
  });

  it('deletes a note’s blocks and links with it', async () => {
    await addNote('a', 'Alpha');
    await sqlite3.exec(
      db,
      `INSERT INTO blocks (id, note_id, type, position, depth, start_line, content, text, updated_at)
       VALUES ('b1', 'a', 'paragraph', 0, 0, 0, 'x', 'x', 0)`,
    );
    await addLink('a', 'Beta');
    await sqlite3.exec(db, `DELETE FROM notes WHERE id = 'a'`);
    expect(await rows('SELECT (SELECT COUNT(*) FROM blocks), (SELECT COUNT(*) FROM links)')).toEqual([[0, 0]]);
  });
});

describe('resolved_links', () => {
  it('matches an id first, then a display name ignoring case', async () => {
    await addNote('a', 'Alpha');
    await addNote('beta-id', 'Beta');
    await addNote('Beta', 'Something else');
    await addNote('g', 'Gamma');
    for (const target of ['Beta', 'GAMMA', 'Missing']) await addLink('a', target);
    expect(await resolved()).toEqual([['Beta', 'Beta'], ['GAMMA', 'g'], ['Missing', null]]);
  });

  it('prefers a listed note among equal names', async () => {
    await addNote('a', 'Alpha');
    await addNote('1-cached-only', 'Twin', 0);
    await addNote('2-listed', 'Twin');
    await addLink('a', 'twin');
    expect(await resolved()).toEqual([['twin', '2-listed']]);
  });
});
