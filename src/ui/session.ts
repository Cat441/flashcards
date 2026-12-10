/**
 * Per-account session lifecycle (issue #33, FIREBASE_SYNC_DESIGN.md §12).
 *
 * Owns the current Collection and SyncClient and swaps them on sign-in,
 * sign-out, and account switch. Invariants:
 *
 * - Exactly one account's collection is open at a time. Teardown (stop the
 *   sync client, flush, dispose in-memory state, close the database) always
 *   runs before the next account's database is opened, so the UI can never
 *   show a frame of the previous account's decks.
 * - Each account gets its own IndexedDB database (`anki-web-{uid-hash}`);
 *   local-only mode uses the legacy `anki-web` database.
 * - The pre-auth local collection is claimed by the first account to sign
 *   in on the device: its rows are copied into that account's database
 *   (once, tracked in the device-level meta store) and the legacy database
 *   is left untouched as a backup. After that, local-only mode is a
 *   separate collection; edits made there do not move into any account.
 *   Nothing is ever deleted by sign-in or sign-out.
 * - A sign-out whose flush fails aborts instead of discarding unflushed
 *   changes: the old collection stays current and the caller reports it.
 * - Account deletion (deleteAccount, issue #35) is the only operation
 *   that deletes an account's database or its Firestore subtree. It is
 *   staged: subtree first, then the Auth user, then the local database.
 *   A failure in the first two stages aborts with the account signed in
 *   and its local data intact; a failure in the last stage still ends
 *   signed-out, since the account is already gone remotely.
 *
 * The module-level `col` / `syncClient` bindings are live: UI code keeps
 * importing them from here (via src/ui/state.ts) and always sees the
 * current account's objects. Tests construct their own AccountSession with
 * injected fakes and use its own accessors instead.
 */
import { Collection } from '../core/collection';
import { IdbPersistence, MemoryPersistence, STORES, type Persistence, type StoreName } from '../core/db';
import { LEGACY_DB_NAME, accountDbName, deleteIndexedDatabase } from '../core/accounts';
import { deviceMeta, type DeviceMetaLike } from '../core/deviceMeta';
import { createAuthProvider, friendlyAuthError, type AuthProvider, type AuthUser } from '../core/auth';
import { SyncClient, httpTransport, type SyncClientLike } from '../sync/client';
import { FirestoreSyncClient } from '../sync/firestoreTransport';
import { isFirebaseConfigured } from '../firebase';

export type SessionStatus = 'loading' | 'local' | 'signed-in' | 'signed-out';

export interface SessionSnapshot {
  status: SessionStatus;
  user: AuthUser | null;
  col: Collection;
  /** A sign-in error to surface on the auth screen (e.g. a failed Google redirect). */
  authError: string | null;
}

export interface SessionDeps {
  authProvider?: AuthProvider | null;
  deviceMetaStore?: DeviceMetaLike;
  /** Creates persistence for a named IndexedDB database (production: IdbPersistence). */
  createPersistence?: (dbName: string) => Persistence;
  /** Creates the sync client for a session (test seam; production default is Firestore when configured, Worker otherwise). */
  createSyncClient?: (col: Collection, user: AuthUser | null) => SyncClientLike;
  /** Deletes a named IndexedDB database (test seam; production default deletes it for real). */
  deletePersistence?: (dbName: string) => Promise<void>;
  /** Called whenever the current collection (and its sync client) changes. */
  onReplace?: (col: Collection, client: SyncClientLike) => void;
}

function rowsToPuts(rows: Record<StoreName, unknown[]>): Map<StoreName, Map<IDBValidKey, unknown>> {
  const puts = new Map<StoreName, Map<IDBValidKey, unknown>>();
  for (const store of STORES) {
    const map = new Map<IDBValidKey, unknown>();
    for (const row of rows[store] as Record<string, unknown>[]) {
      const key =
        store === 'media'
          ? (row.name as IDBValidKey)
          : store === 'meta'
            ? (row.key as IDBValidKey)
            : store === 'events'
              ? (row.eventId as IDBValidKey)
              : (row.id as IDBValidKey);
      map.set(key, row);
    }
    puts.set(store, map);
  }
  return puts;
}

