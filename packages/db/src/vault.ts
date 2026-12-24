/**
 * Symmetric vault for secrets that must be RECOVERABLE.
 *
 * Used for two things: webhook signing secrets (we must produce HMACs with
 * them) and bring-your-own gateway credentials (we must authenticate as the
 * merchant). Both are cases where hashing is not an option.
 *
 * AES-256-GCM: authenticated encryption, so a tampered ciphertext fails to
 * decrypt rather than yielding garbage that gets used as a key.
 *
 * The key lives in the environment, outside the database. That is the whole
 * security property: a stolen database dump does not yield signing secrets.
 * It is NOT protection against a compromised application server, which by
 * definition holds the key — for that you want KMS, where the key never leaves
 * the HSM and every decryption is logged. This interface is deliberately the
 * same shape, so swapping in KMS later is a change to this file alone.
 */

import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;  // 96 bits, the GCM standard
const TAG_LENGTH = 16;

export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultError';
  }
}

export interface Sealed {
  readonly ciphertext: Buffer;
  /** Which key sealed this. Lets you rotate without re-encrypting everything at once. */
  readonly keyId: string;
}

export class Vault {
  private readonly key: Buffer;
  readonly keyId: string;

  constructor(base64Key: string) {
    if (!base64Key) {
      throw new VaultError(
        'CREDENTIAL_VAULT_KEY is not set. Generate one with:\n' +
          '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"',
      );
    }

    const key = Buffer.from(base64Key, 'base64');
    if (key.length !== 32) {
      throw new VaultError(`CREDENTIAL_VAULT_KEY must decode to 32 bytes, got ${key.length}. Generate a fresh one.`);
    }

    this.key = key;
    // A fingerprint of the key, not the key. Safe to store next to ciphertext
    // and to log; identifies which key sealed a given value.
    this.keyId = createHash('sha256').update(key).digest('hex').slice(0, 16);
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): Vault {
    return new Vault(env.CREDENTIAL_VAULT_KEY ?? '');
  }

  /** Layout: [12-byte IV][16-byte auth tag][ciphertext]. */
  seal(plaintext: string): Sealed {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return { ciphertext: Buffer.concat([iv, tag, encrypted]), keyId: this.keyId };
  }

  open(sealed: Buffer, keyId?: string): string {
    if (keyId && keyId !== this.keyId) {
      // Sealed under a different key. Silently returning garbage would be far
      // worse — you would sign webhooks with the wrong secret and every
      // merchant's verification would start failing for no visible reason.
      throw new VaultError(
        `This value was sealed with key ${keyId} but the configured key is ${this.keyId}. ` +
          'Has CREDENTIAL_VAULT_KEY changed? Rotating it requires re-sealing every stored secret.',
      );
    }

    if (sealed.length < IV_LENGTH + TAG_LENGTH) {
      throw new VaultError('Ciphertext is too short to be valid.');
    }

    const iv = sealed.subarray(0, IV_LENGTH);
    const tag = sealed.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const body = sealed.subarray(IV_LENGTH + TAG_LENGTH);

    const decipher = createDecipheriv(ALGORITHM, this.key, iv);
    decipher.setAuthTag(tag);

    try {
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    } catch {
      // GCM authentication failed: wrong key, or the ciphertext was modified.
      throw new VaultError('Decryption failed — wrong key, or the stored value has been tampered with.');
    }
  }

  sealJson(value: Record<string, string>): Sealed {
    return this.seal(JSON.stringify(value));
  }

  openJson(sealed: Buffer, keyId?: string): Record<string, string> {
    return JSON.parse(this.open(sealed, keyId)) as Record<string, string>;
  }
}
