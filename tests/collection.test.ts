import { describe, expect, it } from 'vitest';
import { Collection, DEFAULT_CONFIG_ID, DEFAULT_DECK_ID } from '../src/core/collection';
import { MemoryPersistence, type StoreName } from '../src/core/db';
import { isQuotaError } from '../src/core/storage';
import { DEFAULT_W } from '../src/core/fsrs';
import { NT_BASIC, NT_REVERSED } from '../src/core/notetypes';
import { CardState, type Revlog } from '../src/core/types';

const T0 = new Date(2026, 9, 29, 12, 0, 0).getTime();

async function make(nNotes = 30) {
  const col = new Collection(new MemoryPersistence());
  let now = T0;
  col.clock = () => now;
  await col.load();
  const deck = col.getOrCreateDeck('Lang::Words');
  for (let i = 0; i < nNotes; i++) col.addNote(NT_BASIC, [`q${i}`, `a${i}`], [], deck.id);
  const parent = col.deckByName('Lang')!;
  return { col, deck, parent, advance: (ms: number) => (now += ms) };
}

describe('deck deletion', () => {
  it('restores the protected default deck name after deleting a renamed default deck', async () => {
    const persistence = new MemoryPersistence();
    const col = new Collection(persistence);
    col.clock = () => T0;
    await col.load();

    col.renameDeck(DEFAULT_DECK_ID, 'Test Deck');
    col.addNote(NT_BASIC, ['front', 'back'], [], DEFAULT_DECK_ID);
    expect(col.decks.get(DEFAULT_DECK_ID)?.name).toBe('Test Deck');

    col.deleteDeck(DEFAULT_DECK_ID);
    expect(col.cards.size).toBe(0);
    expect(col.notes.size).toBe(0);
    expect(col.decks.get(DEFAULT_DECK_ID)?.name).toBe('Default');
    expect(col.sortedDecks().map((d) => d.name)).toEqual(['Default']);

    await col.flush();
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.decks.get(DEFAULT_DECK_ID)?.name).toBe('Default');
    expect(reloaded.sortedDecks().map((d) => d.name)).toEqual(['Default']);
  });
});

describe('bulk transaction rollback', () => {
  it('restores maps, indexes, and the pre-existing pending write set after a failed import batch', async () => {
    const persistence = new MemoryPersistence();
    const col = new Collection(persistence);
    col.clock = () => T0;
    await col.load();
    await col.flush();

    // This note is queued before the failing batch and must survive rollback.
    const kept = col.addNote(NT_BASIC, ['keep', 'this'], [], DEFAULT_DECK_ID);
    let failedNoteId = 0;
    let existingTypeRevision = 0;

    expect(() =>
      col.bulk('Import', (api) => {
        failedNoteId = api.newId();
        const existingType = col.notetypes.get(NT_BASIC)!;
        existingTypeRevision = existingType.rev;
        api.putNotetype(existingType);
        api.putNote({
          ...kept,
          id: failedNoteId,
          uid: 'failed-import-uid',
          guid: 'failed-import-guid',
          fields: ['partial', 'record'],
        });
        api.putCard(col.newCard(failedNoteId, DEFAULT_DECK_ID, 0, 1));
        throw new Error('simulated failure during bulk import');
      }),
    ).toThrow('simulated failure during bulk import');

    expect(col.notetypes.get(NT_BASIC)?.rev).toBe(existingTypeRevision);
    expect(col.notes.has(failedNoteId)).toBe(false);
    expect(col.cardsOfNote(failedNoteId)).toEqual([]);
    expect(col.cardsOfNote(kept.id)).toHaveLength(1);
    expect([...col.syncJournal.keys()].some((key) => key.endsWith(`:${failedNoteId}`))).toBe(false);

    await col.flush();
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.notes.has(kept.id)).toBe(true);
    expect(reloaded.cardsOfNote(kept.id)).toHaveLength(1);
    expect(reloaded.notes.has(failedNoteId)).toBe(false);
    expect(reloaded.cardsOfNote(failedNoteId)).toEqual([]);
  });
});

