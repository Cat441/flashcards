/**
 * Firestore security-rules tests (issue #35).
 *
 * Runs against the Firestore emulator only: the suite is skipped when
 * FIRESTORE_EMULATOR_HOST is unset (plain `npm test`), and CI runs it
 * via `npm run test:rules` under
 * `firebase emulators:exec --only firestore`. No live Firebase project
 * is needed — or used.
 *
 * The rules library (@firebase/rules-unit-testing v6) requires Node
 * >= 24, while the rest of the repo runs on Node 22, so it is imported
 * dynamically inside beforeAll: without an emulator the library is
 * never loaded and plain `npm test` is unaffected. The CI `rules` job
 * runs on Node 24.
 *
 * What is proved here: user A cannot read or write user B's documents
 * in any of the nine collections the transport uses (events, cards,
 * notes, notetypes, decks, configs, settings, tombstones, counters);
 * events are append-only in sync (no update; owner delete is allowed
 * only so account deletion can remove all nine collections);
 * tombstone rewrites are identical-only; and collections the app does
 * not use (meta, devices, conflicts, mediaMeta) are denied outright.
 *
 * The event fixture is not hand-written: it is a real ReviewEvent run
 * through eventToWire, the same function the transport pushes, so a
 * future wire-shape drift fails here instead of passing against an
 * invented payload.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Firestore,
} from 'firebase/firestore';
import type { ReviewEvent } from '../src/core/types';
import { eventToWire } from '../src/sync/firestoreTransport';

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST;
/** Skipped without an emulator (plain `npm test`); run under `npm run test:rules`. */
const maybeDescribe = EMULATOR ? describe : describe.skip;

const ALICE = 'alice-uid';
const BOB = 'bob-uid';

/** A real review event, in exactly the form the transport pushes. */
function makeReviewEvent(eventId: string): ReviewEvent {
  return {
    v: 1,
    eventId,
    kind: 'review',
    cardUid: 'card-1',
    deckUid: 'deck-1',
    deviceId: 'device-a',
    deviceSequence: 1,
    lamport: 1,
    occurredAt: 1000,
    baseRev: 0,
    baseState: null,
    rating: 3,
    timeMs: 1200,
    sched: null,
    result: { card: null },
    delivery: 'pending',
  } as unknown as ReviewEvent;
}

/**
 * The event fixture, derived from the transport's own wire shape
 * (eventToWire strips only local delivery state). The §2.1 hash chain
 * (baseHash/eventHash) was never implemented, so the wire payload
 * carries neither field — and neither does this fixture.
 */
function validEvent(eventId: string): Record<string, unknown> {
  return eventToWire(makeReviewEvent(eventId));
}

function validRecord(uid: string): Record<string, unknown> {
  return { v: 1, uid, rev: 1 };
}

function validTombstone(store: string, uid: string): Record<string, unknown> {
  return {
    v: 1,
    store,
    uid,
    deletedAt: 1000,
    deletedBy: 'device-a',
    deletedByEventId: '',
    schemaVersionAtDelete: 1,
  };
}

function validCounter(day: string): Record<string, unknown> {
  return {
    v: 1,
    day,
    newDone: 2,
    revDone: 3,
    countedThrough: null,
    computedAt: 1000,
    computedBy: 'device-a',
  };
}

/** The nine collections the transport writes, with a doc id for each. */
const COLLECTIONS: { name: string; id: string; data: (id: string) => Record<string, unknown> }[] = [
  { name: 'events', id: 'event-1', data: (id) => validEvent(id) },
  { name: 'cards', id: 'card-1', data: (id) => validRecord(id) },
  { name: 'notes', id: 'note-1', data: (id) => validRecord(id) },
  { name: 'notetypes', id: 'notetype-1', data: (id) => validRecord(id) },
  { name: 'decks', id: 'deck-1', data: (id) => validRecord(id) },
  { name: 'configs', id: 'config-1', data: (id) => validRecord(id) },
  { name: 'settings', id: 'settings', data: () => ({ v: 1 }) },
  { name: 'tombstones', id: 'cards:card-1', data: () => validTombstone('cards', 'card-1') },
  { name: 'counters', id: '2026-10-29', data: (id) => validCounter(id) },
];