export class AccountSession {
  private listeners = new Set<() => void>();
  private authProvider: AuthProvider | null;
  private meta: DeviceMetaLike;
  private createPersistence: (dbName: string) => Persistence;
  private syncClientFactory?: (col: Collection, user: AuthUser | null) => SyncClientLike;
  private deletePersistence: (dbName: string) => Promise<void>;
  private onReplace: SessionDeps['onReplace'];
  private current: SessionSnapshot;
  private syncClientInstance: SyncClientLike;
  private initDone = false;
  /** Serialises transitions so a listener event can never interleave with an explicit sign-in/out. */
  private transition: Promise<void> = Promise.resolve();

  constructor(deps: SessionDeps = {}) {
    this.authProvider = deps.authProvider !== undefined ? deps.authProvider : createAuthProvider();
    this.meta = deps.deviceMetaStore ?? deviceMeta;
    this.createPersistence = deps.createPersistence ?? ((name) => new IdbPersistence(name));
    this.syncClientFactory = deps.createSyncClient;
    this.deletePersistence = deps.deletePersistence ?? deleteIndexedDatabase;
    this.onReplace = deps.onReplace;
    const placeholder = new Collection(new MemoryPersistence());
    this.current = { status: 'loading', user: null, col: placeholder, authError: null };
    this.syncClientInstance = new SyncClient(placeholder, httpTransport);
  }

  get snapshot(): SessionSnapshot {
    return this.current;
  }

  get col(): Collection {
    return this.current.col;
  }

  get user(): AuthUser | null {
    return this.current.user;
  }

  get status(): SessionStatus {
    return this.current.status;
  }

  get syncClient(): SyncClientLike {
    return this.syncClientInstance;
  }

  /** True when Firebase Auth is configured and sign-in is available. */
  get authConfigured(): boolean {
    return this.authProvider?.configured ?? false;
  }

