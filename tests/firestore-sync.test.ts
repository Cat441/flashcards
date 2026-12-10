import { afterEach, describe, expect, it, vi } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { NT_BASIC } from '../src/core/notetypes';
import { CardState, type Card, type ReviewEvent } from '../src/core/types';
import { FirestoreTransportError, type FirestoreBackend, type FirestoreDocSnapshot, type PageQuery } from '../src/sync/firestoreBackend';
import {
  FirestoreSyncClient,
  computeBackoffDelay,
  counterExtends,
  eventToWire,
  wirePayloadEquals,
} from '../src/sync/firestoreTransport';
import type { CountedThrough } from '../src/sync/firestoreState';
import { mergeNoteFields } from '../src/core/noteMerge';
import { startServerSync, stopServerSync } from '../src/ui/sync';

const NOW = new Date(2026, 9, 29, 12, 0, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/* ------------------------------------------------------------------ */
/* Fake Firestore backend (SYNC_TEST_PLAN.md: the fake transport)      */
/* ------------------------------------------------------------------ */

type StoredDoc = { data: Record<string, unknown>; receivedAtMs: number };

class FakeFirestoreBackend implements FirestoreBackend {
  events = new Map<string, StoredDoc>();
  private records = new Map<string, Map<string, StoredDoc>>();
  clock = { now: NOW };
  private seq = 0;
  /** Fault for the next write: 'before-send' (nothing written) or 'after-commit' (written, response lost). */
  failNextWrite: 'before-send' | 'after-commit' | 'unknown-no-write' | null = null;
  /** One-shot fault: the next tombstone write fails, nothing is written. */
  failNextTombstoneWrite = false;
  /** Fault for every write until cleared. */
  failWritesWith: FirestoreTransportError | null = null;
  rejectCounterWrites = false;
  /** Event ids hidden from queryCollection (partial delivery); gap fill bypasses this. */
  dropPullIds = new Set<string>();
  /** Event ids hidden from the targeted gap fill as well (gap persists). */
  dropGapFillIds = new Set<string>();
  /** Collection whose queryCollection throws (mid-pull kill). */
  failQueryCollection: string | null = null;
  getAllCalls = 0;
  writeEventCalls = 0;
  writeRecordCalls = 0;
  queryCalls = 0;
  queryByDeviceCalls = 0;
  getDocCalls = 0;

  private coll(name: string): Map<string, StoredDoc> {
    let map = this.records.get(name);
    if (!map) {
      map = new Map();
      this.records.set(name, map);
    }
    return map;
  }

  private nextReceivedAt(): number {
    return this.clock.now + this.seq++;
  }

  /** Inject a doc as if another device wrote it (late / out-of-order delivery). */
  injectDoc(collection: string, id: string, data: Record<string, unknown>, receivedAtMs: number) {
    const doc = { data: structuredClone(data), receivedAtMs };
    if (collection === 'events') this.events.set(id, doc);
    else this.coll(collection).set(id, doc);
  }

  private throwWriteFault() {
    const fault = this.failNextWrite;
    this.failNextWrite = null;
    if (fault === 'before-send') throw new FirestoreTransportError('network down', { maybeCommitted: false });
    if (fault === 'after-commit') throw new FirestoreTransportError('response lost', { maybeCommitted: true });
    if (fault === 'unknown-no-write') throw new FirestoreTransportError('response lost, nothing written', { maybeCommitted: true });
  }

  async writeEvents(docs: { id: string; data: Record<string, unknown> }[]): Promise<void> {
    this.writeEventCalls++;
    if (this.failWritesWith) throw this.failWritesWith;
    if (this.failNextWrite === 'after-commit') {
      for (const d of docs) this.events.set(d.id, { data: structuredClone(d.data), receivedAtMs: this.nextReceivedAt() });
    }
    if (this.failNextWrite) this.throwWriteFault();
    for (const d of docs) this.events.set(d.id, { data: structuredClone(d.data), receivedAtMs: this.nextReceivedAt() });
  }

  async getEventDocs(ids: string[]): Promise<Map<string, FirestoreDocSnapshot | null>> {
    this.getAllCalls++;
    const out = new Map<string, FirestoreDocSnapshot | null>();
    for (const id of ids) {
      const doc = this.events.get(id);
      out.set(id, doc ? { id, data: doc.data, receivedAtMs: doc.receivedAtMs } : null);
    }
    return out;
  }

  async getDoc(collection: string, id: string): Promise<FirestoreDocSnapshot | null> {
    this.getDocCalls++;
    const doc = collection === 'events' ? this.events.get(id) : this.coll(collection).get(id);
    return doc ? { id, data: doc.data, receivedAtMs: doc.receivedAtMs } : null;
  }

  async writeRecords(collection: string, docs: { id: string; data: Record<string, unknown> }[]): Promise<void> {
    this.writeRecordCalls++;
    if (this.failWritesWith) throw this.failWritesWith;
    if (collection === 'tombstones' && this.failNextTombstoneWrite) {
      this.failNextTombstoneWrite = false;
      throw new FirestoreTransportError('tombstone write failed', { maybeCommitted: false });
    }
    if (collection === 'counters' && this.rejectCounterWrites) {
      throw new FirestoreTransportError('counter denied', { code: 'permission-denied', retryable: false });
    }
    if (this.failNextWrite === 'after-commit') {
      for (const d of docs) this.coll(collection).set(d.id, { data: structuredClone(d.data), receivedAtMs: this.nextReceivedAt() });
    }
    if (this.failNextWrite) this.throwWriteFault();
    for (const d of docs) this.coll(collection).set(d.id, { data: structuredClone(d.data), receivedAtMs: this.nextReceivedAt() });
  }

  async deleteDocs(collection: string, ids: string[]): Promise<void> {
    const map = this.coll(collection);
    for (const id of ids) map.delete(id);
  }

  async queryCollection(collection: string, q: PageQuery): Promise<FirestoreDocSnapshot[]> {
    this.queryCalls++;
    if (this.failQueryCollection === collection) throw new Error(`pull failed on ${collection}`);
    const map = collection === 'events' ? this.events : this.coll(collection);
    let docs = [...map.entries()].map(([id, s]) => ({ id, data: s.data, receivedAtMs: s.receivedAtMs }));
    docs.sort((a, b) => (a.receivedAtMs ?? -1) - (b.receivedAtMs ?? -1) || a.id.localeCompare(b.id));
    if (q.startAfter) {
      const fromMs = (q.startAfter.receivedAtMs ?? 0) - q.lookbackMs;
      // Mirrors the real backend: with a lookback the window restarts from
      // its beginning (every id at fromMs); without one the cursor resumes
      // exactly after its last doc.
      docs = docs.filter(
        (d) =>
          (d.receivedAtMs ?? -1) > fromMs ||
          ((d.receivedAtMs ?? -1) === fromMs && (q.lookbackMs > 0 || d.id > q.startAfter!.id)),
      );
    }
    if (collection === 'events') docs = docs.filter((d) => !this.dropPullIds.has(d.id));
    return docs.slice(0, q.limit);
  }

  async queryEventsByDevice(deviceId: string, sequences: number[]): Promise<FirestoreDocSnapshot[]> {
    this.queryByDeviceCalls++;
    const wanted = new Set(sequences);
    // Mirror the real backend: the device's log in deviceSequence order,
    // paged 500 docs at a time until every wanted sequence is found or
    // the log is exhausted — never an unordered sample.
    const ordered = [...this.events.entries()]
      .filter(([, s]) => s.data.deviceId === deviceId)
      .sort((a, b) => (a[1].data.deviceSequence as number) - (b[1].data.deviceSequence as number));
    const found: FirestoreDocSnapshot[] = [];
    for (let i = 0; i < ordered.length && found.length < wanted.size; i += 500) {
      for (const [id, s] of ordered.slice(i, i + 500)) {
        if (wanted.has(s.data.deviceSequence as number) && !this.dropGapFillIds.has(id)) {
          found.push({ id, data: s.data, receivedAtMs: s.receivedAtMs });
        }
      }
    }
    return found;
  }

  tombstoneExists(id: string): boolean {
    return this.coll('tombstones').has(id);
  }

  counterDoc(day: string): Record<string, unknown> | undefined {
    return this.coll('counters').get(day)?.data;
  }
}

/* ------------------------------------------------------------------ */
/* Devices (helpers copied from tests/review-events-sync.test.ts)       */
/* ------------------------------------------------------------------ */

async function makeCollection() {
  const persistence = new MemoryPersistence();
  const col = new Collection(persistence);
  col.clock = () => NOW;
  await col.load();
  const deck = col.getOrCreateDeck('Sync');
  const note = col.addNote(NT_BASIC, ['question', 'answer'], [], deck.id);
  let card = col.cardsOfNote(note.id)[0];
  col.bulk('Prepare review card', (api) => {
    api.putCard({
      ...card,
      state: CardState.Review,
      due: col.today,
      ivl: 10,
      ease: 2.5,
      reps: 5,
      stability: 10,
      difficulty: 5,
      lastReview: NOW - 10 * DAY,
    });
  });
  card = col.cards.get(card.id)!;
  await col.flush();
  return { col, deck, card, persistence };
}

function cloneBaseRows(source: MemoryPersistence): MemoryPersistence {
  const target = new MemoryPersistence();
  for (const store of ['cards', 'notes', 'notetypes', 'decks', 'configs'] as const) {
    const rows = source.data.get(store);
    if (rows) target.data.set(store, new Map([...rows].map(([k, v]) => [k, structuredClone(v)])));
  }
  return target;
}

async function loadDevice(persistence: MemoryPersistence) {
  const col = new Collection(persistence);
  col.clock = () => NOW;
  await col.load();
  const card = [...col.cards.values()][0];
  const deck = col.decks.get(card.deckId)!;
  return { col, deck, card, persistence };
}

interface Device {
  col: Collection;
  client: FirestoreSyncClient;
  deck: ReturnType<Collection['getOrCreateDeck']>;
  card: Card;
  persistence: MemoryPersistence;
}

async function makeDevice(fake: FakeFirestoreBackend): Promise<Device> {
  const { col, deck, card, persistence } = await makeCollection();
  const client = new FirestoreSyncClient(col, 'user-1', { backend: fake, now: () => fake.clock.now, random: () => 0.5 });
  return { col, client, deck, card, persistence };
}

async function makeSecondDevice(fake: FakeFirestoreBackend, first: Device): Promise<Device> {
  const { col, deck, card, persistence } = await loadDevice(cloneBaseRows(first.persistence));
  const client = new FirestoreSyncClient(col, 'user-1', { backend: fake, now: () => fake.clock.now, random: () => 0.5 });
  return { col, client, deck, card, persistence };
}

/**
 * Three rounds each way. Two rounds converge plain reviews, but a note
 * merge needs a third: the merge is computed on A's round-2 pull, pushed
 * on A's round-3 push, and pulled by B on round 3.
 */
async function syncAll(...devices: Device[]) {
  for (let round = 0; round < 3; round++) {
    for (const d of devices) await d.client.sync();
  }
  for (const d of devices) refresh(d);
}

const DERIVED_FIELDS = ['state', 'due', 'ivl', 'ease', 'reps', 'lapses', 'stability', 'difficulty', 'rev'] as const;

function expectSameDerivedState(a: Card, b: Card) {
  for (const field of DERIVED_FIELDS) expect(b[field]).toBe(a[field]);
}

function revlogSignature(col: Collection) {
  return [...col.revlog.values()]
    .map((row) => {
      const { id: _id, ...rest } = row;
      return rest;
    })
    .sort((a, b) => a.eventId.localeCompare(b.eventId));
}

function pendingEventIds(col: Collection): string[] {
  return [...col.events.values()].filter((e) => e.delivery === 'pending').map((e) => e.eventId);
}

async function answer(device: Device, rating: 1 | 2 | 3 | 4) {
  await device.col.answer(device.card.id, rating, 0);
  refresh(device);
}

/**
 * Cards are replaced, never mutated, so a device's held card object goes
 * stale after any sync that replays or pulls. Re-read it from the map
 * before comparing derived state.
 */
function refresh(device: Device) {
  const current = device.col.cards.get(device.card.id);
  if (current) device.card = current;
}

/* ------------------------------------------------------------------ */
/* §1-2: convergence, ordering, retries                                */
/* ------------------------------------------------------------------ */

describe('Firestore sync transport (fake backend)', () => {
  it('two devices offline converge to identical state and revlog (SYNC_TEST_PLAN §1.2)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await answer(a, 3); // Good
    await answer(b, 1); // Again
    await syncAll(a, b);
    expectSameDerivedState(a.card, b.card);
    expect(revlogSignature(a.col)).toEqual(revlogSignature(b.col));
    expect(a.col.events.size).toBe(2);
    expect(b.col.events.size).toBe(2);
    expect(pendingEventIds(a.col)).toEqual([]);
    expect(pendingEventIds(b.col)).toEqual([]);
  });

  it('convergence does not depend on delivery order', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await answer(a, 3);
    await answer(b, 1);
    await syncAll(b, a);
    expectSameDerivedState(a.card, b.card);
    expect(revlogSignature(a.col)).toEqual(revlogSignature(b.col));
  });

  it('clock-skew review-after-review keeps Lamport order (§1.1)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await answer(a, 3);
    await a.client.sync();
    await b.client.sync();
    // B's clock runs 2 hours behind A's, but its Lamport clock is ahead.
    b.col.clock = () => NOW - 2 * HOUR;
    await answer(b, 3);
    const bCardAfterAnswer = { ...b.card };
    await syncAll(a, b);
    expectSameDerivedState(a.card, b.card);
    // B's own derived state did not change when A's older event arrived:
    // the Lamport order (A then B) was already the replay order.
    expectSameDerivedState(bCardAfterAnswer, b.card);
    const events = [...b.col.events.values()].sort((x, y) => x.lamport - y.lamport);
    expect(events[0].deviceId).toBe(a.col.deviceId);
    expect(events[1].deviceId).toBe(b.col.deviceId);
    expect(events[1].lamport).toBeGreaterThan(events[0].lamport);
  });

  it('duplicate delivery is idempotent', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await answer(a, 3);
    await a.client.sync();
    await b.client.sync();
    await b.client.sync(); // re-pull with the 5-minute lookback overlap
    await a.client.sync();
    expect(b.col.events.size).toBe(1);
    expect(b.col.revlog.size).toBe(1);
    expect(fake.events.size).toBe(1);
  });

  it('lost response after commit is acked already-applied with no duplicate (§2.1)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    await answer(a, 3);
    await answer(a, 3);
    fake.failNextWrite = 'after-commit';
    await a.client.sync();
    expect(a.client.status.state).toBe('idle');
    expect(fake.getAllCalls).toBe(1);
    expect(fake.events.size).toBe(3);
    expect(pendingEventIds(a.col)).toEqual([]);
    const receivedAt = [...fake.events.values()].map((d) => d.receivedAtMs);
    await a.client.sync();
    expect([...fake.events.values()].map((d) => d.receivedAtMs)).toEqual(receivedAt);
    expect(fake.events.size).toBe(3);
  });

  it('never-sent batch retries without a pre-check (§2.2)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    fake.failNextWrite = 'before-send';
    await a.client.sync();
    expect(a.client.status.state).toBe('error');
    expect(fake.getAllCalls).toBe(0);
    expect(pendingEventIds(a.col)).toHaveLength(1);
    expect(fake.events.size).toBe(0);
    fake.clock.now += 2000; // past the backoff delay (0.5 * 1000ms with random 0.5)
    await a.client.sync();
    expect(a.client.status.state).toBe('idle');
    expect(fake.events.size).toBe(1);
    expect(pendingEventIds(a.col)).toEqual([]);
  });

  it('validation failure acks nothing (§4 batch atomicity)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    fake.failWritesWith = new FirestoreTransportError('bad event', { code: 'invalid-argument', retryable: false });
    await a.client.sync();
    expect(a.client.status.state).toBe('error');
    expect(pendingEventIds(a.col)).toHaveLength(1);
    expect(fake.events.size).toBe(0);
    fake.failWritesWith = null;
    fake.clock.now += 2000;
    await a.client.sync();
    expect(a.client.status.state).toBe('idle');
    expect(fake.events.size).toBe(1);
  });

  it('quarantined differing payload is never overwritten (§2.6)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    const event = [...a.col.events.values()][0];
    const wire = eventToWire(event);
    // Another writer already holds this event id with a different payload.
    fake.injectDoc('events', event.eventId, { ...wire, rating: 1 }, fake.clock.now);
    fake.failNextWrite = 'unknown-no-write';
    await a.client.sync();
    expect(a.client.getState().quarantinedEventIds).toContain(event.eventId);
    expect(fake.events.get(event.eventId)?.data.rating).toBe(1);
    expect(pendingEventIds(a.col)).toHaveLength(1);
    const callsBefore = fake.writeEventCalls;
    fake.clock.now += 2000;
    await a.client.sync();
    expect(fake.writeEventCalls).toBe(callsBefore);
    expect(fake.events.get(event.eventId)?.data.rating).toBe(1);
  });

  it('backoff delay is exponential with a 60s cap (§5)', () => {
    expect(computeBackoffDelay(0, () => 1)).toBe(1000);
    expect(computeBackoffDelay(1, () => 1)).toBe(2000);
    expect(computeBackoffDelay(5, () => 1)).toBe(32_000);
    expect(computeBackoffDelay(6, () => 1)).toBe(60_000);
    expect(computeBackoffDelay(10, () => 1)).toBe(60_000);
    expect(computeBackoffDelay(0, () => 0)).toBe(0);
    expect(computeBackoffDelay(2, () => 0.5)).toBe(2000);
  });

  it('quota exhaustion pauses sync with an hourly probe (§13)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    fake.failWritesWith = new FirestoreTransportError('quota exhausted', { code: 'resource-exhausted', retryable: false });
    await a.client.sync();
    expect(a.client.status.state).toBe('quota');
    expect(a.client.status.message).toMatch(/quota/i);
    expect(fake.writeEventCalls).toBe(1);
    await a.client.sync();
    fake.clock.now += 30 * MIN;
    await a.client.sync();
    expect(fake.writeEventCalls).toBe(1);
    fake.clock.now += 31 * MIN; // past the hourly probe
    fake.failWritesWith = null;
    await a.client.sync();
    expect(a.client.status.state).toBe('idle');
    expect(fake.writeEventCalls).toBe(2);
    expect(pendingEventIds(a.col)).toEqual([]);
  });

  it('reviews made during a quota outage are kept locally and sync after the probe (§13)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    fake.failWritesWith = new FirestoreTransportError('quota exhausted', { code: 'resource-exhausted', retryable: false });
    await a.client.sync();
    expect(a.client.status.state).toBe('quota');
    expect(pendingEventIds(a.col)).toHaveLength(1);
    // Two more reviews while the quota is exhausted: local-only, no loss.
    await answer(a, 1);
    await answer(a, 3);
    expect(a.col.events.size).toBe(3);
    expect(pendingEventIds(a.col)).toHaveLength(3);
    // Still inside the hourly probe window: no write is attempted.
    await a.client.sync();
    expect(fake.writeEventCalls).toBe(1);
    expect(pendingEventIds(a.col)).toHaveLength(3);
    fake.clock.now += 61 * MIN; // past the hourly probe
    fake.failWritesWith = null;
    await a.client.sync();
    expect(a.client.status.state).toBe('idle');
    expect(fake.events.size).toBe(3);
    expect(pendingEventIds(a.col)).toEqual([]);
    // One server event per local event: no duplicates from the outage.
    expect(new Set([...fake.events.keys()]).size).toBe(3);
  });

  it('cursor resumes after a mid-pull kill (§4.1)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await answer(a, 3);
    await a.client.sync();
    await b.client.sync();
    await answer(a, 1);
    await a.client.sync();
    fake.failQueryCollection = 'cards';
    await b.client.sync();
    expect(b.client.status.state).toBe('error');
    // The events page landed and its cursor persisted before the kill.
    expect(b.col.events.size).toBe(2);
    expect(b.client.getState().cursors.events).not.toBeNull();
    fake.failQueryCollection = null;
    fake.clock.now += 2000;
    await b.client.sync();
    expect(b.client.status.state).toBe('idle');
    refresh(a);
    refresh(b);
    expectSameDerivedState(b.card, a.card);
    expect(revlogSignature(b.col)).toEqual(revlogSignature(a.col));
  });

  it('late event within the lookback is delivered; outside it, the daily sweep catches it (§4.4)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await answer(a, 3);
    await a.client.sync();
    await b.client.sync();
    // E2 arrives with a receivedAt 2 minutes older than the cursor.
    fake.clock.now = NOW - 2 * MIN;
    await answer(a, 1);
    await a.client.sync();
    fake.clock.now = NOW;
    await b.client.sync();
    expect(b.col.events.size).toBe(2);
    // E3 arrives 10 minutes older than the cursor: outside the lookback.
    fake.clock.now = NOW - 10 * MIN;
    await answer(a, 3);
    await a.client.sync();
    fake.clock.now = NOW;
    await b.client.sync();
    expect(b.col.events.size).toBe(2);
    fake.clock.now = NOW + 25 * HOUR;
    await b.client.sync();
    expect(b.col.events.size).toBe(3);
    refresh(a);
    refresh(b);
    expectSameDerivedState(a.card, b.card);
  });

  it('gap detection flags the card and the sweep fills it (§4.2)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await answer(a, 3);
    await answer(a, 3);
    await answer(a, 3);
    const seq2 = [...a.col.events.values()].find((e) => e.deviceSequence === 2)!;
    fake.dropPullIds.add(seq2.eventId);
    fake.dropGapFillIds.add(seq2.eventId);
    await a.client.sync();
    await b.client.sync();
    expect(b.col.events.size).toBe(2);
    const vector = b.client.getState().devices[a.col.deviceId];
    expect(vector.gaps.map((g) => g.seq)).toEqual([2]);
    expect(b.client.getSyncPendingCardUids()).toContain(a.card.uid);
    // The pull still drops seq 2, so only the targeted sweep can fill it.
    fake.dropGapFillIds.delete(seq2.eventId);
    const fillCalls = fake.queryByDeviceCalls;
    await b.client.sync();
    expect(fake.queryByDeviceCalls).toBeGreaterThan(fillCalls);
    expect(b.col.events.size).toBe(3);
    expect(b.client.getState().devices[a.col.deviceId].gaps).toEqual([]);
    expect(b.client.getSyncPendingCardUids()).toEqual([]);
    refresh(a);
    refresh(b);
    expectSameDerivedState(a.card, b.card);
    expect(revlogSignature(a.col)).toEqual(revlogSignature(b.col));
  });

  it('gap fill pages past 500 events to reach a high sequence (§4.2/§9)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    await a.client.sync(); // sequence 1 is on the server before the bulk inject
    const first = [...a.col.events.values()][0];
    // 599 further events from A's device, sequences 2..600, injected as
    // if they had already been pushed (same card, same result, new ids).
    for (let seq = 2; seq <= 600; seq++) {
      const clone = structuredClone(first);
      clone.eventId = `bulk-${seq}`;
      clone.deviceSequence = seq;
      clone.lamport = seq;
      clone.occurredAt = NOW + seq;
      if (clone.result.revlog) {
        clone.result.revlog.eventId = clone.eventId;
        clone.result.revlog.deviceSequence = seq;
      }
      fake.injectDoc('events', clone.eventId, eventToWire(clone), fake.clock.now + seq);
    }
    const b = await makeSecondDevice(fake, a);
    const seq550 = 'bulk-550';
    fake.dropPullIds.add(seq550);
    fake.dropGapFillIds.add(seq550);
    await b.client.sync();
    expect(b.col.events.size).toBe(599);
    expect(b.client.getState().devices[a.col.deviceId].gaps.map((g) => g.seq)).toEqual([550]);
    // The gap sits on the second 500-doc page: only a paged fill finds it.
    fake.dropGapFillIds.delete(seq550);
    await b.client.sync();
    expect(b.col.events.size).toBe(600);
    expect(b.client.getState().devices[a.col.deviceId].gaps).toEqual([]);
    expect(b.client.getSyncPendingCardUids()).toEqual([]);
  });

  it('gap older than 7 days is declared lost and replay proceeds (§4.3)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await answer(a, 3);
    await answer(a, 3);
    await answer(a, 3);
    const seq2 = [...a.col.events.values()].find((e) => e.deviceSequence === 2)!;
    fake.dropPullIds.add(seq2.eventId);
    fake.dropGapFillIds.add(seq2.eventId);
    await a.client.sync();
    await b.client.sync();
    expect(b.client.getState().devices[a.col.deviceId].gaps.map((g) => g.seq)).toEqual([2]);
    fake.clock.now += 8 * DAY;
    const callsBefore = fake.queryByDeviceCalls;
    await b.client.sync();
    expect(b.client.getState().devices[a.col.deviceId].gaps).toEqual([]);
    expect(b.client.getSyncPendingCardUids()).toEqual([]);
    expect(b.col.events.size).toBe(2);
    // No further targeted fetches for a lost gap.
    await b.client.sync();
    expect(fake.queryByDeviceCalls).toBe(callsBefore);
  });

  it('delete vs concurrent review converges with a tombstone and no resurrection (§6.6/§7)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    const cardUid = a.card.uid;
    a.col.deleteCardsAndOrphanNotes([a.card.id]);
    await answer(b, 3);
    await syncAll(a, b);
    expect(a.col.cards.has(a.card.id)).toBe(false);
    expect(b.col.cards.has(b.card.id)).toBe(false);
    expect(revlogSignature(a.col)).toEqual(revlogSignature(b.col));
    expect(fake.tombstoneExists(`cards:${cardUid}`)).toBe(true);
    await syncAll(a, b);
    expect(a.col.cards.has(a.card.id)).toBe(false);
    expect(b.col.cards.has(b.card.id)).toBe(false);
  });

  it('a failed tombstone write keeps the deletion pending and lands on retry (§7)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await a.client.sync();
    const cardUid = a.card.uid;
    const deckUid = a.deck.uid;
    a.col.deleteDeck(a.deck.id);
    // Fail exactly the tombstone write: the delete events push and the
    // record docs delete, but no tombstone lands.
    fake.failNextTombstoneWrite = true;
    await a.client.sync();
    expect(a.client.status.state).toBe('error');
    expect(fake.tombstoneExists(`cards:${cardUid}`)).toBe(false);
    expect(fake.tombstoneExists(`decks:${deckUid}`)).toBe(false);
    // The journal entries are still pending and the uid stash is intact:
    // the retry must re-address the same deletions, not drop them.
    expect(a.col.pendingSyncCount()).toBeGreaterThan(0);
    fake.clock.now += 2000; // past the backoff delay (0.5 * 1000ms with random 0.5)
    await a.client.sync();
    expect(a.client.status.state).toBe('idle');
    expect(fake.tombstoneExists(`cards:${cardUid}`)).toBe(true);
    expect(fake.tombstoneExists(`decks:${deckUid}`)).toBe(true);
    expect(a.col.pendingSyncCount()).toBe(0);
  });

  it('equal-rev tie-break compares against the local row\'s last writer, not this device (§11)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    a.col.deviceId = 'device-a';
    await a.client.sync(); // clears the local journal, so the pulled rows may apply
    // Install a third-device-written row as if pulled (no journaling).
    const localRow = { ...a.deck, rev: 2, updatedBy: 'device-c' };
    a.col.beginRemoteApply();
    expect(a.col.applyFirestoreRecord('decks', localRow)).toBe(true);
    a.col.endRemoteApply();
    // Same rev, writer 'device-b' sorts after this device but before the
    // local row's last writer: the local row wins, the doc is rejected.
    const incoming = { ...localRow, updatedBy: 'device-b', name: 'Remote deck' };
    expect(a.col.applyFirestoreRecord('decks', incoming)).toBe(false);
    expect(a.col.decks.get(a.deck.id)?.name).toBe(a.deck.name);
    // Same rev, writer 'device-d' sorts after the local row's last writer:
    // the remote doc wins.
    const newer = { ...localRow, updatedBy: 'device-d', name: 'Remote deck' };
    expect(a.col.applyFirestoreRecord('decks', newer)).toBe(true);
    expect(a.col.decks.get(a.deck.id)?.name).toBe('Remote deck');
  });

  it('disjoint note edits merge with no conflicts (§11)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    const noteA = [...a.col.notes.values()][0];
    const noteB = [...b.col.notes.values()][0];
    a.col.updateNote({ ...noteA, fields: ['q2', 'answer'] });
    b.col.updateNote({ ...noteB, fields: ['question', 'a2'] });
    await syncAll(a, b);
    const fieldsA = [...a.col.notes.values()][0].fields;
    const fieldsB = [...b.col.notes.values()][0].fields;
    expect(fieldsA).toEqual(['q2', 'a2']);
    expect(fieldsB).toEqual(['q2', 'a2']);
    expect(a.client.getConflicts()).toEqual([]);
    expect(b.client.getConflicts()).toEqual([]);
  });

  it('same-field note edits conflict with both values, local kept (§11)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    const noteA = [...a.col.notes.values()][0];
    const noteB = [...b.col.notes.values()][0];
    a.col.updateNote({ ...noteA, fields: ['qA', 'answer'] });
    b.col.updateNote({ ...noteB, fields: ['qB', 'answer'] });
    await syncAll(a, b);
    // Each side keeps its own edit; the side that saw the remote edit
    // records the conflict with both values.
    expect([...a.col.notes.values()][0].fields[0]).toBe('qA');
    expect([...b.col.notes.values()][0].fields[0]).toBe('qB');
    const conflicts = a.client.getConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].field).toBe('fields[0]');
    expect(conflicts[0].localValue).toBe('qA');
    expect(conflicts[0].remoteValue).toBe('qB');
  });

  it('counter retry does not double-count (§13.1)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    fake.rejectCounterWrites = true;
    await a.client.sync();
    expect(a.client.status.state).toBe('idle');
    expect(fake.counterDoc(a.col.deriveTodayCounters().day)).toBeUndefined();
    fake.rejectCounterWrites = false;
    fake.clock.now += 2000;
    await a.client.sync();
    const doc = fake.counterDoc(a.col.deriveTodayCounters().day);
    expect(doc?.revDone).toBe(1);
    expect(doc?.newDone).toBe(0);
    await a.client.sync();
    expect(fake.counterDoc(a.col.deriveTodayCounters().day)).toEqual(doc);
  });

  it('corrupted counter is repaired on the daily read-back (§13.1)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    await a.client.sync();
    const day = a.col.deriveTodayCounters().day;
    expect(fake.counterDoc(day)?.revDone).toBe(1);
    // Corrupt the stored counter (e.g. an undo race wrote a smaller prefix).
    fake.injectDoc('counters', day, { day, revDone: 99, newDone: 0, countedThrough: null }, fake.clock.now);
    fake.clock.now += 25 * HOUR;
    await a.client.sync();
    expect(fake.counterDoc(day)?.revDone).toBe(1);
  });

  it('undo does not regress the counter (§13.1)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    await answer(a, 3);
    await a.client.sync();
    const day = a.col.deriveTodayCounters().day;
    const before = fake.counterDoc(day);
    expect(before?.revDone).toBe(1);
    a.col.undo();
    await a.client.sync();
    // The counter extends only from a longer event-log prefix; the undo
    // shortened it, so the stored counter is left alone.
    expect(fake.counterDoc(day)).toEqual(before);
  });

  it('snapshot guard after 91 days offline removes a deleted deck (§8)', async () => {
    const fake = new FakeFirestoreBackend();
    const a = await makeDevice(fake);
    const b = await makeSecondDevice(fake, a);
    await syncAll(a, b);
    // A deletes the deck while B is offline; the tombstone is compacted
    // by A's sync after the 90-day retention.
    a.col.deleteDeck(a.deck.id);
    await a.client.sync();
    expect(fake.tombstoneExists(`decks:${a.deck.uid}`)).toBe(true);
    fake.clock.now += 91 * DAY;
    await a.client.sync();
    expect(fake.tombstoneExists(`decks:${a.deck.uid}`)).toBe(false);
    await b.client.sync();
    expect(b.col.decks.has(b.deck.id)).toBe(false);
    expect(b.col.cards.size).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

describe('sync helpers', () => {
  it('counterExtends compares (lamport, deviceId, eventId) canonically', () => {
    const at = (lamport: number, deviceId = 'd1', eventId = 'e1'): CountedThrough => ({ lamport, deviceId, eventId });
    expect(counterExtends(at(2), at(1))).toBe(true);
    expect(counterExtends(at(1), at(2))).toBe(false);
    expect(counterExtends(at(1), at(1))).toBe(false);
    expect(counterExtends(at(1, 'd2'), at(1, 'd1'))).toBe(true);
    expect(counterExtends(at(1, 'd1', 'e2'), at(1, 'd1', 'e1'))).toBe(true);
    expect(counterExtends(at(1), null)).toBe(true);
    expect(counterExtends(null, at(1))).toBe(false);
    expect(counterExtends(null, null)).toBe(false);
  });

  it('eventToWire strips delivery; wirePayloadEquals ignores receivedAt', () => {
    const event = {
      v: 3,
      eventId: 'e1',
      kind: 'review',
      cardUid: 'c1',
      deviceId: 'd1',
      deviceSequence: 1,
      lamport: 1,
      occurredAt: NOW,
      baseRev: 1,
      baseState: null,
      rating: 3,
      timeMs: 0,
      sched: {},
      result: null,
      deckUid: 'deck',
      delivery: 'pending',
    } as unknown as ReviewEvent;
    const wire = eventToWire(event);
    expect(wire.delivery).toBeUndefined();
    expect(wire.eventId).toBe('e1');
    expect(wirePayloadEquals({ ...wire, receivedAt: NOW }, wire)).toBe(true);
    expect(wirePayloadEquals({ ...wire, rating: 1 }, wire)).toBe(false);
    // Key order is not part of payload equality: a reordered-but-identical
    // payload (as Firestore may return it) must not false-mismatch.
    const reordered = {
      rating: 3,
      sched: {},
      result: null,
      timeMs: 0,
      deckUid: 'deck',
      baseState: null,
      baseRev: 1,
      occurredAt: NOW,
      lamport: 1,
      deviceSequence: 1,
      deviceId: 'd1',
      cardUid: 'c1',
      kind: 'review',
      eventId: 'e1',
      v: 3,
    };
    expect(wirePayloadEquals(reordered, wire)).toBe(true);
    expect(wirePayloadEquals({ ...wire, sched: { b: 2, a: 1 } }, { ...wire, sched: { a: 1, b: 2 } })).toBe(true);
    expect(wirePayloadEquals({ ...wire, sched: { a: 1 } }, { ...wire, sched: { a: 1, b: 2 } })).toBe(false);
  });

  it('mergeNoteFields merges disjoint edits and conflicts on the same field', () => {
    const note = (fields: string[], tags: string[], rev: number) => ({
      id: 1,
      uid: 'note-1',
      rev,
      v: 1,
      guid: 'guid-1',
      notetypeId: 1,
      fields,
      tags,
      mod: NOW,
    });
    const base = { fields: ['q', 'a'], tags: ['t1'], rev: 1 };
    const disjoint = mergeNoteFields(
      note(['q2', 'a'], ['t1'], 2),
      note(['q', 'a2'], ['t1', 't2'], 2),
      base,
      { localDevice: 'A', remoteDevice: 'B', now: NOW },
    );
    expect(disjoint.note.fields).toEqual(['q2', 'a2']);
    expect(disjoint.note.tags).toEqual(['t1', 't2']);
    expect(disjoint.conflicts).toEqual([]);
    const sameField = mergeNoteFields(
      note(['qA', 'a'], ['t1'], 2),
      note(['qB', 'a'], ['t1'], 2),
      base,
      { localDevice: 'A', remoteDevice: 'B', now: NOW },
    );
    expect(sameField.note.fields).toEqual(['qA', 'a']);
    expect(sameField.conflicts).toHaveLength(1);
    expect(sameField.conflicts[0].field).toBe('fields[0]');
    expect(sameField.conflicts[0].localValue).toBe('qA');
    expect(sameField.conflicts[0].remoteValue).toBe('qB');
  });
});

/* ------------------------------------------------------------------ */
/* startServerSync race (issue #34 follow-up to the #106 re-review)     */
/* ------------------------------------------------------------------ */

describe('startServerSync generation guard', () => {
  afterEach(() => {
    stopServerSync();
    vi.useRealTimers();
  });

  it('a stop followed by a second start inside one identity round-trip registers one interval', async () => {
    vi.useFakeTimers();
    // jsdom-free node test env: stub the window/document surface sync.ts uses.
    const listeners = new Map<string, Set<() => void>>();
    (globalThis as unknown as { window: unknown }).window = {
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn(),
    };
    (globalThis as unknown as { document: unknown }).document = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: () => null,
      visibilityState: 'visible',
    };
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    let resolveFirst: ((value: { email: string }) => void) | undefined;
    let calls = 0;
    const identity = () => {
      calls++;
      if (calls === 1) return new Promise<{ email: string }>((resolve) => (resolveFirst = resolve));
      return Promise.resolve({ email: 'user@example.com' });
    };
    const first = startServerSync(identity);
    stopServerSync();
    const second = startServerSync(identity);
    resolveFirst!({ email: 'user@example.com' });
    await first;
    await second;
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    setIntervalSpy.mockRestore();
  });
});
