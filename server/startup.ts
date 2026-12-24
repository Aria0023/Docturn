import type { DatabaseStorage } from "./storage.js";
import { DatabaseUnusableError } from "./db.js";

/**
 * Start-up problems explained in one plain sentence for the person running
 * the server (finding 101). Never a stack trace first; never a secret (the
 * database address is reduced to its host name).
 */

/** A deliberate refusal to start, whose message is already the explanation. */
export class StartupRefusal extends Error {}

function dbHost(): string {
  try {
    const u = new URL(process.env.DATABASE_URL ?? "");
    return u.hostname || "the configured address";
  } catch {
    return "the configured address";
  }
}

export function startupProblemSentence(err: unknown): string {
  if (err instanceof StartupRefusal || err instanceof DatabaseUnusableError) return err.message;
  const e = err as { code?: string; message?: string } | null;
  const code = String(e?.code ?? "");
  const msg = String(e?.message ?? "");
  if (process.env.DATABASE_URL) {
    if (code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "EHOSTUNREACH" || /connect ECONNREFUSED|timeout/i.test(msg)) {
      return `the database at ${dbHost()} could not be reached. Check that it is running and that DATABASE_URL points at it.`;
    }
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      return `the database host ${dbHost()} could not be found. Check the address in DATABASE_URL.`;
    }
    if (code === "28P01" || code === "28000" || /password authentication failed/i.test(msg)) {
      return `the database at ${dbHost()} refused the user name or password in DATABASE_URL.`;
    }
    if (code === "3D000" || /database .* does not exist/i.test(msg)) {
      return `the database named in DATABASE_URL does not exist on ${dbHost()}. Create it, then start again.`;
    }
  }
  return "an unexpected error stopped start-up (details below). Nothing was changed.";
}

/** Is there at least one active operator (developer) account? */
export async function operatorAccountExists(s: DatabaseStorage): Promise<boolean> {
  for (const org of await s.listOrganizations()) {
    const users = await s.listUsers(org.id);
    if (users.some((u) => u.role === "developer" && !u.disabledAt)) return true;
  }
  return false;
}
