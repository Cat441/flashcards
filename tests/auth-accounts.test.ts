import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { accountDbName, isValidEmail, LEGACY_DB_NAME, passwordError } from '../src/core/accounts';
import { friendlyAuthError, type AuthProvider, type AuthUser } from '../src/core/auth';
import type { DeviceMetaLike, KnownAccount } from '../src/core/deviceMeta';
import { Collection } from '../src/core/collection';
import { IdbPersistence, MemoryPersistence, type Persistence, type StoreName } from '../src/core/db';
import { AccountSession } from '../src/ui/session';
import { SyncClient } from '../src/sync/client';
import type { SyncResponse } from '../src/sync/protocol';
import { NT_BASIC } from '../src/core/notetypes';

/** In-memory stand-in for the device-level meta store. */
class MemoryDeviceMeta implements DeviceMetaLike {
  private accounts: KnownAccount[] = [];
  private migratedTo: string | null = null;
  async getKnownAccounts() {
    return [...this.accounts];
  }
  async recordAccount(uid: string, email: string | null) {
    this.accounts = this.accounts.filter((a) => a.uid !== uid);
    this.accounts.unshift({ uid, email, lastSeen: Date.now() });
  }
  async removeAccount(uid: string) {
    this.accounts = this.accounts.filter((a) => a.uid !== uid);
  }
  async getLegacyMigratedTo() {
    return this.migratedTo;
  }
  async setLegacyMigratedTo(uid: string) {
    this.migratedTo = uid;
  }
}

/** Controllable auth provider: two accounts, no network, no Firebase SDK. */
class FakeAuthProvider implements AuthProvider {
  configured = true;
  private users = new Map<string, AuthUser>();
  private current: AuthUser | null = null;
  private listeners = new Set<(u: AuthUser | null) => void>();

