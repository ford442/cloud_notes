// src/utils/encryption.ts
//
// The single AES-GCM-256 / PBKDF2-SHA-256 implementation of the app. Both the
// storage/sync path (vault key) and the E2E plugin (per-note passphrase) use it.
//
// Envelope (one format, two keying modes):
//
//   ENC:v1:<salt>:<iv>:<ciphertext>        vault-keyed (Settings key)
//   ENC:v1:note:<salt>:<iv>:<ciphertext>   per-note passphrase
//
// Each segment is base64; base64 has no ':' so the `note` tag is unambiguous.
// Salt is 16 bytes, IV is 12 bytes, PBKDF2 runs 100k iterations.
//
// Read-only legacy format (the old `utils/crypto.ts` per-note envelope):
//
//   ---ENCRYPTED_V1---\n<base64(salt|iv|ciphertext)>\n---ENCRYPTED_V1---
//
// It is still decrypted, with the same primitives; anything new is written in
// the `ENC:v1:note:` form. See docs/encryption.md for the threat model.

const STORAGE_KEY = 'cloud_notes_encryption_key';
const PREV_STORAGE_KEY = 'cloud_notes_prev_encryption_key';
/** '0' = session-only vault key (sessionStorage); anything else = persisted. */
const PERSIST_FLAG_KEY = 'cloud_notes_vault_persist';

const PBKDF2_ITERATIONS = 100000;
const SALT_SIZE = 16;
const IV_SIZE = 12; // AES-GCM recommendation

const VAULT_PREFIX = 'ENC:v1:';
const NOTE_PREFIX = 'ENC:v1:note:';
const LEGACY_MARKER = '---ENCRYPTED_V1---';

export const DECRYPTION_FAILED = '**Decryption Failed**: Please check your encryption key.';

export type EnvelopeKind = 'vault' | 'note' | 'legacy-note';

/** Thrown when the vault key is session-only and has not been entered yet. */
export class VaultLockedError extends Error {
  constructor() {
    super('The encryption vault is locked. Enter your key in Settings → Security.');
    this.name = 'VaultLockedError';
  }
}

function safeAtob(str: string): string {
  if (!str) return "";
  let cleaned = str.replace(/[^A-Za-z0-9+/=]/g, '').trim();

  const pad = cleaned.length % 4;
  if (pad === 1) {
    cleaned = cleaned.slice(0, -1);
  } else if (pad === 2 || pad === 3) {
    cleaned += '='.repeat(4 - pad);
  }
  return atob(cleaned);
}

const fromBase64 = (s: string) => Uint8Array.from(safeAtob(s), c => c.charCodeAt(0));

function toBase64(arr: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary);
}

// Helper to access crypto in both Browser and Node (for testing)
const getCrypto = () => {
  if (typeof window !== 'undefined' && window.crypto) return window.crypto;
  if (typeof globalThis !== 'undefined' && globalThis.crypto) return globalThis.crypto;
  throw new Error("Crypto API not available");
};

/** Normalises the start of content that an editor may have escaped or wrapped in HTML. */
function head(content: string): string {
  return content.slice(0, 256).replace(/\\/g, '').replace(/^(\s*<[^>]+>)+/, '').trim();
}

/** Which envelope, if any, `content` is. */
export function detectEnvelope(content: string | null | undefined): EnvelopeKind | null {
  if (!content) return null;
  const trimmed = content.trimStart();
  if (trimmed.startsWith(NOTE_PREFIX)) return 'note';
  if (trimmed.startsWith(VAULT_PREFIX)) return 'vault';
  if (head(content).startsWith(LEGACY_MARKER)) return 'legacy-note';
  return null;
}

/** True when the note is locked with a per-note passphrase (either format). */
export function isLockedNote(content: string | null | undefined): boolean {
  const kind = detectEnvelope(content);
  return kind === 'note' || kind === 'legacy-note';
}

interface Parts { salt: Uint8Array; iv: Uint8Array; ciphertext: Uint8Array }

