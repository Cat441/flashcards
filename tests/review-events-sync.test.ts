import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { orderByLamport } from '../src/core/event-order';
import { MemoryPersistence } from '../src/core/db';
import { difficultyShifted } from '../src/core/fsrs';
import { dayOf } from '../src/core/time';
import { elapsedDays, nextStates, SCHED_VERSIONS } from '../src/core/scheduler';
import { NT_BASIC, NT_REVERSED } from '../src/core/notetypes';
import { CardState, type Card, type DeckConfig, type ReviewEvent, type Revlog } from '../src/core/types';

const NOW = new Date(2026, 9, 29, 12, 0, 0).getTime();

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
      lastReview: NOW - 10 * 86_400_000,
    });
  });
  card = col.cards.get(card.id)!;
  await col.flush();
  return { col, deck, card, persistence };
}

/**
 * A second device starting from the first device's exact base rows: same
 * card/note/deck UIDs and revs, but its own device identity, Lamport clock,
 * and an empty event log. Only the entity stores are copied; meta (device,
 * clocks) and the event log stay per-device.
 */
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

/** The scheduling fields two devices must agree on after exchanging events. */
const DERIVED_FIELDS = ['state', 'due', 'ivl', 'ease', 'reps', 'lapses', 'stability', 'difficulty', 'rev'] as const;

function expectSameDerivedState(a: Card, b: Card) {
  for (const field of DERIVED_FIELDS) expect(b[field]).toBe(a[field]);
}

function remoteReview(
  base: Card,
  deckUid: string,
  conf: DeckConfig,
  overrides: {
    rating?: 1 | 2 | 3 | 4;
    eventId?: string;
    deviceId?: string;
    deviceSequence?: number;
    lamport?: number;
    occurredAt?: number;
    schedVersion?: string;
  } = {},
): ReviewEvent {
  const foreign = { ...base, id: base.id + 90_000, noteId: base.noteId + 90_000, deckId: base.deckId + 90_000 };
  const rating = overrides.rating ?? 1;
  const occurredAt = overrides.occurredAt ?? NOW + 1_000;
  const sched = {
    now: occurredAt,
    today: dayOf(occurredAt, 4),
    rolloverHour: 4,
    conf: { ...conf },
    scheduler: 'fsrs' as const,
    fuzz: false,
    fuzzSeed: base.uid,
    baseMemoryState: base.stability !== undefined && base.difficulty !== undefined ? { stability: base.stability, difficulty: base.difficulty } : null,
    schedVersion: overrides.schedVersion ?? SCHED_VERSIONS.fsrs,
    elapsedDays: elapsedDays(base, { today: dayOf(occurredAt, 4), rolloverHour: 4 }),
    seedReps: base.reps,
  };
  const outcome = nextStates(foreign, sched, [])[rating];
  const next = { ...outcome.card, rev: base.rev + 1 };
  const eventId = overrides.eventId ?? 'remote-event-1';
  const revlog: Revlog = {
    id: occurredAt,
    occurredAt,
    eventId,
    deviceId: overrides.deviceId ?? 'remote-device',
    deviceSequence: overrides.deviceSequence ?? 1,
    v: 1,
    cardId: foreign.id,
    ease: rating,
    ivl: outcome.revlogIvl,
    lastIvl: outcome.lastIvl,
    factor: next.difficulty === undefined ? Math.round((next.ease || 0) * 1000) : Math.round(difficultyShifted(next.difficulty) * 1000),
    time: 900,
    type: outcome.revlogType,
    stability: next.stability,
    difficulty: next.difficulty,
  };
  return {
    v: 3,
    eventId,
    kind: 'review',
    cardUid: base.uid,
    deckUid,
    deviceId: overrides.deviceId ?? 'remote-device',
    deviceSequence: overrides.deviceSequence ?? 1,
    lamport: overrides.lamport ?? 1,
    occurredAt,
    baseRev: base.rev,
    baseState: { ...foreign },
    rating,
    timeMs: 900,
    sched,
    result: { card: next, revlog, schedVersion: sched.schedVersion },
    delivery: 'pending',
  };
}

