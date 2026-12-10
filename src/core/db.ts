import { openDB, type IDBPDatabase } from 'idb';

export const STORES = ['cards', 'notes', 'notetypes', 'decks', 'configs', 'revlog', 'media', 'meta', 'events'] as const;
export type StoreName = (typeof STORES)[number];

export interface Persistence {
  loadAll(): Promise<Record<StoreName, unknown[]>>;
  write(puts: Map<StoreName, Map<IDBValidKey, unknown>>, dels: Map<StoreName, Set<IDBValidKey>>): Promise<void>;
  /** Atomically clears every store and replaces it with the supplied rows. */
  replaceAll(puts: Map<StoreName, Map<IDBValidKey, unknown>>): Promise<void>;
  clear(): Promise<void>;
  /**
   * Releases the underlying connection. A closed persistence must not be
   * reused; the account session creates a fresh one per account (issue #33).
   */
  close?(): Promise<void>;
}

export class IdbPersistence implements Persistence {
  private db: Promise<IDBPDatabase>;
  constructor(name = 'anki-web') {
    this.db = openDB(name, 2, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          for (const s of STORES) {
            if (s === 'events') continue;
            if (s === 'media') db.createObjectStore(s, { keyPath: 'name' });
            else if (s === 'meta') db.createObjectStore(s, { keyPath: 'key' });
            else db.createObjectStore(s, { keyPath: 'id' });
          }
        }
        if (oldVersion < 2) db.createObjectStore('events', { keyPath: 'eventId' });
      },
    });
  }

  async loadAll() {
    const db = await this.db;
    const out = {} as Record<StoreName, unknown[]>;
    // Media blobs are loaded lazily.
    for (const s of STORES) out[s] = s === 'media' ? [] : await db.getAll(s);
    return out;
  }

  async getMedia(name: string): Promise<Blob | undefined> {
    const db = await this.db;
    const rec = (await db.get('media', name)) as { name: string; data: Blob } | undefined;
    return rec?.data;
  }

  async mediaNames(): Promise<string[]> {
    const db = await this.db;
    return (await db.getAllKeys('media')) as string[];
  }

  async write(puts: Map<StoreName, Map<IDBValidKey, unknown>>, dels: Map<StoreName, Set<IDBValidKey>>) {
    const db = await this.db;
    const names = new Set<StoreName>([...puts.keys(), ...dels.keys()]);
    if (!names.size) return;
    const tx = db.transaction([...names], 'readwrite');
    for (const [store, map] of puts) for (const v of map.values()) void tx.objectStore(store).put(v);
    for (const [store, keys] of dels) for (const k of keys) void tx.objectStore(store).delete(k);
    await tx.done;
  }

  async replaceAll(puts: Map<StoreName, Map<IDBValidKey, unknown>>) {
    const db = await this.db;
    const tx = db.transaction([...STORES], 'readwrite');
    for (const s of STORES) {
      const store = tx.objectStore(s);
      void store.clear();
      for (const value of puts.get(s)?.values() ?? []) void store.put(value);
    }
    // IndexedDB commits the clears and replacement rows together. If any
    // write fails, the transaction aborts and the previous collection stays.
    await tx.done;
  }

  async clear() {
    const db = await this.db;
    const tx = db.transaction([...STORES], 'readwrite');
    for (const s of STORES) void tx.objectStore(s).clear();
    await tx.done;
  }

  async close() {
    const db = await this.db;
    db.close();
  }
}

/** In-memory persistence for tests and staged collection replacement. */
export class MemoryPersistence implements Persistence {
  data = new Map<StoreName, Map<IDBValidKey, unknown>>();
  constructor(private cloneOnWrite = true) {}
  async loadAll() {
    const out = {} as Record<StoreName, unknown[]>;
    for (const s of STORES) out[s] = [...(this.data.get(s)?.values() ?? [])];
    return out;
  }
  async getMedia(name: string): Promise<Blob | undefined> {
    const rec = this.data.get('media')?.get(name) as { name: string; data: Blob } | undefined;
    return rec?.data;
  }
  async mediaNames(): Promise<string[]> {
    return [...(this.data.get('media')?.keys() ?? [])] as string[];
  }
  async write(puts: Map<StoreName, Map<IDBValidKey, unknown>>, dels: Map<StoreName, Set<IDBValidKey>>) {
    for (const [s, m] of puts) {
      if (!this.data.has(s)) this.data.set(s, new Map());
      for (const [k, v] of m) this.data.get(s)!.set(k, this.cloneOnWrite ? structuredClone(v) : v);
    }
    for (const [s, keys] of dels) for (const k of keys) this.data.get(s)?.delete(k);
  }
  async replaceAll(puts: Map<StoreName, Map<IDBValidKey, unknown>>) {
    const next = new Map<StoreName, Map<IDBValidKey, unknown>>();
    for (const s of STORES) {
      const values = puts.get(s) ?? new Map<IDBValidKey, unknown>();
      next.set(
        s,
        new Map([...values].map(([key, value]) => [key, this.cloneOnWrite ? structuredClone(value) : value])),
      );
    }
    // Swap only after every row has been cloned successfully.
    this.data = next;
  }
  async clear() {
    this.data.clear();
  }
}