describe('queues and daily limits', () => {
  it('caps new cards by the preset limit and counts answers against parents', async () => {
    const { col, deck, parent } = await make();
    expect(col.counts(deck.id).new).toBe(10);
    expect(col.counts(parent.id).new).toBe(10);
    const s = col.startSession(parent.id);
    for (let i = 0; i < 5; i++) {
      const n = col.nextCard(s);
      expect(n.kind).toBe('card');
      if (n.kind === 'card') col.answer(n.card.id, 4, 1000, s);
    }
    expect(col.counts(parent.id).new).toBe(5);
    expect(col.counts(deck.id).new).toBe(5);
  });

  it('new cards are shown in position order and learning cards come back when due', async () => {
    const { col, deck, advance } = await make(3);
    const s = col.startSession(deck.id);
    const first = col.nextCard(s);
    if (first.kind !== 'card') throw new Error('expected card');
    expect(col.notes.get(first.card.noteId)!.fields[0]).toBe('q0');
    col.answer(first.card.id, 1, 1000, s); // Again -> 1m step
    expect(col.counts(deck.id)).toEqual({ new: 2, learn: 1, review: 0 });
    // Remaining new cards come before the not-yet-due learning card...
    const n2 = col.nextCard(s);
    expect(n2.kind === 'card' && n2.queue).toBe('new');
    // ...and once due, the learning card takes priority.
    advance(76_000);
    const n3 = col.nextCard(s);
    expect(n3.kind === 'card' && n3.card.id).toBe(first.card.id);
  });

  it('finishes with learn-ahead and then reports done', async () => {
    const { col, deck } = await make(1);
    // Learn-ahead is off by default (redesign PR 4, #110); this test
    // exercises the learn-ahead path, so it opts in explicitly.
    col.saveSettings({ learnAheadMins: 20 });
    const s = col.startSession(deck.id);
    let n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error();
    col.answer(n.card.id, 3, 1000, s); // -> 10m step, within the 20m learn-ahead
    n = col.nextCard(s);
    expect(n.kind === 'card' && n.queue).toBe('learn');
    if (n.kind === 'card') col.answer(n.card.id, 3, 1000, s);
    expect(col.cards.get(n.kind === 'card' ? n.card.id : 0)?.state).toBe(CardState.Review);
    expect(col.nextCard(s).kind).toBe('done');
  });

  it('review cards become due on the right day', async () => {
    const { col, deck, advance } = await make(1);
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error();
    col.answer(n.card.id, 4, 1000, s);
    const ivl = col.cards.get(n.card.id)!.ivl;
    expect(col.counts(deck.id).review).toBe(0);
    advance((ivl - 1) * 86_400_000);
    expect(col.counts(deck.id).review).toBe(0);
    advance(86_400_000);
    expect(col.counts(deck.id).review).toBe(1);
  });
});

