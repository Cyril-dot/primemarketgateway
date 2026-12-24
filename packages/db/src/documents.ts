/**
 * Document storage.
 *
 * Holds photographs of faces and national ID cards, which is sensitive
 * personal data under the Data Protection Act, 2012. Three rules follow,
 * and they are enforced here rather than written down somewhere:
 *
 *   1. Bytes are encrypted before they touch a disk.
 *   2. Nothing is read without an audited reason.
 *   3. Everything has a deletion date.
 *
 * The backend is an interface because local disk is fine for development
 * and wrong for production. Swapping in S3, R2 or Supabase Storage should
 * be one class, not a refactor.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Vault } from "./vault.js";

export interface StoredObject {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  keyId: string;
  /** Which backend holds the bytes — recorded on the kyb_documents row. */
  backend: string;
}

/**
 * The tagged-template surface of the Neon client, narrowed to what
 * document storage needs. Structural, so tests can fake it without
 * a database.
 */
export type DocumentSql = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<unknown>;

export interface StorageBackend {
  readonly name: string;
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
}

/**
 * Local filesystem. Development, and small single-server deployments.
 *
 * Keys are random rather than derived from the merchant or applicant, so
 * the path on disk reveals nothing about whose document it is. A directory
 * listing is not a customer list.
 */
export class LocalStorage implements StorageBackend {
  readonly name = "local";

  constructor(private readonly root: string) {}

  private path(key: string): string {
    // Reject traversal outright rather than sanitising. A key we did not
    // generate is a bug or an attack, and neither should be repaired.
    if (key.includes("..") || key.startsWith("/")) {
      throw new Error("Invalid storage key.");
    }
    const full = resolve(join(this.root, key));
    if (!full.startsWith(resolve(this.root))) {
      throw new Error("Storage key escapes the root.");
    }
    return full;
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, bytes, { mode: 0o600 });
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async remove(key: string): Promise<void> {
    await unlink(this.path(key)).catch(() => {
      /* already gone is the desired end state */
    });
  }
}

/**
 * Postgres (migration 042, document_blobs). The production backend:
 * local disk does not survive a redeploy on the current hosting,
 * and a Ghana Card that vanishes between upload and review is
 * worse than no upload at all.
 *
 * What lands in the table is DocumentStore's AES-256-GCM
 * ciphertext, never plaintext — the key stays in the environment,
 * so this table alone reveals nothing.
 *
 * Bytes cross the wire as hex text with an explicit ::bytea cast
 * on the way in and encode(...,'hex') on the way out. The Neon
 * HTTP driver has no unambiguous Buffer story over JSON; hex is
 * boring and exact in both directions.
 */
export class PostgresStorage implements StorageBackend {
  readonly name = "postgres";

  constructor(private readonly sql: DocumentSql) {}

  async put(key: string, bytes: Buffer): Promise<void> {
    const hex = `\\x${bytes.toString("hex")}`;
    await this.sql`
      INSERT INTO document_blobs (storage_key, ciphertext)
      VALUES (${key}, ${hex}::bytea)
      ON CONFLICT (storage_key) DO UPDATE SET ciphertext = EXCLUDED.ciphertext
    `;
  }

  async get(key: string): Promise<Buffer> {
    const rows = (await this.sql`
      SELECT encode(ciphertext, 'hex') AS ciphertext_hex
      FROM document_blobs WHERE storage_key = ${key}
    `) as Array<{ ciphertext_hex: string }>;
    if (!rows.length) throw new Error("Document not found.");
    return Buffer.from(rows[0].ciphertext_hex, "hex");
  }

  async remove(key: string): Promise<void> {
    await this.sql`
      DELETE FROM document_blobs WHERE storage_key = ${key}
    `;
  }
}

/** Documents we accept, and what each is for. */
export const DOCUMENT_TYPES = {
  ghana_card_front: "Ghana Card, front",
  ghana_card_back: "Ghana Card, back",
  selfie: "Live selfie",
  business_registration: "Business registration certificate",
  tin_certificate: "TIN certificate",
  proof_of_address: "Proof of address",
  bank_statement: "Bank statement",
} as const;

export type DocumentType = keyof typeof DOCUMENT_TYPES;

/** 8 MB. Enough for a phone photo, small enough that nobody uploads a video. */
export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

export class DocumentStore {
  /**
   * `legacyBackends` are read/remove-only fallbacks for rows written
   * before the primary backend existed (local-disk rows from before
   * migration 042). New writes always go to the primary backend;
   * reads and removals route by the storage_backend recorded on
   * the row, so an old document stays viewable and purgeable.
   */
  constructor(
    private readonly backend: StorageBackend,
    private readonly vault: Vault,
    private readonly legacyBackends: StorageBackend[] = [],
  ) {}