describe('remote review event application', () => {
  it('re-derives concurrent events, maps foreign IDs locally, and ignores duplicate delivery', async () => {
    const { col, deck, card: base } = await makeCollection();
    await col.answer(base.id, 3, 750);
    const localEvent = [...col.events.values()][0];
    const remote = remoteReview(base, deck.uid, col.configForCard(base));

    expect(localEvent.baseRev).toBe(base.rev);
    expect(remote.baseRev).toBe(base.rev);
    expect(remote.result.card.id).not.toBe(base.id);

    const added = await col.applyReviewEvents([remote]);
    expect(added).toBe(1);
    expect(col.events.size).toBe(2);
    expect(col.revlog.size).toBe(2);

    const applied = [...col.events.values()].find((event) => event.eventId === remote.eventId)!;
    expect(applied.delivery).toBe('acked');
    const derived = col.cards.get(base.id)!;
    expect(derived.id).toBe(base.id);
    expect(derived.noteId).toBe(base.noteId);
    expect(derived.deckId).toBe(deck.id);
    expect(derived.reps).toBe(base.reps + 2);
    expect(derived.rev).toBe(base.rev + 2);
    expect([...col.revlog.values()].every((row) => row.cardId === base.id)).toBe(true);

    const snapshot = { ...derived };
    const duplicateAdded = await col.applyReviewEvents([remote]);
    expect(duplicateAdded).toBe(0);
    expect(col.events.size).toBe(2);
    expect(col.revlog.size).toBe(2);
    expect(col.cards.get(base.id)).toEqual(snapshot);
  });

  it('records new-card repositioning and day-rollover unbury operations', async () => {
    let now = NOW;
    const col = new Collection(new MemoryPersistence());
    col.clock = () => now;
    await col.load();
    const deck = col.getOrCreateDeck('Manual scheduling');
    const note = col.addNote(NT_BASIC, ['new front', 'new back'], [], deck.id);
    const newCard = col.cardsOfNote(note.id)[0];

    col.repositionNew([newCard.id], 123);
    const afterReposition = [...col.events.values()];
    expect(afterReposition[afterReposition.length - 1]?.manual).toMatchObject({ action: 'patch', patch: { due: 123 } });

    col.bury([newCard.id]);
    const beforeRollover = [...col.events.values()].length;
    now += 86_400_000;
    col.checkDayRollover();
    const events = [...col.events.values()].sort((a, b) => a.deviceSequence - b.deviceSequence);
    expect(events).toHaveLength(beforeRollover + 1);
    expect(events[events.length - 1]?.manual).toMatchObject({
      action: 'patch',
      patch: { buried: 0, buriedDay: null },
    });
    expect(col.cards.get(newCard.id)?.buried).toBe(0);
  });

  it('records bury, suspend, flag, and deck changes as manual patch events', async () => {
    const { col, deck, card } = await makeCollection();
    const destination = col.getOrCreateDeck('Destination');
    col.setSuspended([card.id], true);
    col.setFlag([card.id], 4);
    col.bury([card.id]);
    col.setDeck([card.id], destination.id);
    await col.flush();

    const events = [...col.events.values()].sort((a, b) => a.deviceSequence - b.deviceSequence);
    expect(events).toHaveLength(4);
    expect(events.every((event) => event.kind === 'manual' && event.sched === null)).toBe(true);
    expect(events.every((event) => event.result.revlog === undefined)).toBe(true);
    expect(events.map((event) => event.manual?.action)).toEqual(['patch', 'patch', 'patch', 'patch']);
    expect(events[0].manual).toMatchObject({ patch: { suspended: true } });
    expect(events[1].manual).toMatchObject({ patch: { flag: 4 } });
    expect(events[2].manual).toMatchObject({ patch: { buried: 2 } });
    expect(events[3].deckUid).toBe(destination.uid);
    expect(col.cards.get(card.id)?.deckId).toBe(destination.id);
    expect(deck.uid).not.toBe(destination.uid);
  });
});