describe('siblings, undo, leeches, filtered decks', () => {
  it('buries siblings when enabled and unburies at rollover', async () => {
    const { col, deck, advance } = await make(0);
    col.saveConfig({ ...col.configFor(deck.id), buryNew: true });
    const note = col.addNote(NT_REVERSED, ['front', 'back'], [], deck.id);
    const [c1, c2] = col.cardsOfNote(note.id);
    col.answer(c1.id, 3, 1000);
    expect(col.cards.get(c2.id)!.buried).toBe(1);
    expect(col.counts(deck.id).new).toBe(0);
    advance(86_400_000);
    col.checkDayRollover();
    expect(col.cards.get(c2.id)!.buried).toBe(0);
  });

  it('undo appends compensation, preserves revlog and restores daily counters', async () => {
    const { col, deck } = await make(2);
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error();
    const before = structuredClone(col.cards.get(n.card.id));
    col.answer(n.card.id, 3, 1000, s);
    expect(col.revlog.size).toBe(1);
    const entry = col.undo();
    expect(entry?.cardId).toBe(n.card.id);
    expect(col.cards.get(n.card.id)).toMatchObject({
      state: before?.state,
      due: before?.due,
      ivl: before?.ivl,
      reps: before?.reps,
      rev: (before?.rev ?? 0) + 2,
    });
    expect(col.revlog.size).toBe(1);
    expect(col.events.size).toBe(2);
    expect(col.counts(deck.id).new).toBe(2);
  });

  it('tags and suspends leeches', async () => {
    const { col, deck, advance } = await make(1);
    col.saveConfig({ ...col.configFor(deck.id), leechThreshold: 2, leechAction: 'suspend', relearnSteps: [] });
    const card = [...col.cards.values()][0];
    col.answer(card.id, 4, 1000);
    for (let i = 0; i < 2; i++) {
      advance(30 * 86_400_000);
      col.answer(card.id, 1, 1000);
    }
    const c = col.cards.get(card.id)!;
    expect(c.lapses).toBe(2);
    expect(c.suspended).toBe(true);
    expect(col.hasTag(c.noteId, 'leech')).toBe(true);
  });

  it('filtered decks borrow cards and return them', async () => {
    const { col, deck } = await make(5);
    const f = col.createFiltered('Cram', { search: 'q1 or q2', limit: 10, order: 'added', reschedule: true });
    const inF = [...col.cards.values()].filter((c) => c.deckId === f.id);
    expect(inF).toHaveLength(2);
    expect(inF.every((c) => c.odid === deck.id)).toBe(true);
    // Graduating returns the card home.
    col.answer(inF[0].id, 4, 1000);
    expect(col.cards.get(inF[0].id)!.deckId).toBe(deck.id);
    col.emptyFiltered(f.id);
    expect(col.cards.get(inF[1].id)!.deckId).toBe(deck.id);
    expect(col.cards.get(inF[1].id)!.state).toBe(CardState.New);
  });

  it('preview filtered decks do not reschedule', async () => {
    const { col } = await make(2);
    const f = col.createFiltered('Preview', { search: 'q0', limit: 10, order: 'added', reschedule: false });
    const s = col.startSession(f.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error();
    col.answer(n.card.id, 3, 1000, s);
    const c = col.cards.get(n.card.id)!;
    expect(c.state).toBe(CardState.New);
    expect(c.odid).toBeUndefined();
    expect(col.nextCard(s).kind).toBe('done');
  });

  it('renaming a deck renames its children; tags rename hierarchically', async () => {
    const { col, parent } = await make(1);
    col.renameDeck(parent.id, 'Languages');
    expect(col.deckByName('Languages::Words')).toBeDefined();
    const note = [...col.notes.values()][0];
    col.addTags([note.id], ['topic::sub']);
    col.renameTag('topic', 'subject');
    expect(col.notes.get(note.id)!.tags).toContain('subject::sub');
  });
});

describe('gathering across subdecks', () => {
  async function sections() {
    const col = new Collection(new MemoryPersistence());
    let now = T0;
    col.clock = () => now;
    await col.load();
    const decks = ['SD::A', 'SD::B', 'SD::C'].map((n) => col.getOrCreateDeck(n));
    for (const d of decks) for (let i = 0; i < 10; i++) col.addNote(NT_BASIC, [`${d.name} q${i}`, 'a'], [], d.id);
    const top = col.deckByName('SD')!;
    // These tests study 20 new cards across subdecks; the default is 10/day.
    col.saveConfig({ ...col.configFor(top.id), newPerDay: 20 });
    return { col, decks, top, advance: (ms: number) => (now += ms) };
  }

  /** Deck ids of the next `n` cards, answering each with Easy. */
  function studyOrder(col: Collection, deckId: number, n: number): number[] {
    const s = col.startSession(deckId);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const next = col.nextCard(s);
      if (next.kind !== 'card') break;
      out.push(next.card.deckId);
      col.answer(next.card.id, 4, 1000, s);
    }
    return out;
  }

  it('by default takes new cards one subdeck at a time', async () => {
    const { col, decks, top } = await sections();
    const order = studyOrder(col, top.id, 20);
    expect(order).toEqual([...Array(10).fill(decks[0].id), ...Array(10).fill(decks[1].id)]);
  });

  it('"Random cards" interleaves new cards from all subdecks', async () => {
    const { col, decks, top } = await sections();
    col.saveConfig({ ...col.configFor(top.id), newGather: 'random' });
    const order = studyOrder(col, top.id, 20);
    expect(order).toHaveLength(20);
    // All three sections show up within the first ten cards, and the order switches sections often.
    expect(new Set(order.slice(0, 10)).size).toBe(3);
    const switches = order.filter((d, i) => i > 0 && d !== order[i - 1]).length;
    expect(switches).toBeGreaterThan(6);
    expect(new Set(order).size).toBe(decks.length);
  });

  it('the shuffle is stable within a day', async () => {
    const { col, top } = await sections();
    col.saveConfig({ ...col.configFor(top.id), newGather: 'random' });
    const first = () => {
      const n = col.nextCard(col.startSession(top.id));
      return n.kind === 'card' ? n.card.id : 0;
    };
    expect(first()).toBe(first());
  });

  it('"Random" review sort mixes due reviews across subdecks', async () => {
    const { col, decks, top } = await sections();
    // Every card is a due review; subdeck A's are the most overdue, then B, then C.
    const makeReviews = () =>
      col.bulk('setup', (api) => {
        for (const c of [...col.cards.values()]) {
          const overdue = c.deckId === decks[0].id ? 30 : c.deckId === decks[1].id ? 20 : 10;
          api.putCard({ ...c, state: CardState.Review, ivl: 5, ease: 2.5, due: col.today - overdue });
        }
      });
    col.saveConfig({ ...col.configFor(top.id), revPerDay: 100 });

    makeReviews();
    expect(new Set(studyOrder(col, top.id, 10))).toEqual(new Set([decks[0].id]));

    makeReviews();
    col.saveConfig({ ...col.configFor(top.id), reviewSort: 'random' });
    expect(new Set(studyOrder(col, top.id, 10)).size).toBe(3);
  });
});

describe('tutorial seen flag', () => {
  it('defaults tutorialSeen to false and keeps a stored true value', async () => {
    const col = new Collection(new MemoryPersistence());
    col.clock = () => T0;
    await col.load();
    expect(col.settings.tutorialSeen).toBe(false);
    col.saveSettings({ tutorialSeen: true });
    expect(col.settings.tutorialSeen).toBe(true);
  });
});

describe('simple mode defaults', () => {
  it('defaults simpleMode to true and keeps a stored false value', async () => {
    const col = new Collection(new MemoryPersistence());
    col.clock = () => T0;
    await col.load();
    expect(col.settings.simpleMode).toBe(true);
    col.saveSettings({ simpleMode: false });
    expect(col.settings.simpleMode).toBe(false);
  });

  it('uses the consensus simple defaults for new presets', async () => {
    const { col } = await make();
    const conf = col.configs.get(DEFAULT_CONFIG_ID)!;
    expect(conf.newPerDay).toBe(10);
    expect(conf.revPerDay).toBe(9999);
    expect(conf.learnSteps).toEqual([1, 10]);
    expect(conf.relearnSteps).toEqual([10]);
    expect(conf.desiredRetention).toBe(0.9);
    expect(conf.maxIvl).toBe(36500);
    expect(conf.buryNew).toBe(true);
    expect(conf.buryReview).toBe(true);
    expect(conf.buryInterday).toBe(true);
  });
});

