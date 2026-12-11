/**
 * Regression test for issue #138: the pull page query must be one the
 * Firestore SDK accepts. The lookback restart used to pass '' as the
 * documentId() cursor value, which the SDK resolves to the collection
 * path and rejects ("... must result in a valid document path, but
 * 'users/<uid>/<collection>' is not because it contains an odd number
 * of segments"). This test exercises the real backend against the real
 * SDK (getDocs stubbed: only query construction is under test, no
 * network) so the SDK's client-side validation runs.
 */
import { describe, expect, it, vi } from 'vitest';
import { initializeApp } from 'firebase/app';
import { getDocs, getFirestore } from 'firebase/firestore';

vi.mock('firebase/firestore', async (importOriginal) => {
  const real = await importOriginal<typeof import('firebase/firestore')>();
  return { ...real, getDocs: vi.fn(async () => ({ docs: [] })) };
});

import { RealFirestoreBackend } from '../src/sync/firestoreBackend';

const app = initializeApp({ apiKey: 'test', projectId: 'test-project' }, 'backend-query-test');
const backend = new RealFirestoreBackend('uid-test', getFirestore(app));

describe('RealFirestoreBackend.queryCollection query construction (#138)', () => {
  it('lookback restart with an existing cursor builds a valid query', async () => {
    await expect(
      backend.queryCollection('decks', {
        startAfter: { receivedAtMs: 1_000_000, id: 'deck-1' },
        lookbackMs: 300_000,
        limit: 500,
      }),
    ).resolves.toEqual([]);
    expect(getDocs).toHaveBeenCalledTimes(1);
  });

  it('exact resume without a lookback builds a valid query', async () => {
    await expect(
      backend.queryCollection('decks', {
        startAfter: { receivedAtMs: 1_000_000, id: 'deck-1' },
        lookbackMs: 0,
        limit: 500,
      }),
    ).resolves.toEqual([]);
  });

  it('first pull with no cursor builds a valid query', async () => {
    await expect(
      backend.queryCollection('decks', { startAfter: null, lookbackMs: 300_000, limit: 500 }),
    ).resolves.toEqual([]);
  });
});