describe('two-device Lamport ordering (SYNC_TEST_PLAN §1)', () => {
  it('concurrent Good and Again reviews converge to the same derived state on both devices', async () => {
    const a = await makeCollection();
    const baseRows = cloneBaseRows(a.persistence);
    const b = await loadDevice(cloneBaseRows(a.persistence));
    await a.col.answer(a.card.id, 3, 750);
    await b.col.answer(b.card.id, 1, 900);
    const eventA = [...a.col.events.values()][0];
    const eventB = [...b.col.events.values()][0];
    expect(eventA.lamport).toBe(1);
    expect(eventB.lamport).toBe(1);

    expect(await b.col.applyReviewEvents([eventA])).toBe(1);
    expect(await a.col.applyReviewEvents([eventB])).toBe(1);
    const derivedA = a.col.cards.get(a.card.id)!;
    const derivedB = b.col.cards.get(b.card.id)!;
    expect(a.col.events.size).toBe(2);
    expect(b.col.events.size).toBe(2);
    expect(a.col.revlog.size).toBe(2);
    expect(b.col.revlog.size).toBe(2);
    expectSameDerivedState(derivedA, derivedB);

    // Delivery order must not matter: a third device applying the same two
    // events in the opposite order derives the same state, with revlog rows
    // in canonical Lamport order.
    const c = await loadDevice(baseRows);
    expect(await c.col.applyReviewEvents([eventB, eventA])).toBe(2);
    expectSameDerivedState(derivedA, c.col.cards.get(c.card.id)!);
    expect([...c.col.revlog.values()].map((row) => row.eventId)).toEqual(
      orderByLamport([eventA, eventB]).map((event) => event.eventId),
    );
  });

  it('a review made after pulling another device sorts after it despite a slower wall clock', async () => {
    const a = await makeCollection();
    const b = await loadDevice(cloneBaseRows(a.persistence));
    await a.col.answer(a.card.id, 3, 750);
    const eventA = [...a.col.events.values()][0];
    expect(await b.col.applyReviewEvents([eventA])).toBe(1);

    // B's clock runs 2 hours behind A's; B reviews after pulling A's event.
    b.col.clock = () => NOW - 2 * 3_600_000;
    await b.col.answer(b.card.id, 3, 900);
    const eventB = [...b.col.events.values()].find((event) => event.eventId !== eventA.eventId)!;
    expect(eventB.occurredAt).toBeLessThan(eventA.occurredAt);
    expect(eventB.lamport).toBeGreaterThan(eventA.lamport);

    expect(await a.col.applyReviewEvents([eventB])).toBe(1);
    const derivedA = a.col.cards.get(a.card.id)!;
    const derivedB = b.col.cards.get(b.card.id)!;
    // B displayed eventB's result at review time; the derived state must
    // equal it, because eventB replayed from eventA's result rather than
    // from the shared base. Under (occurredAt, deviceId, eventId) ordering
    // this derived a different interval.
    expect(derivedB.ivl).toBe(eventB.result.card.ivl);
    expect(derivedB.due).toBe(eventB.result.card.due);
    expectSameDerivedState(derivedA, derivedB);
  });

  it('concurrent events with equal Lamport timestamps order identically regardless of delivery order', async () => {
    const a = await makeCollection();
    const b = await loadDevice(cloneBaseRows(a.persistence));
    await a.col.answer(a.card.id, 3, 750);
    await b.col.answer(b.card.id, 1, 900);
    const eventA = [...a.col.events.values()][0];
    const eventB = [...b.col.events.values()][0];
    expect(eventA.lamport).toBe(eventB.lamport);

    const c = await loadDevice(cloneBaseRows(a.persistence));
    const d = await loadDevice(cloneBaseRows(a.persistence));
    expect(await c.col.applyReviewEvents([eventA, eventB])).toBe(2);
    expect(await d.col.applyReviewEvents([eventB, eventA])).toBe(2);
    expectSameDerivedState(c.col.cards.get(c.card.id)!, d.col.cards.get(d.card.id)!);
    expect([...c.col.revlog.values()].map((row) => row.eventId)).toEqual(
      [...d.col.revlog.values()].map((row) => row.eventId),
    );
  });

  it('the Lamport clock survives a restart and keeps ticking past stored events', async () => {
    const { col, card, persistence } = await makeCollection();
    await col.answer(card.id, 3, 500);
    const first = [...col.events.values()][0];
    expect(first.lamport).toBe(1);
    expect(col.lamport).toBe(1);
    await col.flush();

    const reloaded = new Collection(persistence);
    reloaded.clock = () => NOW;
    await reloaded.load();
    expect(reloaded.lamport).toBe(1);
    await reloaded.answer(card.id, 3, 500);
    const second = [...reloaded.events.values()].find((event) => event.eventId !== first.eventId)!;
    expect(second.lamport).toBe(2);
    expect(reloaded.lamport).toBe(2);
  });
});

