/**
 * Per-account IndexedDB naming and auth-form validation (issue #33,
 * FIREBASE_SYNC_DESIGN.md §12).
 *
 * Before auth, the app kept one global database (`anki-web`). Each signed-in
 * account now gets its own database, so two accounts on one device keep
 * separate collections and signing out can never show the previous
 * account's decks. The pre-auth database is left untouched: on first
 * sign-in its rows are copied into the new account's database (see
 * src/ui/session.ts), and it stays behind as a backup.
 */

/** The pre-auth, local-only database. Still used by local-only mode. */
export const LEGACY_DB_NAME = 'anki-web';

/** Device-level database: the list of known accounts and the legacy-migration marker. */
export const DEVICE_META_DB_NAME = 'anki-web-meta';

/** Prefix of every per-account database name. */
export const ACCOUNT_DB_PREFIX = 'anki-web-';

async function sha256Hex(input: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const bytes = await subtle.digest('SHA-256', new TextEncoder().encode(input));
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Non-secure contexts have no subtle crypto; fall back to a deterministic
  // 64-bit hash so the name is still stable on that device. The app is
  // served over HTTPS, so this path is not expected in practice.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

/**
 * The IndexedDB database for one account: `anki-web-{sha256(uid)[:16]}`.
 * The UID itself never appears in storage metadata (design §12); the hash
 * is a stable, collision-negligible stand-in for a database name.
 */
export async function accountDbName(uid: string): Promise<string> {
  return `${ACCOUNT_DB_PREFIX}${(await sha256Hex(uid)).slice(0, 16)}`;
}

/**
 * Deletes a named IndexedDB database (account deletion, issue #35 — the
 * only operation that deletes an account's database; sign-out never
 * does). Rejects when the database is still open in another tab or the
 * delete itself fails. The caller closes its own connection first.
 */
export function deleteIndexedDatabase(dbName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB;
    if (!idb) {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    const req = idb.deleteDatabase(dbName);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error(`Could not delete database ${dbName}`));
    req.onblocked = () => reject(new Error(`Database ${dbName} is open in another tab`));
  });
}

/** True for a plausibly-shaped email address (format check only). */
export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/** Firebase Auth rejects passwords shorter than 6 characters. */
export function passwordError(password: string): string | null {
  if (password.length < 6) return 'Password must be at least 6 characters.';
  return null;
}
