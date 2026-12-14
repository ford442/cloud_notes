# Notes Storage: Backend Contract and Sync

## Overview
The `cloud_notes` app stores notes on a self-hosted Contabo VPS
(`https://storage.noahcohn.com`, overridable through the `api_url` localStorage key,
configurable in **Settings → Data**). It moved there from a Hugging Face Space for
consistent uptime, no cold starts, and full control over the data.

## The contract: REST is the single source of truth

Every note is a named object behind the REST API, and **that API is the only write path**:

| Method | Path | Used for |
|---|---|---|
| `GET` | `/api/notes/list` | the notes list (`[{ name, updated_at, size }]`) |
| `GET` | `/api/notes/read/:name` | note content |
| `POST` | `/api/notes/write/:name` — body `{ content, title }` | create and update |
| `DELETE` | `/api/notes/delete/:name` | delete (a `404` counts as already deleted) |

A write has happened when, and only when, the REST call succeeded. Every read, list and
sync comparison comes from these endpoints. The client is `src/services/notes/network.ts`;
`src/services/vpsStorageAPI.ts` delegates to the same client.

### `POST /webhook/notes` is a notification, not a write path

After a REST write succeeds, the app sends a signed, fire-and-forget event to
`/webhook/notes` (`src/services/notes/webhook.ts`): `note.created`, `note.updated`,
`note.deleted`, or `batch.sync` after a queue replay. The VPS uses these to keep its JSON
store in `notes/webhook/` and the markdown export in `notes/markdown/`
(`contabo_storage_manager/packages/python-bridge/app/webhooks.py`).

- It is never read back, so it cannot be a source of truth.
- Its failure never fails, retries, or re-queues the REST operation it describes.
- Note content in the payload is AES-GCM encrypted (`EncryptionService`).
- When `webhook_secret` is set (**Settings → Integrations**) the body is signed with
  HMAC-SHA-256 in the `X-Signature-256` header.

The earlier "dual-write bridge" treated the webhook as the future source of truth and
the REST write as legacy. That plan is retired: the app reads only through REST, so REST
stays authoritative. If the webhook export is ever no longer wanted, deleting
`webhook.ts` and its `notifyChanges` calls removes it without touching sync.

## Identity

A note's id **is its VPS object name**, exactly as the server reports it. It is used
verbatim for reads, updates and deletes: no re-slugifying, no `.md` handling, no
matching by title. A new note is written under `slugify(title)`, and the name the server
returns becomes its id.

The only other ids are temporary `offline-<uuid>` ids for notes created while the write
could not reach the server. When the queued create replays, `adoptRealId` in
`src/services/notes/replay.ts` is the single place the temp id becomes the object name.
The content, list entry, history, embedding, backlinks and any still-queued ops all move,
the mapping is recorded (`CACHE_KEYS.ID_REMAP`), and a `note-id-remapped` window event
lets the UI follow. A stale temp id resolves through that mapping.

### Display title vs. id

The id (object name) is a slug of the title the note was created with, so it is not the
title. The title is kept apart from it: every write also sends `title`, and the title shown
in the list and editor resolves in this order: the `title` the server returns on
`/api/notes/list` / `/api/notes/read/:name`, then the title cached locally when the note was
saved, then the object name. A server that ignores `title` still works, but titles then only
survive on the device that saved them; storing `title` server-side is what makes them
survive across devices.

Conflict copies made by `syncWithVps` are named `<name>-conflict-<timestamp>`, a valid
object name of their own.

## Offline queue

- Writes update IndexedDB first and report success, so the UI never waits on the network.
- A write that cannot go out directly (offline, failed, a temp id, or a note that already
  has queued ops it must not overtake) is queued in `STORE_PENDING_OPS`.
- `StorageService.syncPending()` replays the queue on start-up, on `online`, and at the
  start of **Sync with VPS**. Ops are grouped per note and collapsed into one action.
  A create followed by a delete sends nothing. Failures back off exponentially. Queued
  updates and deletes are dropped after 5 failures; a queued create is never dropped,
  because it may be the only copy of a local-only note.

## Building the list

`loadNotesList` (`src/services/notes/listing.ts`) takes the server list, applies queued ops
on top, then keeps any cached note the server does not list (the "safety valve"). It
leaves out notes queued for deletion and temp ids that already synced under their real
name. If the server cannot be reached, the cached list is returned unchanged.

## Sync with VPS

`syncWithVps` (`src/services/notes/vpsSync.ts`) drains the queue, then compares local
content with the server list by object name and `updated_at`. It pulls newer remote
notes, pushes newer local ones, forks real conflicts, and reports
`{ pulled, pushed, conflicts, errors }`. Notes that still have queued work, and temp ids,
are left to the queue, so sync cannot push an `offline-*` object or bring back a note
queued for deletion.

## Code map

| File | Owns |
|---|---|
| `src/services/api.ts` | `StorageService` facade and type re-exports |
| `src/services/notes/types.ts` | `Note`, `CloudItemMeta`, `PendingOp`, id rules |
| `src/services/notes/network.ts` | REST client, retry/timeout, content decryption |
| `src/services/notes/webhook.ts` | signed change notifications |
| `src/services/notes/cache.ts` | IndexedDB list/content, history, id migration; mirrors list/content writes into the SQLite index |
| `src/services/notes/pendingOps.ts` | queue storage, temp-id map |
| `src/services/notes/replay.ts` | queue replay |
| `src/services/notes/listing.ts` | the merged notes list |
| `src/services/notes/repository.ts` | reads and optimistic writes |
| `src/services/notes/vpsSync.ts` | pull/push reconciliation, conflict forks |
| `src/services/localdb/` | derived SQLite index of blocks and links (`docs/local-db.md`) |

## Verification
The Playwright smokes in `e2e/smoke.spec.ts` mock the REST and webhook endpoints. They
cover create/save, encryption round-trip, sync success/failure, offline create →
reconnect (no duplicate, temp id mapped), writes going to the exact object name, and a
queued delete not being resurrected by sync.