describe('pinned scheduler inputs (SYNC_TEST_PLAN §5)', () => {
  it('replays a concurrent review with its pinned config, not the device current config', async () => {
    const a = await makeCollection();
    const b = await loadDevice(cloneBaseRows(a.persistence));
    // B's deck config changes after A's review was recorded. Replay must
    // still use A's pinned inputs, not B's changed config.
    const cfg = b.col.configs.get(b.deck.configId)!;
    b.col.bulk('Change deck config', (api) => {
      api.putConfig({ ...cfg, desiredRetention: 0.95 });
    });
    await b.col.answer(b.card.id, 1, 900);
    const stateAfterB = { ...b.col.cards.get(b.card.id)! };
    const eventA = remoteReview(a.card, a.deck.uid, a.col.configForCard(a.card), {
      rating: 3,
      eventId: 'remote-good',
      lamport: 2,
    });
    expect(await b.col.applyReviewEvents([eventA])).toBe(1);
    const derived = b.col.cards.get(b.card.id)!;
    const expected = nextStates(stateAfterB, eventA.sched!, [])[3].card;
    expect(derived.ivl).toBe(expected.ivl);
    expect(derived.due).toBe(expected.due);
    expect(derived.stability).toBe(expected.stability);
    // And it must not match a replay under B's changed config.
    const changed = nextStates(
      stateAfterB,
      { ...eventA.sched!, conf: { ...eventA.sched!.conf, desiredRetention: 0.95 } },
      [],
    )[3].card;
    // The fixture must actually distinguish the two configs.
    expect(changed.ivl).not.toBe(expected.ivl);
    expect(derived.ivl).not.toBe(changed.ivl);
  });

  it('migrates v1 and v2 review events, filling the §6.4 pins', async () => {
    const { col, deck, card: base } = await makeCollection();
    const conf = col.configForCard(base);
    // As written by PR #82: no Lamport timestamp, no pins, and no
    // baseMemoryState (v1 stored the revlogs on the sched instead).
    const v1full = remoteReview(base, deck.uid, conf, {
      eventId: 'legacy-v1',
      deviceSequence: 1,
    });
    const { lamport: _lamport, ...v1event } = v1full;
    const { schedVersion: _v1sv, elapsedDays: _v1ed, seedReps: _v1sr, baseMemoryState: _v1bm, ...v1sched } = v1full.sched!;
    const v1 = { ...v1event, v: 1, sched: { ...v1sched, revlogs: [] } } as unknown as ReviewEvent;
    // As written by PR #83: Lamport timestamp present, pins still absent.
    const v2full = remoteReview(base, deck.uid, conf, {
      eventId: 'legacy-v2',
      deviceSequence: 2,
      lamport: 2,
    });
    const { schedVersion: _v2sv, elapsedDays: _v2ed, seedReps: _v2sr, ...v2sched } = v2full.sched!;
    const v2 = { ...v2full, v: 2, sched: v2sched } as unknown as ReviewEvent;

    expect(await col.applyReviewEvents([v1, v2])).toBe(2);
    for (const eventId of ['legacy-v1', 'legacy-v2']) {
      const stored = col.events.get(eventId)!;
      expect(stored.v).toBe(3);
      expect(stored.sched!.schedVersion).toBe(SCHED_VERSIONS.fsrs);
      expect(stored.sched!.elapsedDays).toBe(
        elapsedDays(base, { today: dayOf(NOW + 1_000, 4), rolloverHour: 4 }),
      );
      expect(stored.sched!.seedReps).toBe(base.reps);
    }
    // The v1 event's Lamport timestamp comes from its device sequence.
    expect(col.events.get('legacy-v1')!.lamport).toBe(1);
  });

  it('stores an event with a future scheduler version but freezes the card and flags it', async () => {
    const { col, deck, card: base } = await makeCollection();
    const future = remoteReview(base, deck.uid, col.configForCard(base), {
      eventId: 'future-event',
      schedVersion: 'fsrs-9/candidate-1',
    });
    expect(await col.applyReviewEvents([future])).toBe(1);
    expect(col.events.has('future-event')).toBe(true);
    const frozen = col.cards.get(base.id)!;
    expect(frozen.state).toBe(base.state);
    expect(frozen.due).toBe(base.due);
    expect(frozen.ivl).toBe(base.ivl);
    expect(frozen.rev).toBe(base.rev);
    expect(col.revlog.size).toBe(0);
    expect(col.schedVersionBlockedCards.has(base.uid)).toBe(true);
  });
});