describe('revlog factor records shifted FSRS difficulty', () => {
  function lastFactor(col: Collection): number {
    const entries = [...col.revlog.values()];
    return entries[entries.length - 1].factor;
  }

  it('writes shifted difficulty for a known post-answer difficulty (D=5 -> 544)', async () => {
    const { col, deck } = await make(1);
    // Weights whose initial difficulty for Hard is exactly 5: initDifficulty(w, 2)
    // = w[4] - exp(w[5]) + 1, so w[4] = 4 + exp(w[5]) gives D=5.
    const weights = [...DEFAULT_W];
    weights[4] = 4 + Math.exp(DEFAULT_W[5]);
    col.saveConfig({ ...col.configFor(deck.id), fsrsParams: weights });
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error('expected card');
    col.answer(n.card.id, 2, 1000, s);
    expect(col.cards.get(n.card.id)!.difficulty).toBeCloseTo(5, 10);
    // (5-1)/9 + 0.1 = 0.5444... -> 544, not ease x 1000 (a new card's ease is 0).
    expect(lastFactor(col)).toBe(544);
  });

  it('writes 100 for difficulty 1 and 1100 for difficulty 10', async () => {
    // Easy on a new card: initial difficulty is below 1 with default weights, clamped to 1.
    const { col, deck } = await make(1);
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error('expected card');
    col.answer(n.card.id, 4, 1000, s);
    expect(col.cards.get(n.card.id)!.difficulty).toBe(1);
    expect(lastFactor(col)).toBe(100);

    // Again on a new card with w[4] = 10: initial difficulty is exactly 10.
    const second = await make(1);
    const weights = [...DEFAULT_W];
    weights[4] = 10;
    second.col.saveConfig({ ...second.col.configFor(second.deck.id), fsrsParams: weights });
    const s2 = second.col.startSession(second.deck.id);
    const n2 = second.col.nextCard(s2);
    if (n2.kind !== 'card') throw new Error('expected card');
    second.col.answer(n2.card.id, 1, 1000, s2);
    expect(second.col.cards.get(n2.card.id)!.difficulty).toBe(10);
    expect(lastFactor(second.col)).toBe(1100);
  });

  it('keeps ease x 1000 under the SM-2 scheduler', async () => {
    const { col, deck } = await make(1);
    col.saveSettings({ scheduler: 'sm2' });
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error('expected card');
    col.answer(n.card.id, 4, 1000, s);
    expect(col.cards.get(n.card.id)!.ease).toBe(2.5);
    expect(lastFactor(col)).toBe(2500);
  });

  it('preview answers use the card’s stored difficulty in FSRS mode', async () => {
    const { col } = await make(1);
    const card = [...col.cards.values()][0];
    col.bulk('setup', (api) => {
      api.putCard({ ...card, state: CardState.Review, ivl: 5, ease: 2.5, stability: 10, difficulty: 5, due: col.today });
    });
    const f = col.createFiltered('Preview', { search: 'q0', limit: 10, order: 'added', reschedule: false });
    const inF = [...col.cards.values()].filter((c) => c.deckId === f.id);
    expect(inF).toHaveLength(1);
    const s = col.startSession(f.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error('expected card');
    col.answer(n.card.id, 3, 1000, s);
    expect(lastFactor(col)).toBe(544);
  });
});

describe('durable review event log', () => {
  it('stores the complete review intent with card and revlog in one persistence transaction', async () => {
    class RecordingPersistence extends MemoryPersistence {
      batches: string[][] = [];
      async write(puts: Map<StoreName, Map<IDBValidKey, unknown>>, dels: Map<StoreName, Set<IDBValidKey>>) {
        this.batches.push([...puts.keys()]);
        return super.write(puts, dels);
      }
    }
    const persistence = new RecordingPersistence();
    const col = new Collection(persistence);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('Events');
    const note = col.addNote(NT_BASIC, ['question', 'answer'], [], deck.id);
    const card = col.cardsOfNote(note.id)[0];
    await col.flush();
    persistence.batches = [];

    await col.answer(card.id, 3, 1250);
    expect(col.events.size).toBe(1);
    const event = [...col.events.values()][0];
    expect(event.kind).toBe('review');
    expect(event.cardUid).toBe(card.uid);
    expect(event.deckUid).toBe(deck.uid);
    expect(event.baseRev).toBe(card.rev);
    expect(event.baseState).toEqual(card);
    expect(event.rating).toBe(3);
    expect(event.timeMs).toBe(1250);
    expect(event.sched!.now).toBe(T0);
    expect(event.sched!.conf).toEqual(col.configForCard(card));
    expect(event.sched!.fuzzSeed).toBe(card.uid);
    expect(event.sched!.baseMemoryState).toBeNull();
    expect(event.result.card).toEqual(col.cards.get(card.id));
    expect(event.result.revlog!.eventId).toBe(event.eventId);
    expect(event.deviceSequence).toBe(1);
    expect(event.delivery).toBe('pending');

    const answerBatch = persistence.batches.find((batch) => batch.includes('events'));
    expect(answerBatch).toEqual(expect.arrayContaining(['events', 'cards', 'revlog', 'meta']));

    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.events.get(event.eventId)).toEqual(event);
  });

  it('records forget and set-due operations as replayable manual intent envelopes', async () => {
    const { col, deck } = await make(1);
    const card = [...col.cards.values()][0];
    col.forget([card.id], false);
    col.setDueDate([card.id], 5, true);
    await col.flush();

    const events = [...col.events.values()].sort((a, b) => a.deviceSequence - b.deviceSequence);
    expect(events).toHaveLength(2);
    expect(events[0].kind).toBe('manual');
    expect(events[0].rating).toBe(0);
    expect(events[0].sched).toBeNull();
    expect(events[0].manual).toMatchObject({ action: 'forget', resetCounts: false });
    expect(events[0].result.card.state).toBe(CardState.New);
    expect(events[1].kind).toBe('manual');
    expect(events[1].sched).toBeNull();
    expect(events[1].manual).toMatchObject({ action: 'setDueDate', dueDay: col.today + 5, interval: 5 });
    expect(events[1].result.card.state).toBe(CardState.Review);
    expect(events.map((event) => event.deckUid)).toEqual([deck.uid, deck.uid]);
  });

  it('migrates stored v1 review events to compact v3 memory snapshots', async () => {
    const persistence = new MemoryPersistence();
    const col = new Collection(persistence);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('Event migration');
    const note = col.addNote(NT_BASIC, ['front', 'back'], [], deck.id);
    const card = col.cardsOfNote(note.id)[0];
    col.bulk('Prepare legacy review', (api) => api.putCard({
      ...card,
      state: CardState.Review,
      due: col.today,
      ivl: 10,
      ease: 2.5,
      reps: 5,
      stability: 10,
      difficulty: 5,
      lastReview: T0 - 10 * 86_400_000,
    }));
    await col.flush();
    const reviewCard = col.cards.get(card.id)!;
    await col.answer(card.id, 3, 500);
    const current = [...col.events.values()][0];
    const legacy = {
      ...current,
      v: 1,
      sched: {
        ...current.sched!,
        baseMemoryState: undefined,
        revlogs: [],
      },
    };
    persistence.data.get('events')!.set(current.eventId, legacy);

    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    const migrated = reloaded.events.get(current.eventId)!;
    expect(migrated.v).toBe(3);
    expect(migrated.lamport).toBe(current.deviceSequence);
    expect(migrated.sched?.baseMemoryState).toEqual({
      stability: reviewCard.stability,
      difficulty: reviewCard.difficulty,
    });
    expect(migrated.sched).not.toHaveProperty('revlogs');
    await reloaded.flush();
    expect((persistence.data.get('events')!.get(current.eventId) as { v: number }).v).toBe(3);
  });

  it('undoes a review with a compensating event and preserves its revlog', async () => {
    const persistence = new MemoryPersistence();
    const col = new Collection(persistence);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('Undo');
    const note = col.addNote(NT_BASIC, ['front', 'back'], [], deck.id);
    const card = col.cardsOfNote(note.id)[0];
    await col.flush();
    const base = { ...card };
    await col.answer(card.id, 3, 650);
    const review = [...col.events.values()][0];
    expect(col.revlog.size).toBe(1);

    col.undo();
    expect(col.events.size).toBe(2);
    expect(col.revlog.size).toBe(1);
    const compensation = [...col.events.values()].find((event) => event.eventId !== review.eventId)!;
    expect(compensation.kind).toBe('manual');
    expect(compensation.manual?.action).toBe('patch');
    expect(compensation.baseRev).toBe(review.result.card.rev);
    expect(col.cards.get(card.id)).toMatchObject({
      state: base.state,
      due: base.due,
      ivl: base.ivl,
      reps: base.reps,
      rev: base.rev + 2,
    });

    await col.flush();
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    await reloaded.replayStoredEvents();
    expect(reloaded.events.size).toBe(2);
    expect(reloaded.revlog.size).toBe(1);
    expect(reloaded.cards.get(card.id)).toMatchObject({
      state: base.state,
      due: base.due,
      ivl: base.ivl,
      reps: base.reps,
      rev: base.rev + 2,
    });
  });

  it('rotates legacy device sequence once so preview-only history does not create event gaps', async () => {
    const persistence = new MemoryPersistence();
    persistence.data.set('meta', new Map<IDBValidKey, unknown>([
      ['device', { key: 'device', value: { deviceId: 'legacy-device' } }],
      ['deviceSequence', { key: 'deviceSequence', value: 27 }],
    ]));
    const col = new Collection(persistence);
    col.clock = () => T0;
    await col.load();
    expect(col.deviceId).not.toBe('legacy-device');
    expect(col.deviceSequence).toBe(0);
    const migratedId = col.deviceId;
    await col.flush();

    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.deviceId).toBe(migratedId);
    expect(reloaded.deviceSequence).toBe(0);
  });

  it('keeps preview-only filtered reviews out of the sync event log and sequence', async () => {
    const { col, deck } = await make(1);
    const filtered = col.createFiltered('Preview', { search: 'q0', limit: 10, order: 'added', reschedule: false });
    const session = col.startSession(filtered.id);
    const next = col.nextCard(session);
    if (next.kind !== 'card') throw new Error('expected preview card');
    await col.answer(next.card.id, 3, 500, session);
    expect(col.events.size).toBe(0);
    expect(col.deviceSequence).toBe(0);
    expect(col.revlog.size).toBe(1);
    expect(deck.uid).toBeTruthy();
  });
});

