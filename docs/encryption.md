# Encryption

All encryption goes through `src/utils/encryption.ts` (`EncryptionService`): Web Crypto,
PBKDF2-SHA-256 (100,000 iterations, 16-byte salt) deriving an AES-GCM-256 key, 12-byte IV.
There is no second implementation; the old `src/utils/crypto.ts` is gone.

## Envelope

```
ENC:v1:<salt>:<iv>:<ciphertext>         vault-keyed
ENC:v1:note:<salt>:<iv>:<ciphertext>    per-note passphrase
```

Segments are base64 (which never contains `:`), so the `note` tag is unambiguous. The tag
tells readers which key opens the envelope: the vault key never tries a `note` envelope,
so sync, Settings rotation, RAG chat and search pass per-note ciphertext through untouched
instead of reporting a decryption failure.

### Legacy format (read-only)

```
---ENCRYPTED_V1---
<base64(salt | iv | ciphertext)>
---ENCRYPTED_V1---
```

Written by the old command-palette plugin; same primitives, different packing. It still
opens (the parser tolerates the escaping and HTML the editors used to add around it).
**Decrypt Note** removes the encryption as before; **Upgrade Note Encryption Format** asks
for the password and re-saves the note as `ENC:v1:note:` with the same password. Nothing
is upgraded without the user's password, so there is no silent migration.

## Keying modes

| Mode | Key | Used by |
|---|---|---|
| vault | Settings → Security key; auto-generated on first use when remembered | webhook payloads, `ENC:v1:` content read from the VPS, key rotation, RAG chat |
| per-note | passphrase typed into the command palette's **Encrypt Note** / **Decrypt Note** | single notes |

**Remember the key on this device** (Settings → Security) chooses where the vault key lives:

- on: `localStorage` (`cloud_notes_encryption_key`), the previous behaviour;
- off: `sessionStorage` only, never `localStorage`. A new tab starts locked:
  `EncryptionService.getOrInitPassword()` throws `VaultLockedError` rather than generating
  a new key (which would silently fork your key), webhook payloads are skipped rather than
  sent in plaintext, and Settings shows an **Unlock** button that checks the key against a
  note on the server when it can.

Per-note passphrases are never stored.

## What this protects against

- **Per-note mode is end-to-end**: the VPS, the webhook export and the local cache only ever
  hold the `ENC:v1:note:` envelope. Losing the passphrase loses the note.
- **Vault mode is not end-to-end against XSS**: any script running in the page can read the
  key from `localStorage`/`sessionStorage`. It protects the webhook export and any `ENC:v1:`
  content at rest on the server. Note that the REST write path stores note content as
  given, so vault encryption only covers content that was rotated or written already
  encrypted.

True E2EE means the server stores ciphertext only. Anything that needs the plaintext must
then run on the client, after decryption: semantic embeddings (`SemanticService.indexNote`)
and RAG chat skip encrypted content, and full-text search over a locked note sees only its
title.
