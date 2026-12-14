// src/services/localdb/schema.ts
// The local SQLite schema. `PRAGMA user_version` records how many migrations
// have run; each entry below runs once, in order, inside a transaction.
//
// Everything here is derived from the IndexedDB note cache (src/utils/db.ts),
// which stays the local source of truth during the dual-write phase: dropping
// this database loses nothing, the next start rebuilds it.

export const MIGRATIONS: string[] = [
  // v1: notes, blocks, links.
  `
  CREATE TABLE notes (
    id           TEXT PRIMARY KEY,           -- VPS object name, or offline-<uuid> until replay
    title        TEXT NOT NULL DEFAULT '',   -- title stored with the note's content
    list_name    TEXT NOT NULL DEFAULT '',   -- display name in the cached notes list
    title_key    TEXT NOT NULL DEFAULT '',   -- trimmed, lower-cased display name, for [[Title]] links
    subject      TEXT NOT NULL DEFAULT '',
    section      TEXT NOT NULL DEFAULT '',
    tags         TEXT NOT NULL DEFAULT '',
    in_list      INTEGER NOT NULL DEFAULT 0, -- present in the cached notes list
    has_content  INTEGER NOT NULL DEFAULT 0, -- content cached locally, so blocks are indexed
    encrypted    INTEGER NOT NULL DEFAULT 0, -- content is an encryption envelope: no blocks, no links
    content_hash TEXT,                       -- hash of the Markdown the blocks were built from
    word_count   INTEGER NOT NULL DEFAULT 0,
    updated_at   TEXT,
    indexed_at   INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX notes_title_key ON notes(title_key);

  CREATE TABLE blocks (
    id         TEXT PRIMARY KEY,
    note_id    TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    type       TEXT NOT NULL,
    parent_id  TEXT,
    position   INTEGER NOT NULL,
    depth      INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    content    TEXT NOT NULL,                -- exact Markdown this block owns (see BlockBridge)
    text       TEXT NOT NULL,
    props      TEXT NOT NULL DEFAULT '{}',   -- JSON: level, checked, ordered, start, lang
    checked    INTEGER,                      -- tasks only: 0 or 1
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX blocks_note ON blocks(note_id, start_line);
  CREATE INDEX blocks_tasks ON blocks(checked, note_id) WHERE type = 'task';

  CREATE TABLE links (
    from_id    TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    block_id   TEXT REFERENCES blocks(id) ON DELETE CASCADE,
    target     TEXT NOT NULL,                -- as written: a note id, or a title for [[Title]]
    target_key TEXT NOT NULL,                -- trimmed, lower-cased target
    kind       TEXT NOT NULL                 -- markdown | mention | wiki
  );
  CREATE INDEX links_from ON links(from_id);
  CREATE INDEX links_target ON links(target);
  CREATE INDEX links_target_key ON links(target_key);

  -- A link's target note: the note whose id is the target, else the first
  -- note whose display name matches it (how [[Title]] links are written).
  CREATE VIEW resolved_links AS
  SELECT l.from_id, l.block_id, l.kind, l.target,
         COALESCE(
           (SELECT n.id FROM notes n WHERE n.id = l.target),
           (SELECT n.id FROM notes n WHERE n.title_key = l.target_key AND n.title_key <> ''
             ORDER BY n.in_list DESC, n.id LIMIT 1)
         ) AS to_id
  FROM links l;

  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** The key used for title matching, in JS so it is Unicode-aware (SQLite's lower() is ASCII-only). */
export function titleKey(s: string | null | undefined): string {
  return (s ?? '').trim().toLowerCase();
}