describe('UUID review/event identity', () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('gives two reviews in the same millisecond distinct revlog ids and eventIds, and keeps both', async () => {
    const { col, deck } = await make(2);
    // The clock is frozen: both answers happen in the same millisecond.
    const s = col.startSession(deck.id);
    const n1 = col.nextCard(s);
    if (n1.kind !== 'card') throw new Error('expected card');
    col.answer(n1.card.id, 3, 1000, s);
    const n2 = col.nextCard(s);
    if (n2.kind !== 'card') throw new Error('expected card');
    col.answer(n2.card.id, 3, 1000, s);
    const rows = [...col.revlog.values()];
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    expect(new Set(rows.map((r) => r.eventId)).size).toBe(2);
    for (const r of rows) {
      expect(r.eventId).toMatch(UUID_RE);
      expect(r.deviceId).toBe(col.deviceId);
    }
    expect(rows.map((r) => r.deviceSequence)).toEqual([1, 2]);
  });

  it('reseeds newId from the max existing id on load, so ids never go backwards', async () => {
    const p = new MemoryPersistence();
    const col = new Collection(p);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('D');
    col.addNote(NT_BASIC, ['q', 'a'], [], deck.id);
    await col.flush();
    // Reload with the clock set backwards, before every existing id.
    const col2 = new Collection(p);
    col2.clock = () => T0 - 86_400_000;
    await col2.load();
    const maxBefore = Math.max(
      0,
      ...[...col2.cards.keys(), ...col2.notes.keys(), ...col2.notetypes.keys(), ...col2.decks.keys(), ...col2.configs.keys(), ...col2.revlog.keys()],
    );
    expect(col2.newId()).toBeGreaterThan(maxBefore);
    const deck2 = col2.deckByName('D')!;
    col2.addNote(NT_BASIC, ['q2', 'a2'], [], deck2.id);
    const fresh = [...col2.cards.values()].find((c) => c.noteId !== [...col.notes.values()][0].id)!;
    expect(fresh.id).toBeGreaterThan(maxBefore);
    expect(col2.cards.has(fresh.id)).toBe(true);
  });

  it('a retried answer for the same tap produces exactly one revlog row', async () => {
    const { col, deck } = await make(1);
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error('expected card');
    col.answer(n.card.id, 3, 1000, s, 'tap-1');
    col.answer(n.card.id, 3, 1000, s, 'tap-1'); // re-fired tap: double-tap / double keypress
    expect(col.revlog.size).toBe(1);
    expect(s.answered).toBe(1);
    // A genuine second rating (new tap id) counts twice.
    col.answer(n.card.id, 3, 1000, s, 'tap-2');
    expect(col.revlog.size).toBe(2);
    expect(s.answered).toBe(2);
  });

  it('undo frees the tap intent, so the card can be re-answered', async () => {
    const { col, deck } = await make(1);
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error('expected card');
    col.answer(n.card.id, 3, 1000, s, 'tap-1');
    expect(col.revlog.size).toBe(1);
    col.undo();
    expect(col.revlog.size).toBe(1);
    expect(col.events.size).toBe(2);
    col.answer(n.card.id, 3, 1000, s, 'tap-1');
    expect(col.revlog.size).toBe(2);
    expect(col.events.size).toBe(3);
  });

  it('gives every new entity a uid and every new revlog row an eventId', async () => {
    const { col, deck } = await make(1);
    for (const c of col.cards.values()) expect(c.uid).toMatch(UUID_RE);
    for (const n of col.notes.values()) expect(n.uid).toMatch(UUID_RE);
    for (const d of col.decks.values()) expect(d.uid).toMatch(UUID_RE);
    for (const c of col.configs.values()) expect(c.uid).toMatch(UUID_RE);
    for (const nt of col.notetypes.values()) expect(nt.uid).toMatch(/^(builtin-notetype-[1-5]|[0-9a-f-]{36})$/);
    // Uids are unique within each store.
    expect(new Set([...col.cards.values()].map((c) => c.uid)).size).toBe(col.cards.size);
    expect(new Set([...col.notes.values()].map((n) => n.uid)).size).toBe(col.notes.size);
    expect(col.deviceId).toMatch(UUID_RE);
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error('expected card');
    col.answer(n.card.id, 3, 1000, s);
    const row = [...col.revlog.values()][0];
    expect(row.eventId).toMatch(UUID_RE);
    expect(row.deviceId).toBe(col.deviceId);
    expect(row.deviceSequence).toBe(1);
  });

  it('persists one deviceId and a monotonic deviceSequence across reloads', async () => {
    const p = new MemoryPersistence();
    const col = new Collection(p);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('D');
    col.addNote(NT_BASIC, ['q', 'a'], [], deck.id);
    const card = [...col.cards.values()][0];
    col.answer(card.id, 3, 1000);
    col.answer(card.id, 3, 1000);
    expect(col.deviceSequence).toBe(2);
    const firstDevice = col.deviceId;
    await col.flush();
    const col2 = new Collection(p);
    col2.clock = () => T0;
    await col2.load();
    expect(col2.deviceId).toBe(firstDevice);
    expect(col2.deviceSequence).toBe(2);
    col2.answer(card.id, 3, 1000);
    expect(col2.deviceSequence).toBe(3);
    expect([...col2.revlog.values()].map((r) => r.deviceSequence).sort()).toEqual([1, 2, 3]);
  });

  it('backfills uid and eventId for legacy records on load and persists them', async () => {
    const p = new MemoryPersistence();
    // Rows as stored before UUID identity existed: no uid / rev / v / eventId.
    const legacyCard = {
      id: T0, noteId: T0 - 1, deckId: 1, ord: 0, state: CardState.New, due: 1, ivl: 0, ease: 0,
      reps: 0, lapses: 0, step: 0, suspended: false, buried: 0, flag: 0, mod: T0,
    };
    const legacyNote = { id: T0 - 1, guid: 'g', notetypeId: 1, fields: ['q', 'a'], tags: [], mod: T0 };
    const legacyRev = { id: T0 - 1000, cardId: T0, ease: 3, ivl: 0, lastIvl: 0, factor: 2500, time: 1000, type: 1 };
    p.data.set('cards', new Map([[T0, legacyCard]]));
    p.data.set('notes', new Map([[T0 - 1, legacyNote]]));
    p.data.set('revlog', new Map([[T0 - 1000, legacyRev]]));
    const col = new Collection(p);
    col.clock = () => T0;
    await col.load();
    const card = col.cards.get(T0)!;
    expect(card.uid).toMatch(UUID_RE);
    expect(card.rev).toBe(1);
    expect(card.v).toBe(1);
    expect(col.notes.get(T0 - 1)!.uid).toMatch(UUID_RE);
    const row = col.revlog.get(T0 - 1000)!;
    expect(row.eventId).toBe(`legacy-${T0 - 1000}`);
    // Backfill persists: flush, reload, and the same uids survive.
    await col.flush();
    const col2 = new Collection(p);
    col2.clock = () => T0;
    await col2.load();
    expect(col2.cards.get(T0)!.uid).toBe(card.uid);
    expect(col2.revlog.get(T0 - 1000)!.eventId).toBe(`legacy-${T0 - 1000}`);
    // A second load writes nothing further (migration is idempotent).
    await col2.flush();
    expect(col2.cards.get(T0)!.uid).toBe(card.uid);
  });
});