describe('delete events (SYNC_TEST_PLAN §6.6)', () => {
  it('a delete syncs, preserves history, and a concurrent review does not resurrect the card', async () => {
    const { col: colA, card: baseA, persistence: pA } = await makeCollection();
    const deviceB = await loadDevice(cloneBaseRows(pA));
    const colB = deviceB.col;
    const baseB = deviceB.card;

    // A reviews, then deletes. History must survive the delete.
    await colA.answer(baseA.id, 3, 900);
    colA.deleteCardsAndOrphanNotes([baseA.id]);
    expect(colA.cards.has(baseA.id)).toBe(false);
    expect(colA.notes.has(baseA.noteId)).toBe(false);
    expect(colA.events.size).toBe(2);
    expect([...colA.events.values()].map((e) => e.manual?.action ?? e.kind)).toEqual(['review', 'delete']);
    expect(colA.revlog.size).toBe(2);

    // B concurrently reviews Good.
    await colB.answer(baseB.id, 3, 900);
    const reviewEventB = [...colB.events.values()].find((e) => e.kind === 'review')!;

    // Exchange both ways. B's concurrent review is stored in A's event log
    // AND in A's revlog (history preserved) even though A's card row is
    // gone, so both devices end up with all three revlog rows.
    expect(await colA.applyReviewEvents([reviewEventB])).toBe(1);
    expect(colA.cards.has(baseA.id)).toBe(false);
    expect(colA.events.size).toBe(3);
    expect(colA.revlog.size).toBe(3);
    const materialized = [...colA.revlog.values()].find((row) => row.eventId === reviewEventB.eventId);
    expect(materialized).toBeDefined();
    expect(materialized?.cardId).toBe(baseA.id);
    // Re-delivery adds nothing on A, and the card stays deleted.
    expect(await colA.applyReviewEvents([reviewEventB])).toBe(0);
    expect(colA.events.size).toBe(3);
    expect(colA.revlog.size).toBe(3);
    expect(colA.cards.has(baseA.id)).toBe(false);
    expect(await colB.applyReviewEvents([...colA.events.values()])).toBe(2);
    expect(colB.cards.has(baseB.id)).toBe(false);
    expect(colB.notes.has(baseB.noteId)).toBe(false);
    expect(colB.events.size).toBe(3);
    expect(colB.revlog.size).toBe(3);
    // Re-delivery adds nothing.
    expect(await colB.applyReviewEvents([...colA.events.values()])).toBe(0);
    expect(colB.events.size).toBe(3);
    expect(colB.revlog.size).toBe(3);
  });

  it('deleting the same card twice in one call records a single delete event', async () => {
    const { col, card: base } = await makeCollection();
    col.deleteCardsAndOrphanNotes([base.id, base.id]);
    expect(col.cards.has(base.id)).toBe(false);
    expect(col.events.size).toBe(1);
    expect([...col.events.values()].every((e) => e.manual?.action === 'delete')).toBe(true);
    expect(col.revlog.size).toBe(1);
  });

  it('deleting locally preserves events and revlog rows, and undo does not resurrect the card', async () => {
    const { col, card: base } = await makeCollection();
    await col.answer(base.id, 3, 900);
    col.deleteCardsAndOrphanNotes([base.id]);
    expect(col.cards.has(base.id)).toBe(false);
    expect(col.notes.has(base.noteId)).toBe(false);
    expect(col.events.size).toBe(2);
    expect(col.revlog.size).toBe(2);
    // The delete pushed no undo entry, so undo targets the earlier answer;
    // the card must stay deleted (the delete event stays in the log).
    const undone = col.undo();
    expect(undone).toBeDefined();
    expect(col.cards.has(base.id)).toBe(false);
    expect(col.notes.has(base.noteId)).toBe(false);
    expect(col.events.size).toBe(2);
    expect(col.revlog.size).toBe(2);
  });

  it('deleting one card of a note keeps the note; deleting the last card removes it', async () => {
    const { col, deck } = await makeCollection();
    const note = col.addNote(NT_REVERSED, ['front', 'back'], [], deck.id);
    const cards = col.cardsOfNote(note.id);
    expect(cards).toHaveLength(2);
    col.deleteCardsAndOrphanNotes([cards[0].id]);
    expect(col.cards.has(cards[0].id)).toBe(false);
    expect(col.cards.has(cards[1].id)).toBe(true);
    expect(col.notes.has(note.id)).toBe(true);
    col.deleteCardsAndOrphanNotes([cards[1].id]);
    expect(col.cards.has(cards[1].id)).toBe(false);
    expect(col.notes.has(note.id)).toBe(false);
    expect(col.events.size).toBe(2);
    expect([...col.events.values()].every((e) => e.manual?.action === 'delete')).toBe(true);
  });
});

