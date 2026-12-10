import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { describe, expect, it } from 'vitest';
import { checkStorageStatus, formatBytes, flushErrorMessage, isQuotaError } from '../src/core/storage';
import { IdbPersistence, type StoreName } from '../src/core/db';

describe('IndexedDB review-event store migration', () => {
  it('adds the events store to an existing version-1 collection without clearing data', async () => {
    const name = `flashcards-migration-${Date.now()}-${Math.random()}`;
    const legacy = await openDB(name, 1, {
      upgrade(db) {
        for (const store of ['cards', 'notes', 'notetypes', 'decks', 'configs', 'revlog', 'media', 'meta']) {
          db.createObjectStore(store, {
            keyPath: store === 'media' ? 'name' : store === 'meta' ? 'key' : 'id',
          });
        }
      },
    });
    await legacy.put('cards', { id: 123, uid: 'preserved-card' });
    await legacy.put('meta', { key: 'settings', value: { theme: 'dark' } });
    legacy.close();

    const persistence = new IdbPersistence(name);
    const migrated = await persistence.loadAll();
    expect(migrated.cards).toEqual([{ id: 123, uid: 'preserved-card' }]);
    expect(migrated.meta).toContainEqual({ key: 'settings', value: { theme: 'dark' } });
    expect(migrated.events).toEqual([]);

    const puts = new Map<StoreName, Map<IDBValidKey, unknown>>();
    puts.set('events', new Map([['event-1', { eventId: 'event-1' }]]));
    await persistence.write(puts, new Map());
    expect((await persistence.loadAll()).events).toEqual([{ eventId: 'event-1' }]);
  });
});

describe('isQuotaError', () => {
  it('recognises a QuotaExceededError by name', () => {
    const e = new Error('The quota has been exceeded.');
    e.name = 'QuotaExceededError';
    expect(isQuotaError(e)).toBe(true);
  });

  it('rejects other errors, plain values and null', () => {
    expect(isQuotaError(new Error('disk I/O error'))).toBe(false);
    expect(isQuotaError({ name: 'NotFoundError' })).toBe(false);
    expect(isQuotaError('QuotaExceededError')).toBe(false);
    expect(isQuotaError(null)).toBe(false);
    expect(isQuotaError(undefined)).toBe(false);
  });
});

describe('checkStorageStatus', () => {
  it('reports not granted when persist() resolves false', async () => {
    const st = await checkStorageStatus({
      persist: async () => false,
      estimate: async () => ({ usage: 10, quota: 100 }),
    });
    expect(st.persisted).toBe(false);
    expect(st.usage).toBe(10);
    expect(st.quota).toBe(100);
  });

  it('reports granted with usage when both succeed', async () => {
    const st = await checkStorageStatus({
      persist: async () => true,
      estimate: async () => ({ usage: 5 * 1024 * 1024, quota: 100 * 1024 * 1024 }),
    });
    expect(st.persisted).toBe(true);
    expect(st.usage).toBe(5 * 1024 * 1024);
    expect(st.quota).toBe(100 * 1024 * 1024);
  });

  it('treats a throwing persist() as not granted, not a crash', async () => {
    const st = await checkStorageStatus({
      persist: async () => {
        throw new Error('denied');
      },
    });
    expect(st.persisted).toBe(false);
  });

  it('treats a missing persist() and a missing storage object as not granted', async () => {
    expect((await checkStorageStatus({})).persisted).toBe(false);
    expect((await checkStorageStatus(undefined)).persisted).toBe(false);
  });

  it('keeps persisted true when estimate() throws', async () => {
    const st = await checkStorageStatus({
      persist: async () => true,
      estimate: async () => {
        throw new Error('no estimate');
      },
    });
    expect(st.persisted).toBe(true);
    expect(st.usage).toBeUndefined();
    expect(st.quota).toBeUndefined();
  });
});

describe('formatBytes', () => {
  it('formats bytes, kilobytes and megabytes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 MB');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GB');
  });
});

describe('flushErrorMessage', () => {
  it('gives quota advice for a quota error and a generic line otherwise', () => {
    const q = new Error('The quota has been exceeded.');
    q.name = 'QuotaExceededError';
    expect(flushErrorMessage(q)).toContain('Storage is full');
    expect(flushErrorMessage(new Error('disk I/O error'))).toContain('could not be saved');
  });
});
