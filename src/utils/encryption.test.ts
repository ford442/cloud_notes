import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DECRYPTION_FAILED,
  detectEnvelope,
  EncryptionService,
  isLockedNote,
  VaultLockedError,
} from './encryption';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('sessionStorage', memoryStorage());
});

/** The old utils/crypto.ts envelope: base64(salt | iv | ciphertext) between markers. */
async function legacyEnvelope(text: string, password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await EncryptionService.deriveKey(password, salt);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)),
  );
  const blob = btoa(String.fromCharCode(...salt, ...iv, ...ct));
  return `---ENCRYPTED_V1---\n${blob}\n---ENCRYPTED_V1---`;
}

const SECRET = 'line one\nünï 🎉';

describe('ENC:v1: envelopes', () => {
  it('round-trips a vault envelope', async () => {
    const sealed = await EncryptionService.encrypt(SECRET);
    expect(sealed).toMatch(/^ENC:v1:[^:]+:[^:]+:[^:]+$/);
    expect(detectEnvelope(sealed)).toBe('vault');
    expect(isLockedNote(sealed)).toBe(false);
    expect(await EncryptionService.decrypt(sealed)).toBe(SECRET);
  });

  it('round-trips a per-note envelope, which the vault leaves alone', async () => {
    const sealed = await EncryptionService.encryptNote(SECRET, 'hunter2');
    expect(sealed.startsWith('ENC:v1:note:')).toBe(true);
    expect(detectEnvelope(sealed)).toBe('note');
    expect(await EncryptionService.decryptOrThrow(sealed)).toBe(sealed);
    expect(await EncryptionService.decryptNote(sealed, 'hunter2')).toBe(SECRET);
    await expect(EncryptionService.decryptNote(sealed, 'wrong')).rejects.toThrow();
  });

  it('uses a fresh salt and IV each time', async () => {
    const a = await EncryptionService.encryptNote(SECRET, 'p');
    const b = await EncryptionService.encryptNote(SECRET, 'p');
    expect(a).not.toBe(b);
  });

  it('falls back to the previous key after an interrupted rotation', async () => {
    EncryptionService.setPassword('old');
    const sealed = await EncryptionService.encrypt(SECRET);
    EncryptionService.setPassword('new');
    expect(await EncryptionService.decrypt(sealed)).toBe(SECRET);
    EncryptionService.clearPreviousPassword();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await EncryptionService.decrypt(sealed)).toBe(DECRYPTION_FAILED);
  });

  it('refuses to invent a key for a locked session-only vault', async () => {
    EncryptionService.setKeyPersisted(false);
    expect(EncryptionService.isVaultUnlocked()).toBe(false);
    await expect(EncryptionService.encrypt(SECRET)).rejects.toThrow(VaultLockedError);
  });

  it('passes plaintext through', async () => {
    expect(detectEnvelope('# A note')).toBeNull();
    expect(await EncryptionService.decryptOrThrow('# A note')).toBe('# A note');
    await expect(EncryptionService.decryptNote('# A note', 'p')).rejects.toThrow('not encrypted');
  });
});

describe('legacy ---ENCRYPTED_V1--- envelope', () => {
  it('is still read', async () => {
    const sealed = await legacyEnvelope(SECRET, 'old-pass');
    expect(detectEnvelope(sealed)).toBe('legacy-note');
    expect(isLockedNote(sealed)).toBe(true);
    expect(await EncryptionService.decryptNote(sealed, 'old-pass')).toBe(SECRET);
    await expect(EncryptionService.decryptNote(sealed, 'wrong')).rejects.toThrow();
  });

  it('is read through the escaping and HTML wrapping editors applied to it', async () => {
    const [marker, blob] = (await legacyEnvelope(SECRET, 'p')).split('\n');
    for (const wrapped of [
      `\\---ENCRYPTED\\_V1---\n${blob}\n\\---ENCRYPTED\\_V1---`,
      `<p>${marker}</p><p>${blob}</p><p>${marker}</p>`,
    ]) {
      expect(await EncryptionService.decryptNote(wrapped, 'p')).toBe(SECRET);
    }
  });
});