  getKnownAccounts() {
    return this.meta.getKnownAccounts();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const l of this.listeners) l();
  }

  private replace(snapshot: SessionSnapshot): void {
    this.current = snapshot;
    // A signed-in account with Firebase configured syncs through Firestore
    // (issue #34); every other session keeps the Worker transport, and a
    // local-only session keeps a client that never fires (startServerSync
    // returns early when neither path applies).
    this.syncClientInstance =
      this.syncClientFactory?.(snapshot.col, snapshot.user) ??
      (snapshot.user && isFirebaseConfigured()
        ? new FirestoreSyncClient(snapshot.col, snapshot.user.uid)
        : new SyncClient(snapshot.col, httpTransport));
    this.onReplace?.(snapshot.col, this.syncClientInstance);
    this.emit();
  }

  private async runTransition(fn: () => Promise<void>): Promise<void> {
    const p = this.transition.then(fn);
    this.transition = p.catch(() => {});
    await p;
  }

  /**
   * Opens the right collection for the current state: the restored account,
   * local-only mode, or the sign-in screen. Called once by main.tsx.
   */
  async init(): Promise<void> {
    if (this.initDone) return;
    this.initDone = true;
    const provider = this.authProvider;
    if (!provider || !provider.configured) {
      await this.runTransition(() => this.openLocalInner());
      return;
    }
    let redirectError: string | null = null;
    try {
      redirectError = await provider.checkRedirectError();
    } catch {
      redirectError = null;
    }
    let user: AuthUser | null = null;
    try {
      user = await provider.ready();
    } catch (err) {
      redirectError = friendlyAuthError(err);
    }
    if (user) {
      await this.runTransition(() => this.openAccountInner(user));
    } else {
      await this.runTransition(async () => {
        await this.teardownCurrent();
        const placeholder = await this.freshPlaceholder();
        this.replace({ status: 'signed-out', user: null, col: placeholder, authError: redirectError });
      });
    }
    provider.onAuthStateChanged((u) => void this.handleAuthChange(u));
  }

  async signInWithEmail(email: string, password: string): Promise<AuthUser> {
    const provider = this.requireProvider();
    const user = await provider.signInWithEmail(email.trim(), password);
    await this.runTransition(() => this.openAccountInner(user));
    return user;
  }

  async signUpWithEmail(email: string, password: string): Promise<AuthUser> {
    const provider = this.requireProvider();
    const user = await provider.signUpWithEmail(email.trim(), password);
    await this.runTransition(() => this.openAccountInner(user));
    return user;
  }

  /** Starts the Google redirect flow; the page navigates away on success. */
  async signInWithGoogle(): Promise<void> {
    await this.requireProvider().signInWithGoogle();
  }

  async signOut(): Promise<void> {
    await this.runTransition(async () => {
      if (this.current.status !== 'signed-in') return;
      const provider = this.authProvider;
      await this.teardownCurrent();
      if (provider?.configured) {
        // If this fails the local teardown already happened; the auth
        // listener reconciles on the next reload (ready() restores the user).
        await provider.signOut().catch(() => {});
      }
      const placeholder = await this.freshPlaceholder();
      this.replace({ status: 'signed-out', user: null, col: placeholder, authError: null });
    });
  }

  /**
   * Permanently deletes the signed-in account (issue #35, FIREBASE_SYNC_DESIGN.md §12-13).
   *
   * Staged, in this order:
   * 1. Stop sync, then delete the user's Firestore subtree (all nine
   *    collections). A failure here aborts with the account untouched:
   *    the Auth user still exists, the local database is intact, and
   *    sync is restarted so the user can retry.
   * 2. Delete the Firebase Auth user. A failure here (e.g. the session
   *    is too old and Firebase demands a recent sign-in) also aborts
   *    with local data intact — but the subtree is already gone, so a
   *    retry after re-signing-in finds an empty subtree and proceeds.
   * 3. Close and delete the account's local IndexedDB database, drop
   *    the account from the device's known-accounts list, and show the
   *    sign-in screen. A failure here still ends signed-out (the
   *    account is gone remotely); the local database is orphaned but
   *    unreachable, keyed as it is by the deleted account's UID, and
   *    the error is reported so the user knows.
   *
   * Returns the number of Firestore documents deleted. Never deletes
   * the legacy local-only database or any other account's data.
   */
  async deleteAccount(): Promise<{ deletedDocs: number }> {
    const user = this.current.user;
    if (this.current.status !== 'signed-in' || !user) {
      throw new Error('No account is signed in');
    }
    const dbName = await accountDbName(user.uid);
    let deletedDocs = 0;
    // Phase 1 (remote): subtree, then Auth user. Any failure restores
    // the sync client and leaves the account signed in.
    try {
      await this.runTransition(async () => {
        this.syncClientInstance.stop();
        const client = this.syncClientInstance;
        if (client.kind === 'firestore' && client.deleteAccountData) {
          deletedDocs = await client.deleteAccountData();
        }
        await this.requireProvider().deleteUser();
      });
    } catch (e) {
      await this.runTransition(async () => {
        if (this.current.status === 'signed-in') {
          this.replace({ status: 'signed-in', user, col: this.current.col, authError: null });
        }
      });
      throw e;
    }
    // Phase 2 (local): the account is gone remotely. End signed-out
    // even if a local step fails, and report the failure.
    let localError: unknown = null;
    await this.runTransition(async () => {
      try {
        await this.teardownCurrent();
      } catch (e) {
        localError = e;
      }
      // Close regardless so our own connection cannot block the delete.
      await this.current.col.close().catch(() => {});
      try {
        await this.deletePersistence(dbName);
      } catch (e) {
        if (!localError) localError = e;
      }
      try {
        await this.meta.removeAccount(user.uid);
      } catch (e) {
        if (!localError) localError = e;
      }
      const placeholder = await this.freshPlaceholder();
      this.replace({ status: 'signed-out', user: null, col: placeholder, authError: null });
    });
    if (localError) throw localError;
    return { deletedDocs };
  }

  /** Opens the legacy local-only collection. */
  async continueLocally(): Promise<void> {
    await this.runTransition(async () => {
      if (this.current.status === 'local') return;
      await this.openLocalInner();
    });
  }

  /** Shows the sign-in screen, tearing the local collection down first. */
  async showAuthScreen(): Promise<void> {
    if (!this.authConfigured) return;
    await this.runTransition(async () => {
      if (this.current.status === 'signed-out') return;
      await this.teardownCurrent();
      const placeholder = await this.freshPlaceholder();
      this.replace({ status: 'signed-out', user: null, col: placeholder, authError: null });
    });
  }

  private requireProvider(): AuthProvider {
    const provider = this.authProvider;
    if (!provider || !provider.configured) throw new Error('Firebase Auth is not configured for this install');
    return provider;
  }

  private async handleAuthChange(user: AuthUser | null): Promise<void> {
    await this.runTransition(async () => {
      if (user) {
        await this.openAccountInner(user);
      } else if (this.current.status === 'signed-in') {
        // Signed out in another tab: drop the account's collection.
        await this.teardownCurrent();
        const placeholder = await this.freshPlaceholder();
        this.replace({ status: 'signed-out', user: null, col: placeholder, authError: null });
      }
    });
  }

  private async openLocalInner(): Promise<void> {
    await this.teardownCurrent();
    const col = new Collection(this.createPersistence(LEGACY_DB_NAME));
    await col.load();
    this.replace({ status: 'local', user: null, col, authError: null });
  }

  private async openAccountInner(user: AuthUser): Promise<void> {
    if (this.current.status === 'signed-in' && this.current.user?.uid === user.uid) return;
    await this.teardownCurrent();
    const persistence = this.createPersistence(await accountDbName(user.uid));
    await this.migrateLegacyIfNeeded(user, persistence);
    const col = new Collection(persistence);
    await col.load();
    await this.meta.recordAccount(user.uid, user.email);
    this.replace({ status: 'signed-in', user, col, authError: null });
  }

  /**
   * Copies the pre-auth local collection into a fresh account database,
   * once per device. The legacy database is left untouched as a backup and
   * is never deleted by this flow. Runs before the account collection loads.
   */
  private async migrateLegacyIfNeeded(user: AuthUser, persistence: Persistence): Promise<void> {
    const existing = await persistence.loadAll();
    if (!STORES.every((s) => existing[s].length === 0)) return;
    if (await this.meta.getLegacyMigratedTo()) return;
    const legacy = this.createPersistence(LEGACY_DB_NAME);
    try {
      const rows = await legacy.loadAll();
      const puts = rowsToPuts(rows);
      // IdbPersistence.loadAll() returns [] for media: blobs load lazily
      // (src/core/db.ts), so copy media by name the way
      // Collection.replaceWithStaged does. Without this the rows migrate
      // but their blobs never do, and cards referencing media silently
      // break in the new account (its mediaNames stays empty).
      const mediaRows = puts.get('media')!;
      const mediaNames = await (legacy as { mediaNames?: () => Promise<string[]> }).mediaNames?.();
      for (const name of mediaNames ?? []) {
        if (mediaRows.has(name)) continue;
        const blob = await (legacy as { getMedia?: (name: string) => Promise<Blob | undefined> }).getMedia?.(name);
        if (!blob) throw new Error(`Legacy media "${name}" could not be read`);
        mediaRows.set(name, { name, data: blob });
      }
      if ([...puts.values()].some((m) => m.size > 0)) {
        await persistence.write(puts, new Map());
      }
    } finally {
      await legacy.close?.();
    }
    await this.meta.setLegacyMigratedTo(user.uid);
  }

  private async freshPlaceholder(): Promise<Collection> {
    const col = new Collection(new MemoryPersistence());
    await col.load();
    return col;
  }

  /**
   * Stops the sync client (in-flight results are discarded), flushes
   * pending writes, then drops in-memory state and closes the database.
   * A failed flush rejects: the caller must not proceed, or unflushed
   * changes would be lost with the disposed collection.
   */
  private async teardownCurrent(): Promise<void> {
    this.syncClientInstance.stop();
    const col = this.current.col;
    await col.flush();
    await col.close();
  }
}

/** The app-wide session; UI code imports `col` and `syncClient` from here. */
export let col: Collection;
export let syncClient: SyncClientLike;
export const session = new AccountSession({
  onReplace: (nextCol, nextClient) => {
    col = nextCol;
    syncClient = nextClient;
  },
});
col = session.col;
syncClient = session.syncClient;

/** Runs the app-wide session's init; called once by main.tsx. */
export function initSession(): Promise<void> {
  return session.init();
}