describe('daily counter reconciliation (SYNC_TEST_PLAN §3.2/§3.3)', () => {
  it('a device applying remote reviews gets the same daily counters', async () => {
    const { col: colA, persistence: pA } = await makeCollection();
    const child = colA.getOrCreateDeck('Sync::Child');
    const mkReviewCard = (front: string) => {
      const note = colA.addNote(NT_BASIC, [front, 'back'], [], child.id);
      const card = colA.cardsOfNote(note.id)[0];
      colA.bulk('Prepare review card', (api) => {
        api.putCard({
          ...card,
          state: CardState.Review,
          due: colA.today,
          ivl: 10,
          ease: 2.5,
          reps: 5,
          stability: 10,
          difficulty: 5,
          lastReview: NOW - 10 * 86_400_000,
        });
      });
      return colA.cards.get(card.id)!;
    };
    const rev1 = mkReviewCard('one');
    const rev2 = mkReviewCard('two');
    const newNote = colA.addNote(NT_BASIC, ['three', 'back'], [], child.id);
    const newCard = colA.cardsOfNote(newNote.id)[0];
    await colA.flush();
    const deviceB = await loadDevice(cloneBaseRows(pA));
    const colB = deviceB.col;

    await colA.answer(rev1.id, 3, 900);
    await colA.answer(rev2.id, 3, 900);
    await colA.answer(newCard.id, 3, 900);
    const events = [...colA.events.values()].filter((e) => e.kind === 'review');
    expect(events).toHaveLength(3);

    expect(await colB.applyReviewEvents(events)).toBe(3);
    const childB = [...colB.decks.values()].find((d) => d.uid === child.uid)!;
    const parentB = [...colB.decks.values()].find((d) => d.name === 'Sync')!;
    const childA = colA.decks.get(child.id)!;
    const parentA = [...colA.decks.values()].find((d) => d.name === 'Sync')!;
    for (const [a, b] of [[childA, childB], [parentA, parentB]] as const) {
      expect(b.today?.newDone).toBe(a.today?.newDone);
      expect(b.today?.revDone).toBe(a.today?.revDone);
    }
    expect(childA.today?.newDone).toBe(1);
    expect(childA.today?.revDone).toBe(2);
    expect(childB.today?.newDone).toBe(1);
    expect(childB.today?.revDone).toBe(2);
    // Derived card state agrees too.
    for (const uid of [rev1.uid, rev2.uid, newCard.uid]) {
      const a = [...colA.cards.values()].find((c) => c.uid === uid)!;
      const b = [...colB.cards.values()].find((c) => c.uid === uid)!;
      expectSameDerivedState(a, b);
    }
  });

  it('a corrupted daily counter is repaired from the event log, keeping custom-study extras', async () => {
    const { col, deck, card: base } = await makeCollection();
    await col.answer(base.id, 3, 900);
    col.extendLimits(deck.id, 2, 3);
    expect(col.decks.get(deck.id)!.today?.revDone).toBe(1);
    expect(col.decks.get(deck.id)!.today?.newExtra).toBe(2);
    expect(col.decks.get(deck.id)!.today?.revExtra).toBe(3);
    const current = col.decks.get(deck.id)!;
    col.saveDeck({ ...current, today: { ...current.today!, newDone: 999, revDone: 999 } });
    expect(col.decks.get(deck.id)!.today?.newDone).toBe(999);
    await col.replayStoredEvents();
    const repaired = col.decks.get(deck.id)!.today!;
    expect(repaired.newDone).toBe(0);
    expect(repaired.revDone).toBe(1);
    expect(repaired.newExtra).toBe(2);
    expect(repaired.revExtra).toBe(3);
  });

  it('an undone answer stays undone after replay', async () => {
    const { col, deck } = await makeCollection();
    const note = col.addNote(NT_BASIC, ['fresh', 'back'], [], deck.id);
    const card = col.cardsOfNote(note.id)[0];
    expect(card.state).toBe(CardState.New);

    await col.answer(card.id, 3, 900);
    expect(col.decks.get(deck.id)!.today?.newDone).toBe(1);

    col.undo();
    expect(col.decks.get(deck.id)!.today?.newDone ?? 0).toBe(0);
    expect(col.cards.get(card.id)!.state).toBe(CardState.New);
    // The review event stays in the append-only log, compensated by the
    // undo patch; it must not count again when the log is replayed.
    const review = [...col.events.values()].find((e) => e.kind === 'review')!;
    const patch = [...col.events.values()].find((e) => e.manual?.action === 'patch');
    const undoOf = patch?.manual?.action === 'patch' ? patch.manual.undoOfEventId : undefined;
    expect(undoOf).toBe(review.eventId);

    await col.replayStoredEvents();
    expect(col.decks.get(deck.id)!.today?.newDone ?? 0).toBe(0);
    expect(col.decks.get(deck.id)!.today?.revDone ?? 0).toBe(0);
    expect(col.cards.get(card.id)!.state).toBe(CardState.New);
  });

  it('re-answering after undo counts only the new answer (undo is one-way)', async () => {
    const { col, deck } = await makeCollection();
    const note = col.addNote(NT_BASIC, ['fresh', 'back'], [], deck.id);
    const card = col.cardsOfNote(note.id)[0];

    await col.answer(card.id, 3, 900);
    col.undo();
    await col.answer(card.id, 3, 900);
    expect(col.decks.get(deck.id)!.today?.newDone).toBe(1);
    expect([...col.events.values()].filter((e) => e.kind === 'review')).toHaveLength(2);
    const answeredState = col.cards.get(card.id)!.state;

    await col.replayStoredEvents();
    // Only the fresh answer counts; the compensated original stays excluded.
    expect(col.decks.get(deck.id)!.today?.newDone).toBe(1);
    expect(col.cards.get(card.id)!.state).toBe(answeredState);
  });

  it('a device applying an undone review gets a zero counter', async () => {
    const { col: colA, deck, persistence: pA } = await makeCollection();
    const note = colA.addNote(NT_BASIC, ['fresh', 'back'], [], deck.id);
    const card = colA.cardsOfNote(note.id)[0];
    await colA.flush();
    const deviceB = await loadDevice(cloneBaseRows(pA));
    const colB = deviceB.col;

    await colA.answer(card.id, 3, 900);
    colA.undo();
    expect(colA.decks.get(deck.id)!.today?.newDone ?? 0).toBe(0);

    expect(await colB.applyReviewEvents([...colA.events.values()])).toBe(2);
    const deckB = [...colB.decks.values()].find((d) => d.uid === deck.uid)!;
    expect(deckB.today?.newDone ?? 0).toBe(0);
    expect(deckB.today?.revDone ?? 0).toBe(0);
    expect(colB.cards.get(card.id)!.state).toBe(CardState.New);
  });
});