describe('flush on answer (durability)', () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  /** MemoryPersistence that counts persistence writes. */
  class CountingPersistence extends MemoryPersistence {
    writes = 0;
    override async write(
      puts: Map<StoreName, Map<IDBValidKey, unknown>>,
      dels: Map<StoreName, Set<IDBValidKey>>,
    ): Promise<void> {
      this.writes++;
      return super.write(puts, dels);
    }
  }

  async function makeCounted() {
    const p = new CountingPersistence();
    const col = new Collection(p);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('Lang::Words');
    col.addNote(NT_BASIC, ['q0', 'a0'], [], deck.id);
    // Persist the setup so a reload below reads it; only the review itself
    // must survive on the strength of answer().
    await col.flush();
    return { col, p, deck, writesAfterSetup: p.writes };
  }

  /** Answers the one new card with Easy (graduates it) and awaits the flush. */
  async function answerFirst(col: Collection, deckId: number) {
    const s = col.startSession(deckId);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error('expected card');
    await col.answer(n.card.id, 4, 1000, s);
    return { cardId: n.card.id };
  }

  it('persists the review before answer() resolves, with no debounce window pending', async () => {
    const { col, p, deck, writesAfterSetup } = await makeCounted();
    const { cardId } = await answerFirst(col, deck.id);
    const stored = p.data.get('revlog')!;
    expect(stored.size).toBe(1);
    const row = [...stored.values()][0] as Revlog;
    expect(row.cardId).toBe(cardId);
    expect(row.deviceSequence).toBe(1);
    expect(row.eventId).toMatch(UUID_RE);
    const storedCard = p.data.get('cards')!.get(cardId) as { state: CardState; ivl: number };
    expect(storedCard.state).toBe(CardState.Review);
    expect(storedCard.ivl).toBe(col.cards.get(cardId)!.ivl);
    // The deck counters and deviceSequence landed in the same single write.
    expect(p.writes).toBe(writesAfterSetup + 1);
    const metaRow = p.data.get('meta')!.get('deviceSequence') as { value: unknown };
    expect(metaRow.value).toBe(1);
    // Nothing left pending: no further write fires once the debounce window passes.
    const writes = p.writes;
    await new Promise((r) => setTimeout(r, 200));
    expect(p.writes).toBe(writes);
  });

  it('survives a simulated kill: a fresh collection loading the same store sees the review', async () => {
    const { col, p, deck } = await makeCounted();
    const { cardId } = await answerFirst(col, deck.id);
    const answered = col.cards.get(cardId)!;
    // No further flush: the "kill" happens right after answer() resolved.
    const col2 = new Collection(p);
    col2.clock = () => T0;
    await col2.load();
    expect(col2.revlog.size).toBe(1);
    const row = [...col2.revlog.values()][0];
    expect(row.cardId).toBe(cardId);
    expect(row.eventId).toBe([...col.revlog.values()][0].eventId);
    expect(col2.cards.get(cardId)).toEqual(answered);
    expect(col2.deviceSequence).toBe(1);
    expect(col2.counts(deck.id).new).toBe(0);
  });

  it('undo still works after the awaited flush, and the undo persists', async () => {
    const { col, p, deck } = await makeCounted();
    const { cardId } = await answerFirst(col, deck.id);
    // The undo entry survived the flush.
    expect(col.undoLabel).toBe('Answer');
    expect(col.cards.get(cardId)!.state).toBe(CardState.Review);
    const entry = col.undo();
    expect(entry?.cardId).toBe(cardId);
    expect(col.cards.get(cardId)!.state).toBe(CardState.New);
    expect(col.revlog.size).toBe(1);
    expect(col.events.size).toBe(2);
    await col.flush();
    const col2 = new Collection(p);
    col2.clock = () => T0;
    await col2.load();
    expect(col2.revlog.size).toBe(1);
    expect(col2.events.size).toBe(2);
    expect(col2.cards.get(cardId)!.state).toBe(CardState.New);
    expect(col2.counts(deck.id).new).toBe(1);
  });
});