maybeDescribe('Firestore security rules (emulator)', () => {
  let env: RulesTestEnvironment;
  // Loaded dynamically (see header): the rules library needs Node 24
  // and must not be imported by a plain `npm test` on Node 22.
  let assertFails: typeof import('@firebase/rules-unit-testing')['assertFails'];
  let assertSucceeds: typeof import('@firebase/rules-unit-testing')['assertSucceeds'];

  beforeAll(async () => {
    const lib = await import('@firebase/rules-unit-testing');
    assertFails = lib.assertFails;
    assertSucceeds = lib.assertSucceeds;
    const rules = readFileSync(join(process.cwd(), 'firestore.rules'), 'utf8');
    env = await lib.initializeTestEnvironment({ projectId: 'demo-rules-test', firestore: { rules } });
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(async () => {
    await env.clearFirestore();
  });

  const db = (uid: string | null): Firestore =>
    // The rules library types its firestore() as the compat-namespace
    // Firestore, while the modular SDK functions below take the modular
    // type. At runtime it is the same emulator-connected instance; the
    // cast bridges the two typings at this one boundary.
    (uid === null
      ? env.unauthenticatedContext().firestore()
      : env.authenticatedContext(uid).firestore()) as unknown as Firestore;

  it('unauthenticated users cannot read or write anything', async () => {
    const anon = db(null);
    await assertFails(getDoc(doc(anon, `users/${ALICE}/cards/card-1`)));
    await assertFails(setDoc(doc(anon, `users/${ALICE}/cards/card-1`), validRecord('card-1')));
    await assertFails(getDocs(collection(anon, `users/${ALICE}/cards`)));
  });

  it('user A cannot read user B documents in any collection', async () => {
    const alice = db(ALICE);
    const bob = db(BOB);
    // Seed one doc per collection as Alice, bypassing rules.
    await env.withSecurityRulesDisabled(async (admin) => {
      const adminDb = admin.firestore();
      for (const c of COLLECTIONS) {
        await setDoc(doc(adminDb, `users/${ALICE}/${c.name}/${c.id}`), c.data(c.id));
      }
    });
    for (const c of COLLECTIONS) {
      await assertFails(getDoc(doc(bob, `users/${ALICE}/${c.name}/${c.id}`)));
      await assertFails(getDocs(collection(bob, `users/${ALICE}/${c.name}`)));
    }
    // Sanity: Alice can read her own.
    await assertSucceeds(getDoc(doc(alice, `users/${ALICE}/cards/card-1`)));
  });

  it('user A cannot write user B documents in any collection', async () => {
    const bob = db(BOB);
    for (const c of COLLECTIONS) {
      await assertFails(setDoc(doc(bob, `users/${ALICE}/${c.name}/${c.id}`), c.data(c.id)));
      await assertFails(deleteDoc(doc(bob, `users/${ALICE}/${c.name}/${c.id}`)));
    }
  });

  it('owner can create, read, update, and delete record docs', async () => {
    const alice = db(ALICE);
    const ref = doc(alice, `users/${ALICE}/cards/card-1`);
    await assertSucceeds(setDoc(ref, validRecord('card-1')));
    await assertSucceeds(getDoc(ref));
    await assertSucceeds(updateDoc(ref, { rev: 2 }));
    await assertSucceeds(deleteDoc(ref));
    await assertSucceeds(getDocs(collection(alice, `users/${ALICE}/cards`)));
  });

  it('record docs must carry their own uid and a schema version', async () => {
    const alice = db(ALICE);
    // Doc id is not the uid in the payload.
    await assertFails(setDoc(doc(alice, `users/${ALICE}/cards/card-1`), validRecord('card-2')));
    // No schema version.
    await assertFails(setDoc(doc(alice, `users/${ALICE}/cards/card-1`), { uid: 'card-1' }));
  });

  it('events are append-only in sync: create allowed, update denied; owner delete allowed for account deletion', async () => {
    const alice = db(ALICE);
    const ref = doc(alice, `users/${ALICE}/events/event-1`);
    await assertSucceeds(setDoc(ref, validEvent('event-1')));
    await assertFails(updateDoc(ref, { rating: 1 }));
    await assertFails(setDoc(ref, { ...validEvent('event-1'), rating: 1 }));
    // Owner delete is allowed so deleteAccountData can remove all nine
    // collections; it weakens append-only for the owner alone, and
    // per-user isolation still holds (the cross-user test above denies
    // Bob the same delete).
    await assertSucceeds(deleteDoc(ref));
  });

  it('event creates must match the wire shape', async () => {
    const alice = db(ALICE);
    // eventId must equal the doc id.
    await assertFails(setDoc(doc(alice, 'users/alice-uid/events/event-1'), validEvent('event-2')));
    // Missing Lamport clock.
    const noLamport = validEvent('event-1');
    delete noLamport.lamport;
    await assertFails(setDoc(doc(alice, 'users/alice-uid/events/event-1'), noLamport));
    // Missing card uid.
    const noCard = validEvent('event-1');
    delete noCard.cardUid;
    await assertFails(setDoc(doc(alice, 'users/alice-uid/events/event-1'), noCard));
    // Unknown schema version and unknown kind.
    await assertFails(setDoc(doc(alice, 'users/alice-uid/events/event-1'), { ...validEvent('event-1'), v: 99 }));
    await assertFails(
      setDoc(doc(alice, 'users/alice-uid/events/event-1'), { ...validEvent('event-1'), kind: 'other' }),
    );
    // deviceSequence must be a positive integer.
    await assertFails(
      setDoc(doc(alice, 'users/alice-uid/events/event-1'), { ...validEvent('event-1'), deviceSequence: 0 }),
    );
  });

  it('settings is a singleton: only settings/settings; owner delete allowed for account deletion', async () => {
    const alice = db(ALICE);
    await assertSucceeds(setDoc(doc(alice, `users/${ALICE}/settings/settings`), { v: 1 }));
    await assertFails(setDoc(doc(alice, `users/${ALICE}/settings/other`), { v: 1 }));
    // Sync never deletes settings, but account deletion does:
    // deleteAccountData removes all nine collections.
    await assertSucceeds(deleteDoc(doc(alice, `users/${ALICE}/settings/settings`)));
    // The schema version has a lower bound, like every other record.
    await assertFails(setDoc(doc(alice, `users/${ALICE}/settings/settings`), { v: 0 }));
  });

  it('the event fixture is the transport wire shape', () => {
    const wire = validEvent('event-1');
    // eventToWire strips only local delivery state.
    expect(wire.delivery).toBeUndefined();
    expect(wire.eventId).toBe('event-1');
    // The §2.1 hash chain was never implemented: no hash fields exist
    // on the wire, so the rules must not (and do not) require them.
    expect(wire.baseHash).toBeUndefined();
    expect(wire.eventHash).toBeUndefined();
    // ...and the fixture really is the transport output, not a copy.
    expect(wire).toEqual(eventToWire(makeReviewEvent('event-1')));
  });

  it('tombstones allow identical rewrites only, plus compaction deletes', async () => {
    const alice = db(ALICE);
    const ref = doc(alice, `users/${ALICE}/tombstones/cards:card-1`);
    // The transport stamps receivedAt with serverTimestamp() on every
    // write, so a retried tombstone write differs only in that field.
    await assertSucceeds(setDoc(ref, { ...validTombstone('cards', 'card-1'), receivedAt: serverTimestamp() }));
    await assertSucceeds(setDoc(ref, { ...validTombstone('cards', 'card-1'), receivedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(ref, { receivedAt: serverTimestamp() }));
    // A rewrite that changes anything else is denied.
    await assertFails(setDoc(ref, { ...validTombstone('cards', 'card-1'), deletedAt: 2000 }));
    await assertFails(updateDoc(ref, { deletedAt: 2000 }));
    // receivedAt may only be re-stamped as a timestamp: deleting it or
    // setting an arbitrary value is denied.
    await assertFails(updateDoc(ref, { receivedAt: 1234 }));
    await assertFails(updateDoc(ref, { receivedAt: deleteField() }));
    // A tombstone whose id does not match its store:uid is denied.
    await assertFails(setDoc(doc(alice, `users/${ALICE}/tombstones/cards:other`), validTombstone('cards', 'card-1')));
    // Compaction delete is allowed.
    await assertSucceeds(deleteDoc(ref));
  });

  it('counters accept absolute values; owner delete allowed for account deletion', async () => {
    const alice = db(ALICE);
    const ref = doc(alice, `users/${ALICE}/counters/2026-10-29`);
    await assertSucceeds(setDoc(ref, validCounter('2026-10-29')));
    await assertSucceeds(updateDoc(ref, { newDone: 4, revDone: 5 }));
    // Sync never deletes counters, but account deletion does:
    // deleteAccountData removes all nine collections.
    await assertSucceeds(deleteDoc(ref));
    // The day must match the doc id, and counts must be non-negative.
    await assertFails(setDoc(doc(alice, `users/${ALICE}/counters/2026-10-29`), validCounter('2026-10-28')));
    await assertFails(setDoc(ref, { ...validCounter('2026-10-29'), newDone: -1 }));
  });

  it('owner can delete a doc in all nine collections (the account-deletion delete set)', async () => {
    const alice = db(ALICE);
    // Seed one doc per collection, bypassing rules, exactly as the
    // cross-user read test does — then delete each one as the owner.
    // This is the delete set deleteAccountData() performs
    // ([...SYNC_COLLECTIONS, 'counters']): if any collection denied
    // owner delete, stage 1 of AccountSession.deleteAccount() would
    // fail against real Firestore and the account could never be
    // deleted.
    await env.withSecurityRulesDisabled(async (admin) => {
      const adminDb = admin.firestore();
      for (const c of COLLECTIONS) {
        await setDoc(doc(adminDb, `users/${ALICE}/${c.name}/${c.id}`), c.data(c.id));
      }
    });
    for (const c of COLLECTIONS) {
      await assertSucceeds(deleteDoc(doc(alice, `users/${ALICE}/${c.name}/${c.id}`)));
    }
    // And the docs are really gone.
    for (const c of COLLECTIONS) {
      const snap = await getDoc(doc(alice, `users/${ALICE}/${c.name}/${c.id}`));
      expect(snap.exists()).toBe(false);
    }
  });

  it('collections the app does not use are denied outright', async () => {
    const alice = db(ALICE);
    const unused: [string, string][] = [
      ['meta', 'sync'],
      ['devices', 'device-1'],
      ['conflicts', 'conflict-1'],
      ['mediaMeta', 'deadbeef'],
    ];
    for (const [name, id] of unused) {
      await assertFails(getDoc(doc(alice, `users/${ALICE}/${name}/${id}`)));
      await assertFails(setDoc(doc(alice, `users/${ALICE}/${name}/${id}`), { v: 1 }));
    }
    // No document lives directly under users/{uid}, and no top-level
    // collection exists for this app.
    await assertFails(getDoc(doc(alice, `users/${ALICE}`)));
    await assertFails(setDoc(doc(alice, `users/${ALICE}`), { v: 1 }));
    await assertFails(getDocs(collection(alice, 'users')));
  });

  it('the rules file itself stays in sync with the transport collections', () => {
    const rules = readFileSync(join(process.cwd(), 'firestore.rules'), 'utf8');
    for (const c of COLLECTIONS) {
      expect(rules).toContain(`/users/{uid}/${c.name}/`);
    }
    // No rule may grant access without an auth check.
    expect(rules).toContain('request.auth.uid == uid');
  });
});
