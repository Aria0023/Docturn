import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { credentialKeyState } from "../integrations/crypto.js";
import { getDb } from "../db.js";

/**
 * Two-step (TOTP) secrets at rest (finding 95). A database backup must not be
 * enough to mint a director's or the operator's sign-in codes, so each secret
 * is sealed with a key held OUTSIDE the database:
 *
 *   key     a subkey of INTEGRATION_KEY (HKDF-SHA256, its own salt/info, so it
 *           is never the integration-credential key itself);
 *   cipher  AES-256-GCM, fresh 96-bit IV, full 128-bit tag;
 *   AAD     "docturn-mfa:<userId>" — a sealed secret copied onto another
 *           person's row fails to open.
 *
 * Stored in the same text column as `enc:v1:<iv>:<tag>:<ciphertext>`
 * (base64). A plain value (written before this, or on a synthetic demo with
 * no INTEGRATION_KEY) still reads, and sealPlainMfaSecrets() seals every such
 * row at start-up once a key is present. A real-patient server cannot start
 * without INTEGRATION_KEY (server/phi-preflight.ts), so there every secret is
 * sealed. Nothing here logs a secret.
 */
const PREFIX = "enc:v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function mfaKey(): Buffer | null {
  const k = credentialKeyState();
  if (!k.ok) return null;
  return Buffer.from(hkdfSync("sha256", k.key, "docturn/mfa-secrets", "aes-256-gcm/v1", 32));
}

const aad = (userId: number) => Buffer.from(`docturn-mfa:${userId}`, "utf8");

export function isSealedMfaSecret(v: string | null | undefined): boolean {
  return typeof v === "string" && v.startsWith(PREFIX);
}

/** Seal a secret for one user; returned as-is when no key is configured. */
export function sealMfaSecret(userId: number, secret: string): string {
  if (isSealedMfaSecret(secret)) return secret;
  const key = mfaKey();
  if (!key) return secret;
  const iv = randomBytes(IV_BYTES);
  const c = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  c.setAAD(aad(userId));
  const ct = Buffer.concat([c.update(secret, "utf8"), c.final()]);
  return PREFIX + [iv, c.getAuthTag(), ct].map((b) => b.toString("base64")).join(":");
}

/** Open a stored value (plain values pass through). Throws when it cannot be opened. */
export function openMfaSecret(userId: number, stored: string): string {
  if (!isSealedMfaSecret(stored)) return stored;
  const key = mfaKey();
  if (!key) throw new Error("mfa_secret_key_missing");
  const [ivB, tagB, ctB] = stored.slice(PREFIX.length).split(":");
  const iv = Buffer.from(ivB ?? "", "base64");
  const tag = Buffer.from(tagB ?? "", "base64");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("mfa_secret_corrupt");
  const d = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  d.setAAD(aad(userId));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(Buffer.from(ctB ?? "", "base64")), d.final()]).toString("utf8");
}

/**
 * Start-up migration: seal every plain secret (live and pending). Returns how
 * many rows changed; 0 when no key is configured. Idempotent.
 */
export async function sealPlainMfaSecrets(): Promise<number> {
  if (!mfaKey()) return 0;
  const res = (await getDb().execute(
    sql`SELECT user_id, secret, pending_secret FROM mfa_credentials WHERE secret NOT LIKE 'enc:v1:%' OR (pending_secret IS NOT NULL AND pending_secret NOT LIKE 'enc:v1:%')`,
  )) as unknown as { rows: Array<{ user_id: number; secret: string; pending_secret: string | null }> };
  let n = 0;
  for (const r of res.rows) {
    const secret = sealMfaSecret(r.user_id, r.secret);
    const pending = r.pending_secret == null ? null : sealMfaSecret(r.user_id, r.pending_secret);
    await getDb().execute(sql`UPDATE mfa_credentials SET secret = ${secret}, pending_secret = ${pending} WHERE user_id = ${r.user_id}`);
    n++;
  }
  return n;
}
