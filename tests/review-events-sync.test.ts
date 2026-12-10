import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { difficultyShifted } from '../src/core/fsrs';
import { dayOf } from '../src/core/time';
import { nextStates } from '../src/core/scheduler';
import { NT_BASIC } from '../src/core/notetypes';
import { CardState, type Card, type DeckConfig, type ReviewEvent, type Revlog } from '../src/core/types';

const NOW = new Date(2026, 9, 29, 12, 0, 0).getTime();

async function makeCollection() {
  const col = new Collection(new MemoryPersistence());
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
  return { col, deck, card };
}

function remoteReview(base: Card, deckUid: string, conf: DeckConfig): ReviewEvent {
  const foreign = { ...base, id: base.id + 90_000, noteId: base.noteId + 90_000, deckId: base.deckId + 90_000 };
  const occurredAt = NOW + 1_000;
  const sched = {
    now: occurredAt,
    today: dayOf(occurredAt, 4),
    rolloverHour: 4,
    conf: { ...conf },
    scheduler: 'fsrs' as const,
    fuzz: false,
    fuzzSeed: base.uid,
    baseMemoryState: base.stability !== undefined && base.difficulty !== undefined ? { stability: base.stability, difficulty: base.difficulty } : null,
  };
  const outcome = nextStates(foreign, sched, [])[1];
  const next = { ...outcome.card, rev: base.rev + 1 };
  const eventId = 'remote-event-1';
  const revlog: Revlog = {
    id: occurredAt,
    occurredAt,
    eventId,
    deviceId: 'remote-device',
    deviceSequence: 1,
    v: 1,
    cardId: foreign.id,
    ease: 1,
    ivl: outcome.revlogIvl,
    lastIvl: outcome.lastIvl,
    factor: next.difficulty === undefined ? Math.round((next.ease || 0) * 1000) : Math.round(difficultyShifted(next.difficulty) * 1000),
    time: 900,
    type: outcome.revlogType,
    stability: next.stability,
    difficulty: next.difficulty,
  };
  return {
    v: 2,
    eventId,
    kind: 'review',
    cardUid: base.uid,
    deckUid,
    deviceId: 'remote-device',
    deviceSequence: 1,
    occurredAt,
    baseRev: base.rev,
    baseState: { ...foreign },
    rating: 1,
    timeMs: 900,
    sched,
    result: { card: next, revlog },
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