function parseEnvelope(content: string): Parts {
  const kind = detectEnvelope(content);
  if (kind === 'vault' || kind === 'note') {
    const body = content.trim().slice(kind === 'note' ? NOTE_PREFIX.length : VAULT_PREFIX.length);
    const parts = body.split(':');
    if (parts.length < 3 || parts[2].length === 0) throw new Error('Invalid envelope');
    return { salt: fromBase64(parts[0]), iv: fromBase64(parts[1]), ciphertext: fromBase64(parts[2]) };
  }
  if (kind === 'legacy-note') {
    // Tolerant of the escaping/HTML wrapping the editors used to apply to it.
    const clean = content.replace(/\\/g, '');
    const match =
      clean.match(/---ENCRYPTED_V1---\s*([\s\S]*?)\s*---ENCRYPTED_V1---/) ||
      clean.match(/---ENCRYPTED_V1---\s*([\s\S]*?)\s*(?:---|<\/h2>|<\/|\n\n|$)/);
    if (!match || !match[1]) throw new Error('Invalid legacy envelope');
    const combined = fromBase64(match[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ''));
    if (combined.length <= SALT_SIZE + IV_SIZE) throw new Error('Invalid legacy envelope');
    return {
      salt: combined.slice(0, SALT_SIZE),
      iv: combined.slice(SALT_SIZE, SALT_SIZE + IV_SIZE),
      ciphertext: combined.slice(SALT_SIZE + IV_SIZE),
    };
  }
  throw new Error('Not encrypted');
}

// ── Vault key storage ───────────────────────────────────────────────────────

const isPersisted = () => localStorage.getItem(PERSIST_FLAG_KEY) !== '0';
const keyStore = (): Storage => (isPersisted() ? localStorage : sessionStorage);