describe('flush recovery after a failed write', () => {
  function quotaError() {
    const e = new Error('The quota has been exceeded.');
    e.name = 'QuotaExceededError';
    return e;
  }

  /** MemoryPersistence that fails the next write, then works again. */
  class FailOncePersistence extends MemoryPersistence {
    failNext = false;
    failWith: Error | null = null;
    override async write(
      puts: Map<StoreName, Map<IDBValidKey, unknown>>,
      dels: Map<StoreName, Set<IDBValidKey>>,
    ): Promise<void> {
      if (this.failNext) {
        this.failNext = false;
        throw this.failWith ?? new Error('write failed');
      }
      return super.write(puts, dels);
    }
  }

  async function makeFailing() {
    const p = new FailOncePersistence();
    const col = new Collection(p);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('Lang::Words');
    col.addNote(NT_BASIC, ['q0', 'a0'], [], deck.id);
    await col.flush();
    return { col, p, deck };
  }

  it('a rejected write does not poison later flushes', async () => {
    const { col, p, deck } = await makeFailing();
    p.failNext = true;
    p.failWith = quotaError();
    col.addNote(NT_BASIC, ['q1', 'a1'], [], deck.id);
    await expect(col.flush()).rejects.toThrow('quota');
    // A second flush, after the failure, succeeds and writes its data.
    col.addNote(NT_BASIC, ['q2', 'a2'], [], deck.id);
    await col.flush();
    expect(p.data.get('notes')!.size).toBe(3);
  });

  it('re-queues the failed batch and retries it on the next flush', async () => {
    const { col, p, deck } = await makeFailing();
    p.failNext = true;
    p.failWith = quotaError();
    col.addNote(NT_BASIC, ['q1', 'a1'], [], deck.id);
    await expect(col.flush()).rejects.toThrow('quota');
    // Nothing landed yet — but nothing was dropped either: a bare retry
    // flush (no new changes) persists the failed batch.
    expect(p.data.get('notes')!.size).toBe(1);
    await col.flush();
    expect(p.data.get('notes')!.size).toBe(2);
  });

  it('surfaces a quota error instead of an unhandled rejection', async () => {
    const { col, p, deck } = await makeFailing();
    const seen: Error[] = [];
    col.onFlushError((err) => seen.push(err));
    p.failNext = true;
    p.failWith = quotaError();
    col.addNote(NT_BASIC, ['q1', 'a1'], [], deck.id);
    await expect(col.flush()).rejects.toThrow('quota');
    expect(seen).toHaveLength(1);
    expect(seen[0].name).toBe('QuotaExceededError');
    expect(isQuotaError(col.lastFlushError)).toBe(true);
    // The next successful flush clears the recorded error.
    await col.flush();
    expect(col.lastFlushError).toBeNull();
  });

  it('recovers the chain after a non-quota write failure too', async () => {
    const { col, p, deck } = await makeFailing();
    p.failNext = true;
    p.failWith = new Error('disk I/O error');
    col.addNote(NT_BASIC, ['q1', 'a1'], [], deck.id);
    await expect(col.flush()).rejects.toThrow('disk I/O error');
    await col.flush();
    expect(p.data.get('notes')!.size).toBe(2);
  });
});
