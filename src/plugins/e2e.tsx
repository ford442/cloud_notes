import type { Plugin } from '../services/plugin';
import { EncryptionService, detectEnvelope, isLockedNote } from '../utils/encryption';

/**
 * Per-note passphrase encryption. Uses the same EncryptionService and envelope
 * as the storage path (`ENC:v1:note:...`); notes locked by the old
 * `---ENCRYPTED_V1---` format still open, and can be upgraded in place.
 */
export const E2EPlugin: Plugin = {
  id: 'e2ee',
  name: 'End-to-End Encryption',
  init: (ctx) => {
    ctx.registerAction({
      id: 'encrypt-note',
      title: 'Encrypt Note',
      section: 'Security',
      icon: <span className="text-lg">🔒</span>,
      perform: async () => {
        const note = ctx.getCurrentNote();
        if (!note || !note.content) {
          ctx.alert('No content to encrypt.');
          return;
        }
        if (isLockedNote(note.content)) {
          ctx.alert('This note is already encrypted.');
          return;
        }

        const password = await ctx.prompt('Enter a strong password to encrypt this note:');
        if (!password) return;

        try {
          const locked = await EncryptionService.encryptNote(note.content, password);
          await ctx.updateNote({ content: locked });
          ctx.alert('Note encrypted successfully. Do not forget your password!');
        } catch (error: any) {
          ctx.alert(`Encryption failed: ${error.message}`);
        }
      }
    });

    ctx.registerAction({
      id: 'decrypt-note',
      title: 'Decrypt Note',
      section: 'Security',
      icon: <span className="text-lg">🔓</span>,
      perform: async () => {
        const note = ctx.getCurrentNote();
        if (!note || !note.content) {
          ctx.alert('No content to decrypt.');
          return;
        }
        if (!isLockedNote(note.content)) {
          ctx.alert('This note is not encrypted.');
          return;
        }

        const password = await ctx.prompt('Enter your password to decrypt this note:');
        if (!password) return;

        let plaintext: string;
        try {
          plaintext = await EncryptionService.decryptNote(note.content, password);
        } catch {
          ctx.alert('Decryption failed: incorrect password or corrupted data.');
          return;
        }
        await ctx.updateNote({ content: plaintext });
        ctx.alert('Note decrypted successfully.');
      }
    });

    ctx.registerAction({
      id: 'upgrade-note-encryption',
      title: 'Upgrade Note Encryption Format',
      section: 'Security',
      icon: <span className="text-lg">🔐</span>,
      perform: async () => {
        const note = ctx.getCurrentNote();
        if (!note || detectEnvelope(note.content) !== 'legacy-note') {
          ctx.alert('This note is not in the old encryption format.');
          return;
        }

        const password = await ctx.prompt(
          'This note uses the old encryption format. Enter its password to re-encrypt it in the current format:'
        );
        if (!password) return;

        let plaintext: string;
        try {
          plaintext = await EncryptionService.decryptNote(note.content, password);
        } catch {
          ctx.alert('Decryption failed: incorrect password or corrupted data.');
          return;
        }
        await ctx.updateNote({ content: await EncryptionService.encryptNote(plaintext, password) });
        ctx.alert('Note re-encrypted in the current format. Its password is unchanged.');
      }
    });
  }
};