  async ready() {
    return this.current;
  }
  onAuthStateChanged(cb: (u: AuthUser | null) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private emit() {
    for (const l of this.listeners) l(this.current);
  }
  async signInWithEmail(email: string) {
    const u = this.users.get(email);
    if (!u) throw Object.assign(new Error('no such user'), { code: 'auth/invalid-credential' });
    this.current = u;
    this.emit();
    return u;
  }
  async signUpWithEmail(email: string) {
    const u = { uid: `uid-${email}`, email };
    this.users.set(email, u);
    this.current = u;
    this.emit();
    return u;
  }
  async signInWithGoogle() {
    throw new Error('Google sign-in is not available in tests');
  }
  async signOut() {
    this.current = null;
    this.emit();
  }
  async deleteUser() {
    if (!this.current) throw new Error('No account is signed in');
    this.current = null;
    this.emit();
  }
  async checkRedirectError() {
    return null;
  }
  /** Simulates signing out in another tab. */
  simulateExternalSignOut() {
    this.current = null;
    this.emit();
  }
}

class FailingPersistence extends MemoryPersistence {
  failWrites = false;
  override async write(
    puts: Map<StoreName, Map<IDBValidKey, unknown>>,
    dels: Map<StoreName, Set<IDBValidKey>>,
  ) {
    if (this.failWrites) throw new Error('simulated write failure');
    return super.write(puts, dels);
  }
}

interface Harness {
  session: AccountSession;
  auth: FakeAuthProvider;
  meta: MemoryDeviceMeta;
  stores: Map<string, Persistence>;
}

function makeHarness(): Harness {
  const auth = new FakeAuthProvider();
  const meta = new MemoryDeviceMeta();
  const stores = new Map<string, Persistence>();
  const session = new AccountSession({
    authProvider: auth,
    deviceMetaStore: meta,
    createPersistence: (name) => {
      let p = stores.get(name);
      if (!p) {
        p = new MemoryPersistence();
        stores.set(name, p);
      }
      return p;
    },
  });
  return { session, auth, meta, stores };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function addDeckWithNote(col: Collection, deckName: string) {
  const deck = col.getOrCreateDeck(deckName);
  col.addNote(NT_BASIC, [`q-${deckName}`, `a-${deckName}`], [], deck.id);
  await col.flush();
  return deck;
}

describe('accountDbName', () => {
  it('is stable per uid, distinct per account, and never contains the raw uid', async () => {
    const a1 = await accountDbName('user-aaa');
    const a2 = await accountDbName('user-aaa');
    const b = await accountDbName('user-bbb');
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1.startsWith('anki-web-')).toBe(true);
    expect(a1).not.toContain('user-aaa');
    expect(a1).not.toBe(LEGACY_DB_NAME);
  });
});

describe('auth form validation', () => {
  it('accepts well-formed emails and rejects the rest', () => {
    expect(isValidEmail('a@b.co')).toBe(true);
    expect(isValidEmail('  spaced@example.com ')).toBe(true);
    for (const bad of ['', 'plain', 'a@b', 'a b@c.co', '@x.co']) expect(isValidEmail(bad)).toBe(false);
  });

  it('requires a 6-character password', () => {
    expect(passwordError('12345')).toBe('Password must be at least 6 characters.');
    expect(passwordError('123456')).toBeNull();
  });
});

describe('friendlyAuthError', () => {
  it('maps common Firebase codes and falls back to the raw message', () => {
    expect(friendlyAuthError({ code: 'auth/invalid-credential' })).toBe('Wrong email or password.');
    expect(friendlyAuthError({ code: 'auth/email-already-in-use' })).toContain('Sign in instead');
    expect(friendlyAuthError({ code: 'auth/nope', message: 'raw text' })).toBe('raw text');
    expect(friendlyAuthError(new Error('boom'))).toBe('boom');
  });
});

describe('AccountSession', () => {
  it('keeps two accounts on one device in separate collections', async () => {
    const { session } = makeHarness();
    await session.init();
    expect(session.status).toBe('signed-out');

    const userA = await session.signUpWithEmail('a@example.com', 'secret1');
    expect(session.status).toBe('signed-in');
    const colA = session.col;
    await addDeckWithNote(colA, 'A-deck');
    expect(colA.sortedDecks().map((d) => d.name)).toContain('A-deck');

    await session.signOut();
    expect(session.status).toBe('signed-out');
    // The old collection object is disposed: no account data remains in it.
    expect(colA.decks.size).toBe(0);
    expect(colA.cards.size).toBe(0);
    expect(session.col).not.toBe(colA);
    // The placeholder shows only the built-in Default deck, never A's decks.
    expect(session.col.sortedDecks().map((d) => d.name)).toEqual(['Default']);

    await session.signUpWithEmail('b@example.com', 'secret1');
    const colB = session.col;
    expect(colB.sortedDecks().map((d) => d.name)).toEqual(['Default']);
    await addDeckWithNote(colB, 'B-deck');

    await session.signOut();
    await session.signInWithEmail('a@example.com', 'secret1');
    expect(session.user).toEqual(userA);
    expect(session.col.sortedDecks().map((d) => d.name)).toContain('A-deck');
    expect(session.col.sortedDecks().map((d) => d.name)).not.toContain('B-deck');
  });

  it('sign-out from another tab drops the collection', async () => {
    const { session, auth } = makeHarness();
    await session.init();
    await session.signUpWithEmail('a@example.com', 'secret1');
    await addDeckWithNote(session.col, 'A-deck');
    auth.simulateExternalSignOut();
    await sleep(10);
    expect(session.status).toBe('signed-out');
    expect(session.col.sortedDecks().map((d) => d.name)).toEqual(['Default']);
  });

  it('migrates the pre-auth local collection once, to the first account, and keeps the legacy copy', async () => {
    const { session, meta, stores } = makeHarness();
    // Pre-auth local data in the legacy database.
    const legacyPersistence = new MemoryPersistence();
    stores.set(LEGACY_DB_NAME, legacyPersistence);
    const legacy = new Collection(legacyPersistence);
    await legacy.load();
    await addDeckWithNote(legacy, 'Legacy-deck');

    await session.init();
    const userA = await session.signUpWithEmail('a@example.com', 'secret1');
    expect(session.col.sortedDecks().map((d) => d.name)).toContain('Legacy-deck');
    expect(await meta.getLegacyMigratedTo()).toBe(userA.uid);

    // The legacy database is untouched: still readable as a backup.
    const legacyAgain = new Collection(stores.get(LEGACY_DB_NAME)!);
    await legacyAgain.load();
    expect(legacyAgain.sortedDecks().map((d) => d.name)).toContain('Legacy-deck');

    // A second account starts empty and does not re-migrate.
    await session.signOut();
    await session.signUpWithEmail('b@example.com', 'secret1');
    expect(session.col.sortedDecks().map((d) => d.name)).toEqual(['Default']);
    expect(await meta.getLegacyMigratedTo()).toBe(userA.uid);

    // Signing back into A still shows the migrated decks, exactly once.
    await session.signOut();
    await session.signInWithEmail('a@example.com', 'secret1');
    expect(session.col.sortedDecks().filter((d) => d.name === 'Legacy-deck')).toHaveLength(1);
  });

  it('migrates media with the pre-auth collection (IdbPersistence loads media lazily)', async () => {
    // Real IndexedDB via fake-indexeddb: IdbPersistence.loadAll() returns []
    // for media, so a MemoryPersistence-backed test would mask a migration
    // that drops blobs. Regression test for the first-sign-in media loss.
    const auth = new FakeAuthProvider();
    const meta = new MemoryDeviceMeta();
    const stores = new Map<string, Persistence>();
    const session = new AccountSession({
      authProvider: auth,
      deviceMetaStore: meta,
      createPersistence: (name) => {
        let p = stores.get(name);
        if (!p) {
          p = new IdbPersistence(name);
          stores.set(name, p);
        }
        return p;
      },
    });
    // Pre-auth local data, including a media blob, in the legacy database.
    const legacyPersistence = new IdbPersistence(LEGACY_DB_NAME);
    const legacy = new Collection(legacyPersistence);
    await legacy.load();
    await addDeckWithNote(legacy, 'Legacy-deck');
    await legacy.putMedia('pic.png', new Blob(['fake-png-bytes'], { type: 'image/png' }));
    await legacy.flush();
    await legacyPersistence.close();

    await session.init();
    const userA = await session.signUpWithEmail('media@example.com', 'secret1');
    expect(session.col.sortedDecks().map((d) => d.name)).toContain('Legacy-deck');
    expect(await meta.getLegacyMigratedTo()).toBe(userA.uid);
    // The migrated account keeps the blob: mediaNames lists it and
    // getMedia() returns its bytes, so cards referencing it still render.
    expect(session.col.mediaNames.has('pic.png')).toBe(true);
    const blob = await session.col.getMedia('pic.png');
    expect(blob).toBeDefined();
    expect(await blob!.text()).toBe('fake-png-bytes');

    // The legacy database is untouched: the blob is still there as a backup.
    const legacyCheck = new IdbPersistence(LEGACY_DB_NAME);
    expect(await legacyCheck.getMedia('pic.png')).toBeDefined();
    await legacyCheck.close();
  });

  it('wipe() is scoped to the signed-in account', async () => {
    const { session } = makeHarness();
    await session.init();
    await session.signUpWithEmail('a@example.com', 'secret1');
    await addDeckWithNote(session.col, 'A-deck');
    await session.signOut();
    await session.signUpWithEmail('b@example.com', 'secret1');
    await addDeckWithNote(session.col, 'B-deck');
    await session.signOut();

    await session.signInWithEmail('a@example.com', 'secret1');
    await session.col.wipe();
    expect(session.col.sortedDecks().map((d) => d.name)).toEqual(['Default']);

    await session.signOut();
    await session.signInWithEmail('b@example.com', 'secret1');
    expect(session.col.sortedDecks().map((d) => d.name)).toContain('B-deck');
  });

  it('a failed flush aborts sign-out instead of discarding unflushed changes', async () => {
    const auth = new FakeAuthProvider();
    const meta = new MemoryDeviceMeta();
    const stores = new Map<string, Persistence>();
    const failing = new FailingPersistence();
    const session = new AccountSession({
      authProvider: auth,
      deviceMetaStore: meta,
      createPersistence: (name) => {
        if (name === LEGACY_DB_NAME) return stores.get(name) ?? new MemoryPersistence();
        let p = stores.get(name);
        if (!p) {
          p = failing;
          stores.set(name, p);
        }
        return p;
      },
    });
    await session.init();
    await session.signUpWithEmail('a@example.com', 'secret1');
    await addDeckWithNote(session.col, 'A-deck');
    failing.failWrites = true;
    // Queue an unflushed change, then sign out: the flush fails.
    session.col.getOrCreateDeck('Unflushed-deck');
    await expect(session.signOut()).rejects.toThrow('simulated write failure');
    expect(session.status).toBe('signed-in');
    expect(session.col.sortedDecks().map((d) => d.name)).toContain('A-deck');
    expect(session.col.sortedDecks().map((d) => d.name)).toContain('Unflushed-deck');

    failing.failWrites = false;
    await session.signOut();
    expect(session.status).toBe('signed-out');
  });

  it('runs local-only when Firebase is unconfigured, and showAuthScreen is a no-op', async () => {
    const meta = new MemoryDeviceMeta();
    const stores = new Map<string, Persistence>();
    const session = new AccountSession({
      authProvider: null,
      deviceMetaStore: meta,
      createPersistence: (name) => {
        let p = stores.get(name);
        if (!p) {
          p = new MemoryPersistence();
          stores.set(name, p);
        }
        return p;
      },
    });
    await session.init();
    expect(session.status).toBe('local');
    expect(session.authConfigured).toBe(false);
    await addDeckWithNote(session.col, 'Local-deck');
    await session.showAuthScreen();
    expect(session.status).toBe('local');
    expect(session.col.sortedDecks().map((d) => d.name)).toContain('Local-deck');
  });
});

describe('SyncClient.stop', () => {
  it('discards an in-flight sync instead of applying it after sign-out', async () => {
    const col = new Collection(new MemoryPersistence());
    await col.load();
    await addDeckWithNote(col, 'Sync-deck');
    expect(col.syncJournal.size).toBeGreaterThan(0);

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const transport = async (): Promise<SyncResponse> => {
      await gate;
      return { cursor: 99, rows: [], more: false, accepted: 1 };
    };
    const client = new SyncClient(col, transport);
    const running = client.sync();
    client.stop();
    release();
    await running;
    // The ack never landed: the journal is intact and nothing was applied.
    expect(col.syncJournal.size).toBeGreaterThan(0);
    expect(client.status.state).toBe('disabled');
  });
});
