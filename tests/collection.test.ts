import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { DEFAULT_W } from '../src/core/fsrs';
import { NT_BASIC, NT_REVERSED } from '../src/core/notetypes';
import { CardState } from '../src/core/types';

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

describe('queues and daily limits', () => {
  it('caps new cards by the preset limit and counts answers against parents', async () => {
    const { col, deck, parent } = await make();
    expect(col.counts(deck.id).new).toBe(20);
    expect(col.counts(parent.id).new).toBe(20);
    const s = col.startSession(parent.id);
    for (let i = 0; i < 5; i++) {
      const n = col.nextCard(s);
      expect(n.kind).toBe('card');
      if (n.kind === 'card') col.answer(n.card.id, 4, 1000, s);
    }
    expect(col.counts(parent.id).new).toBe(15);
    expect(col.counts(deck.id).new).toBe(15);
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
    advance(61_000);
    const n3 = col.nextCard(s);
    expect(n3.kind === 'card' && n3.card.id).toBe(first.card.id);
  });

  it('finishes with learn-ahead and then reports done', async () => {
    const { col, deck } = await make(1);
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

  it('undo restores the card, revlog and daily counters', async () => {
    const { col, deck } = await make(2);
    const s = col.startSession(deck.id);
    const n = col.nextCard(s);
    if (n.kind !== 'card') throw new Error();
    const before = structuredClone(col.cards.get(n.card.id));
    col.answer(n.card.id, 3, 1000, s);
    expect(col.revlog.size).toBe(1);
    const entry = col.undo();
    expect(entry?.cardId).toBe(n.card.id);
    expect(col.cards.get(n.card.id)).toEqual(before);
    expect(col.revlog.size).toBe(0);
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