describe('leech tag after undo (SYNC_TEST_PLAN §6)', () => {
  async function makeLeechDevice() {
    const made = await makeCollection();
    made.col.saveConfig({ ...made.col.configFor(made.card.deckId), leechThreshold: 1, leechAction: 'suspend', relearnSteps: [] });
    await made.col.flush();
    return made;
  }

  it('undoing a leech review removes the tag locally and on a second device; re-leech re-adds it', async () => {
    const { col: colA, card: base, persistence: pA } = await makeLeechDevice();
    const deviceB = await loadDevice(cloneBaseRows(pA));
    const colB = deviceB.col;

    await colA.answer(base.id, 1, 900);
    expect(colA.hasTag(base.noteId, 'leech')).toBe(true);
    const reviewEvent = [...colA.events.values()].find((e) => e.kind === 'review')!;
    expect(reviewEvent.result.leech).toBe(true);

    colA.undo();
    expect(colA.hasTag(base.noteId, 'leech')).toBe(false);
    expect(colA.cards.get(base.id)!.suspended).toBe(false);
    expect(colA.events.size).toBe(2);

    // B applies both events and never gets the tag.
    expect(await colB.applyReviewEvents([...colA.events.values()])).toBe(2);
    expect(colB.hasTag(base.noteId, 'leech')).toBe(false);
    expect(colB.cards.get(base.id)!.suspended).toBe(false);

    // Re-leeching re-adds the tag on both devices.
    await colA.answer(base.id, 1, 900);
    expect(colA.hasTag(base.noteId, 'leech')).toBe(true);
    const releech = [...colA.events.values()].filter((e) => e.kind === 'review').at(-1)!;
    expect(await colB.applyReviewEvents([releech])).toBe(1);
    expect(colB.hasTag(base.noteId, 'leech')).toBe(true);
  });

  it('a manually-added leech tag survives replay when no leech event exists for the card', async () => {
    const { col, card: base } = await makeCollection();
    const note = col.notes.get(base.noteId)!;
    col.bulk('Add leech tag', (api) => {
      api.putNote({ ...note, tags: [...note.tags, 'leech'] });
    });
    expect(col.hasTag(base.noteId, 'leech')).toBe(true);
    await col.replayStoredEvents();
    expect(col.hasTag(base.noteId, 'leech')).toBe(true);
  });
});