  /** Name of the backend new writes land on ('postgres' in production). */
  get backendName(): string {
    return this.backend.name;
  }

  private route(backendName?: string | null): StorageBackend {
    if (!backendName || backendName === this.backend.name) return this.backend;
    return this.legacyBackends.find((b) => b.name === backendName) ?? this.backend;
  }

  /**
   * Encrypt and store.
   *
   * The SHA-256 is of the PLAINTEXT, so two uploads of the same image are
   * detectable even though their ciphertexts differ. That matters: the same
   * Ghana Card appearing under two different applications is worth a look.
   */
  async put(bytes: Buffer, contentType: string): Promise<StoredObject> {
    if (bytes.length === 0) throw new Error("Empty file.");
    if (bytes.length > MAX_DOCUMENT_BYTES) {
      throw new Error(`File is too large. The limit is ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB.`);
    }
    if (!ALLOWED_MIME.has(contentType)) {
      throw new Error("Only JPEG, PNG, WebP or PDF are accepted.");
    }

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const sealed = this.vault.seal(bytes.toString("base64"));

    // Sharded two levels deep so a directory never holds a million entries.
    const id = randomUUID();
    const storageKey = `${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`;

    await this.backend.put(storageKey, sealed.ciphertext);

    return {
      storageKey, sha256, sizeBytes: bytes.length,
      keyId: sealed.keyId, backend: this.backend.name,
    };
  }

  /**
   * Decrypt and return.
   *
   * The caller is responsible for having logged WHY. This class cannot
   * enforce that, which is exactly why the route that calls it writes the
   * access log before it gets here rather than after.
   */
  async get(storageKey: string, keyId?: string, backendName?: string | null): Promise<Buffer> {
    const sealed = await this.route(backendName).get(storageKey);
    return Buffer.from(this.vault.open(sealed, keyId), "base64");
  }

  async remove(storageKey: string, backendName?: string | null): Promise<void> {
    await this.route(backendName).remove(storageKey);
  }

  /**
   * With a database handle, bytes go to Postgres (migration 042)
   * and local disk stays as the legacy read path for rows written
   * before it. Without one, local disk is all there is — fine for
   * development, and the caller decides whether that is acceptable.
   * No vault key still means no store at all, either way.
   */
  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    sql?: DocumentSql,
  ): DocumentStore | undefined {
    let vault: Vault;
    try {
      vault = Vault.fromEnv(env);
    } catch {
      // No key means no encryption, and unencrypted ID photographs on disk
      // is not a degraded mode worth offering.
      return undefined;
    }
    const root = env.DOCUMENT_STORAGE_PATH ?? "./.document-storage";
    const local = new LocalStorage(root);
    if (sql) return new DocumentStore(new PostgresStorage(sql), vault, [local]);
    return new DocumentStore(local, vault);
  }
}

/**
 * Retention purge: documents past their delete_after lose their
 * bytes and keep their row, so the audit trail (who uploaded what,
 * who viewed it, what was decided) survives the deletion.
 *
 * Idempotent and safe to run from more than one process: removing
 * already-removed bytes is a no-op on both backends, and the
 * deleted_at stamp only lands once. Returns how many documents
 * were purged in this pass.
 */
export async function purgeExpiredDocuments(
  sql: DocumentSql,
  documents: DocumentStore,
  limit = 100,
): Promise<number> {
  const rows = (await sql`
    SELECT id, storage_key, storage_backend
    FROM kyb_documents
    WHERE delete_after IS NOT NULL AND delete_after <= now()
      AND deleted_at IS NULL
    ORDER BY delete_after
    LIMIT ${limit}
  `) as Array<{ id: string; storage_key: string; storage_backend: string | null }>;

  let purged = 0;
  for (const row of rows) {
    await documents.remove(row.storage_key, row.storage_backend);
    await sql`
      UPDATE kyb_documents SET deleted_at = now()
      WHERE id = ${row.id}::uuid AND deleted_at IS NULL
    `;
    purged += 1;
  }
  return purged;
}

/**
 * Data URLs from the browser: `data:image/jpeg;base64,...`
 *
 * Parsed strictly. A permissive parser here means whatever the client sent
 * ends up on disk with a content type we invented for it.
 */
export function parseDataUrl(dataUrl: string): { bytes: Buffer; contentType: string } {
  const match = /^data:([\w/+.-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) throw new Error("Not a valid image.");
  const [, contentType, b64] = match;
  return { bytes: Buffer.from(b64, "base64"), contentType };
}
