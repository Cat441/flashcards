import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { DeviceMetaStore } from '../src/core/deviceMeta';

describe('DeviceMetaStore', () => {
  it('records known accounts most-recent-first, deduped and capped', async () => {
    const store = new DeviceMetaStore(`flashcards-meta-test-${Date.now()}-${Math.random()}`);
    expect(await store.getKnownAccounts()).toEqual([]);
    await store.recordAccount('uid-1', 'one@example.com');
    await store.recordAccount('uid-2', 'two@example.com');
    await store.recordAccount('uid-1', 'one@example.com');
    const accounts = await store.getKnownAccounts();
    expect(accounts.map((a) => a.uid)).toEqual(['uid-1', 'uid-2']);
    expect(accounts[0].email).toBe('one@example.com');
    await store.close();
  });

  it('removes an account from the known list', async () => {
    const store = new DeviceMetaStore(`flashcards-meta-test-${Date.now()}-${Math.random()}`);
    await store.recordAccount('uid-1', 'one@example.com');
    await store.recordAccount('uid-2', 'two@example.com');
    await store.removeAccount('uid-1');
    expect((await store.getKnownAccounts()).map((a) => a.uid)).toEqual(['uid-2']);
    await store.removeAccount('uid-missing');
    expect((await store.getKnownAccounts()).map((a) => a.uid)).toEqual(['uid-2']);
    await store.close();
  });

  it('tracks the legacy-migration marker', async () => {
    const store = new DeviceMetaStore(`flashcards-meta-test-${Date.now()}-${Math.random()}`);
    expect(await store.getLegacyMigratedTo()).toBeNull();
    await store.setLegacyMigratedTo('uid-9');
    expect(await store.getLegacyMigratedTo()).toBe('uid-9');
    await store.close();
  });
});