describe('broader two-device delivery (SYNC_TEST_PLAN §4 local form)', () => {
  async function answerThreeTimes(col: Collection, cardId: number) {
    await col.answer(cardId, 3, 900);
    await col.answer(cardId, 3, 900);
    await col.answer(cardId, 3, 900);
    return [...col.events.values()].filter((e) => e.kind === 'review');
  }

  it('a partial batch converges once the missing sequence arrives late', async () => {
    const { col: colA, card: base, persistence: pA } = await makeCollection();
    const events = await answerThreeTimes(colA, base.id);
    expect(events.map((e) => e.deviceSequence)).toEqual([1, 2, 3]);
    const finalA = colA.cards.get(base.id)!;

    const deviceB = await loadDevice(cloneBaseRows(pA));
    const colB = deviceB.col;
    // Partial delivery: sequences 1 and 3, with 2 missing. The gap is
    // tolerated (a provisional derived state), not an error.
    expect(await colB.applyReviewEvents([events[0], events[2]])).toBe(2);
    expect(colB.events.size).toBe(2);
    expect(colB.revlog.size).toBe(2);
    // The provisional state advanced past the base revision; its exact
    // revision is not pinned (it counts local writes as well as events).
    expect(colB.cards.get(base.id)!.rev).toBeGreaterThan(base.rev);
    // The late fill converges to exactly the gap-free state.
    expect(await colB.applyReviewEvents([events[1]])).toBe(1);
    expect(colB.events.size).toBe(3);
    expect(colB.revlog.size).toBe(3);
    expectSameDerivedState(finalA, colB.cards.get(base.id)!);

    // A device that received the batch gap-free agrees.
    const deviceC = await loadDevice(cloneBaseRows(pA));
    expect(await deviceC.col.applyReviewEvents(events)).toBe(3);
    expectSameDerivedState(finalA, deviceC.col.cards.get(base.id)!);
    expectSameDerivedState(deviceC.col.cards.get(base.id)!, colB.cards.get(base.id)!);
  });

  it('a restart mid-pull resumes and reaches the uninterrupted final state', async () => {
    const { col: colA, card: base, persistence: pA } = await makeCollection();
    const events = await answerThreeTimes(colA, base.id);
    const finalA = colA.cards.get(base.id)!;

    const deviceB = await loadDevice(cloneBaseRows(pA));
    const colB = deviceB.col;
    const pB = deviceB.persistence;
    expect(await colB.applyReviewEvents([events[0]])).toBe(1);

    // Restart between batches: the stored event survives the reload.
    const reloaded = new Collection(pB);
    reloaded.clock = () => NOW;
    await reloaded.load();
    expect(reloaded.events.size).toBe(1);
    expect(await reloaded.applyReviewEvents([events[1], events[2]])).toBe(2);
    expect(reloaded.events.size).toBe(3);
    expect(reloaded.revlog.size).toBe(3);
    expectSameDerivedState(finalA, reloaded.cards.get(base.id)!);

    const deviceC = await loadDevice(cloneBaseRows(pA));
    expect(await deviceC.col.applyReviewEvents(events)).toBe(3);
    expectSameDerivedState(deviceC.col.cards.get(base.id)!, reloaded.cards.get(base.id)!);
  });

  it('a rescheduling filtered-deck review creates an event that replays home', async () => {
    const { col: colA, deck: homeA, card: base, persistence: pA } = await makeCollection();
    const deviceB = await loadDevice(cloneBaseRows(pA));
    const colB = deviceB.col;

    const filtered = colA.createFiltered('Cram', { search: '', limit: 10, order: 'added', reschedule: true });
    const inFiltered = colA.cards.get(base.id)!;
    expect(inFiltered.deckId).toBe(filtered.id);
    expect(inFiltered.odid).toBe(homeA.id);

    await colA.answer(base.id, 3, 900);
    const after = colA.cards.get(base.id)!;
    expect(after.deckId).toBe(homeA.id);
    expect(after.odid).toBeUndefined();
    const event = [...colA.events.values()].find((e) => e.kind === 'review')!;
    expect(event.deckUid).toBe(homeA.uid);

    expect(await colB.applyReviewEvents([event])).toBe(1);
    const bCard = colB.cards.get(base.id)!;
    expect(bCard.deckId).toBe(homeA.id);
    expectSameDerivedState(after, bCard);
  });
});