export const EncryptionService = {
  // ── Vault keying ──────────────────────────────────────────────────────────

  /** Whether the vault key survives the tab (localStorage) or not (sessionStorage). */
  isKeyPersisted(): boolean {
    return isPersisted();
  },

  /**
   * Moves the vault key between localStorage and sessionStorage. Session-only
   * keeps it out of localStorage entirely; it must be re-entered in a new tab.
   */
  setKeyPersisted(persist: boolean) {
    if (persist === isPersisted()) return;
    const from = keyStore();
    const key = from.getItem(STORAGE_KEY);
    const prev = from.getItem(PREV_STORAGE_KEY);
    from.removeItem(STORAGE_KEY);
    from.removeItem(PREV_STORAGE_KEY);
    localStorage.setItem(PERSIST_FLAG_KEY, persist ? '1' : '0');
    const to = keyStore();
    if (key) to.setItem(STORAGE_KEY, key);
    if (prev) to.setItem(PREV_STORAGE_KEY, prev);
  },

  /** False only in session-only mode before the key was entered in this tab. */
  isVaultUnlocked(): boolean {
    return isPersisted() || !!sessionStorage.getItem(STORAGE_KEY);
  },

  /**
   * The vault key. A persisted vault generates one on first use; a session-only
   * vault never does (that would silently fork the key) and throws instead.
   */
  getOrInitPassword(): string {
    const store = keyStore();
    let pass = store.getItem(STORAGE_KEY);
    if (!pass) {
      if (!isPersisted()) throw new VaultLockedError();
      pass = this.generateRandomPassword();
      store.setItem(STORAGE_KEY, pass);
    }
    return pass;
  },

  /** Unlocks a session-only vault (or replaces the key) without recording a previous key. */
  unlockVault(pass: string) {
    keyStore().setItem(STORAGE_KEY, pass);
  },

  setPassword(pass: string) {
    const store = keyStore();
    const current = store.getItem(STORAGE_KEY);
    if (current && current !== pass) {
      this.setPreviousPassword(current);
    }
    store.setItem(STORAGE_KEY, pass);
  },

  getPreviousPassword(): string | null {
    return keyStore().getItem(PREV_STORAGE_KEY);
  },

  setPreviousPassword(pass: string) {
    keyStore().setItem(PREV_STORAGE_KEY, pass);
  },

  clearPreviousPassword() {
    keyStore().removeItem(PREV_STORAGE_KEY);
  },

  generateRandomPassword(): string {
    const array = new Uint8Array(16);
    getCrypto().getRandomValues(array);
    return toBase64(array);
  },

  // ── Primitives ────────────────────────────────────────────────────────────

  async deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
    const crypto = getCrypto();
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      { name: "PBKDF2" },
      false,
      ["deriveKey"]
    );

    return crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: salt as BufferSource,
        iterations: PBKDF2_ITERATIONS,
        hash: "SHA-256"
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  },

  /** Encrypts `text` into an `ENC:v1:` envelope tagged with its keying mode. */
  async seal(text: string, password: string, mode: 'vault' | 'note'): Promise<string> {
    const crypto = getCrypto();
    const salt = crypto.getRandomValues(new Uint8Array(SALT_SIZE));
    const iv = crypto.getRandomValues(new Uint8Array(IV_SIZE));
    const key = await this.deriveKey(password, salt);
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(text)
    );
    const prefix = mode === 'note' ? NOTE_PREFIX : VAULT_PREFIX;
    return `${prefix}${toBase64(salt)}:${toBase64(iv)}:${toBase64(new Uint8Array(encrypted))}`;
  },

  /** Decrypts any supported envelope with `password`. Throws on a wrong key or bad data. */
  async open(content: string, password: string): Promise<string> {
    const { salt, iv, ciphertext } = parseEnvelope(content);
    const key = await this.deriveKey(password, salt);
    const decrypted = await getCrypto().subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ciphertext as BufferSource
    );
    return new TextDecoder().decode(decrypted);
  },

  // ── Vault mode (storage/sync) ─────────────────────────────────────────────

  /** Encrypts with the vault key (or `customPassword`). Throws VaultLockedError if locked. */
  async encrypt(text: string, customPassword?: string): Promise<string> {
    if (!text) return '';
    return this.seal(text, customPassword || this.getOrInitPassword(), 'vault');
  },

  /**
   * Decrypts a vault envelope, falling back to the previous key after an
   * interrupted rotation. Plaintext and per-note envelopes pass through
   * unchanged: the vault key cannot (and must not try to) open those.
   * Throws when decryption fails.
   */
  async decryptOrThrow(content: string, customPassword?: string): Promise<string> {
    if (detectEnvelope(content) !== 'vault') return content;
    try {
      return await this.open(content, customPassword || this.getOrInitPassword());
    } catch (e) {
      if (e instanceof VaultLockedError || customPassword) throw e;
      const prev = this.getPreviousPassword();
      if (prev) return await this.open(content, prev);
      throw e;
    }
  },

  /** Like decryptOrThrow, but returns DECRYPTION_FAILED instead of throwing. */
  async decrypt(content: string, customPassword?: string): Promise<string> {
    try {
      return await this.decryptOrThrow(content, customPassword);
    } catch (e) {
      console.error("Decryption failed", e);
      return DECRYPTION_FAILED;
    }
  },

  /** True if `password` opens `sample`, or if `sample` is not vault-encrypted. */
  async verifyPassword(password: string, sample: string): Promise<boolean> {
    if (detectEnvelope(sample) !== 'vault') return true;
    try {
      await this.open(sample, password);
      return true;
    } catch {
      return false;
    }
  },

  // ── Per-note mode (E2E plugin) ────────────────────────────────────────────

  /** Locks a note's content with its own passphrase. */
  async encryptNote(text: string, password: string): Promise<string> {
    return this.seal(text, password, 'note');
  },

  /** Unlocks a per-note envelope, new or legacy. Throws on a wrong passphrase. */
  async decryptNote(content: string, password: string): Promise<string> {
    if (!isLockedNote(content)) throw new Error('This note is not encrypted.');
    return this.open(content, password);
  },
};
