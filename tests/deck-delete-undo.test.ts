/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection, DEFAULT_DECK_ID, DELETE_UNDO_MS } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { NT_BASIC, NT_REVERSED } from '../src/core/notetypes';
import { CardState } from '../src/core/types';

// Deck delete with a real Undo toast (#125, follow-up to #113). The delete
// is two-phase: beginDeckDelete removes the deck from the live maps but
// records nothing for sync, so cancel restores it exactly; finalize records
// the same delete events and journal entries an immediate delete would.
const T0 = new Date(2026, 9, 29, 12, 0, 0).getTime();

async function make(nNotes = 3) {
  const col = new Collection(new MemoryPersistence());
  let now = T0;
  col.clock = () => now;
  await col.load();
  const deck = col.getOrCreateDeck('Lang::Words');
  for (let i = 0; i < nNotes; i++) col.addNote(NT_BASIC, [`q${i}`, `a${i}`], [], deck.id);
  const parent = col.deckByName('Lang')!;
  return { col, deck, parent, advance: (ms: number) => (now += ms) };
}

function deleteEvents(col: Collection) {
  return [...col.events.values()].filter((e) => e.manual?.action === 'delete');
}

// Parent Lang with a nested filtered deck Lang::Cram pulling cards from
// Lang::Words, whose name sorts after it: the trap case for the delete
// order (the filtered deck must empty before any deck is deleted, or its
// cards return home to an already-deleted deck).
async function makeNestedFiltered(persistence = new MemoryPersistence()) {
  const col = new Collection(persistence);
  col.clock = () => T0;
  await col.load();
  const words = col.getOrCreateDeck('Lang::Words');
  for (let i = 0; i < 3; i++) col.addNote(NT_BASIC, [`q${i}`, `a${i}`], [], words.id);
  const cram = col.createFiltered('Lang::Cram', { search: 'q0 or q1', limit: 10, order: 'added', reschedule: true });
  expect([...col.cards.values()].filter((c) => c.deckId === cram.id)).toHaveLength(2);
  return { col, parent: col.deckByName('Lang')!, words, cram };
}

// Filtered deck OUTSIDE the deleted subtree claiming cards from
// Lang::Words: the #135 hole. Deleting Words must not leave those cards
// with a dead odid, and emptying Cram afterwards must not strand them.
async function makeOutsideFiltered(persistence = new MemoryPersistence()) {
  const col = new Collection(persistence);
  col.clock = () => T0;
  await col.load();
  const words = col.getOrCreateDeck('Lang::Words');
  for (let i = 0; i < 3; i++) col.addNote(NT_BASIC, [`q${i}`, `a${i}`], [], words.id);
  const cram = col.createFiltered('Cram', { search: 'q0 or q1', limit: 10, order: 'added', reschedule: true });
  expect([...col.cards.values()].filter((c) => c.deckId === cram.id)).toHaveLength(2);
  return { col, words, cram };
}

/** Cards whose current deck no longer exists: invisible to study, counts and the tree. (A dead odid with a live deckId is the expected pending-window state for a claimed card; it is resolved at finalize/cancel, and returnHome refuses to strand it meanwhile. During a double-pending window — home deck and outside filtered deck both pending — a claimed card also transiently sits in the pending-deleted filtered deck; that resolves with the home delete and is not counted as stranded by the settled-state assertions below.) */
function stranded(col: Collection) {
  return [...col.cards.values()].filter((c) => !col.decks.has(c.deckId));
}

describe('deck delete undo', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('begin hides the deck and cards at once; cancel restores them with scheduling state intact', async () => {
    const { col, deck } = await make();
    const s = col.startSession(deck.id);
    const first = col.nextCard(s);
    if (first.kind !== 'card') throw new Error('expected card');
    col.answer(first.card.id, 3, 1000, s); // Good -> learning, 10m step
    const before = col.cards.get(first.card.id)!;
    expect(before.state).toBe(CardState.Learning);
    const noteBefore = col.notes.get(before.noteId)!;

    const syncBefore = col.pendingSyncCount();
    expect(col.beginDeckDelete(deck.id)).toBe(true);
    expect(col.decks.has(deck.id)).toBe(false);
    expect(col.cards.size).toBe(0);
    expect(col.notes.size).toBe(0);
    expect(col.counts(deck.id)).toEqual({ new: 0, learn: 0, review: 0 });
    // For a plain deck, nothing syncs during the window: no delete events,
    // and begin adds no journal entries or pending events of its own.
    // (A filtered deck's return-home puts and the renamed-Default rename
    // put are journaled immediately; those intermediate states converge at
    // finalize/cancel.)
    expect(deleteEvents(col)).toHaveLength(0);
    expect(col.pendingSyncCount()).toBe(syncBefore);

    expect(col.cancelDeckDelete(deck.id)).toBe(true);
    expect(col.decks.get(deck.id)?.name).toBe('Lang::Words');
    expect(col.sortedDecks().map((d) => d.name)).toEqual(['Default', 'Lang', 'Lang::Words']);
    const restored = col.cards.get(before.id)!;
    expect(restored.state).toBe(CardState.Learning);
    expect(restored.due).toBe(before.due);
    expect(restored.ivl).toBe(before.ivl);
    expect(restored.reps).toBe(before.reps);
    expect(col.cards.size).toBe(3);
    expect(col.notes.get(noteBefore.id)?.fields).toEqual(['q0', 'a0']);
    expect(deleteEvents(col)).toHaveLength(0);
    // The restore re-asserts records that were already journaled at
    // creation, so it adds no new sync entries either.
    expect(col.pendingSyncCount()).toBe(syncBefore);
  });

  it('finalize records one delete event per card and journals the removals; reload keeps the deck gone', async () => {
    const persistence = new MemoryPersistence();
    const col = new Collection(persistence);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('Lang::Words');
    const parent = col.deckByName('Lang')!;
    for (let i = 0; i < 3; i++) col.addNote(NT_BASIC, [`q${i}`, `a${i}`], [], deck.id);

    expect(col.beginDeckDelete(deck.id)).toBe(true);
    expect(col.finalizeDeckDelete(deck.id)).toBe(true);
    expect(col.decks.has(deck.id)).toBe(false);
    expect(col.cards.size).toBe(0);
    expect(deleteEvents(col)).toHaveLength(3);
    const changes = col.pendingChanges(50);
    expect(changes.filter((c) => c.store === 'cards' && c.data === null)).toHaveLength(3);
    expect(changes.filter((c) => c.store === 'decks' && c.data === null)).toHaveLength(1); // Lang::Words only; its parent Lang stays
    expect(col.decks.has(parent.id)).toBe(true);
    expect(changes.filter((c) => c.store === 'notes' && c.data === null)).toHaveLength(3);

    await col.flush();
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.decks.has(deck.id)).toBe(false);
    expect(reloaded.cards.size).toBe(0);
    expect(deleteEvents(reloaded)).toHaveLength(3);
    // A second reload does not re-finalize: no duplicate delete events.
    await reloaded.flush();
    const reloaded2 = new Collection(persistence);
    reloaded2.clock = () => T0;
    await reloaded2.load();
    expect(deleteEvents(reloaded2)).toHaveLength(3);
  });

  it('the window expires on its own and the delete becomes final', async () => {
    const { col, deck } = await make();
    expect(col.beginDeckDelete(deck.id)).toBe(true);
    expect(deleteEvents(col)).toHaveLength(0);
    vi.advanceTimersByTime(DELETE_UNDO_MS);
    expect(col.decks.has(deck.id)).toBe(false);
    expect(deleteEvents(col)).toHaveLength(3);
    expect(col.cancelDeckDelete(deck.id)).toBe(false);
  });

  it('cancel and finalize return false and change nothing when nothing is pending', async () => {
    const { col, deck } = await make();
    expect(col.beginDeckDelete(9999)).toBe(false);
    expect(col.cancelDeckDelete(deck.id)).toBe(false);
    expect(col.finalizeDeckDelete(deck.id)).toBe(false);
    expect(col.decks.has(deck.id)).toBe(true);
    expect(col.cards.size).toBe(3);
    expect(deleteEvents(col)).toHaveLength(0);
  });

  it('generic undo during the window does not resurrect the pending deck', async () => {
    const { col, deck } = await make(1);
    const s = col.startSession(deck.id);
    const first = col.nextCard(s);
    if (first.kind !== 'card') throw new Error('expected card');
    col.answer(first.card.id, 3, 1000, s);
    const afterReview = col.cards.get(first.card.id)!;
    expect(afterReview.state).toBe(CardState.Learning);

    expect(col.beginDeckDelete(deck.id)).toBe(true);
    // Undoing the review while the delete is pending must not bring the
    // card (or the deck) back: the deck's own Undo toast is the only way.
    const entry = col.undo();
    expect(entry?.label).toBeDefined();
    expect(col.decks.has(deck.id)).toBe(false);
    expect(col.cards.size).toBe(0);

    // The deck's Undo still restores it, with the post-review state.
    expect(col.cancelDeckDelete(deck.id)).toBe(true);
    const restored = col.cards.get(first.card.id)!;
    expect(restored.state).toBe(CardState.Learning);
    expect(restored.due).toBe(afterReview.due);
    expect(restored.ivl).toBe(afterReview.ivl);
  });

  it('deleting the renamed Default deck clears its cards and restores its name; cancel restores both', async () => {
    const { col } = await make(0);
    col.renameDeck(DEFAULT_DECK_ID, 'Test Deck');
    col.addNote(NT_BASIC, ['front', 'back'], [], DEFAULT_DECK_ID);
    expect(col.decks.get(DEFAULT_DECK_ID)?.name).toBe('Test Deck');

    expect(col.beginDeckDelete(DEFAULT_DECK_ID)).toBe(true);
    expect(col.cards.size).toBe(0);
    expect(col.decks.get(DEFAULT_DECK_ID)?.name).toBe('Default');

    expect(col.cancelDeckDelete(DEFAULT_DECK_ID)).toBe(true);
    expect(col.decks.get(DEFAULT_DECK_ID)?.name).toBe('Test Deck');
    expect(col.cards.size).toBe(1);

    // And the finalize path keeps the restored name.
    expect(col.beginDeckDelete(DEFAULT_DECK_ID)).toBe(true);
    expect(col.finalizeDeckDelete(DEFAULT_DECK_ID)).toBe(true);
    expect(col.cards.size).toBe(0);
    expect(col.decks.get(DEFAULT_DECK_ID)?.name).toBe('Default');
    expect(deleteEvents(col)).toHaveLength(1);
  });

  it('a filtered deck delete returns its cards home; cancel puts them back; finalize records no delete events', async () => {
    const { col, deck } = await make();
    const f = col.createFiltered('Cram', { search: 'q0 or q1', limit: 10, order: 'added', reschedule: true });
    const inFiltered = [...col.cards.values()].filter((c) => c.deckId === f.id);
    expect(inFiltered).toHaveLength(2);
    const homeId = deck.id;

    expect(col.beginDeckDelete(f.id)).toBe(true);
    expect(col.decks.has(f.id)).toBe(false);
    // The cards were not destroyed: they went back to their home deck.
    expect([...col.cards.values()].filter((c) => c.deckId === homeId)).toHaveLength(3);
    expect(col.cards.size).toBe(3);

    expect(col.cancelDeckDelete(f.id)).toBe(true);
    expect(col.decks.has(f.id)).toBe(true);
    expect([...col.cards.values()].filter((c) => c.deckId === f.id)).toHaveLength(2);

    // Finalize instead: still no delete events for those cards.
    expect(col.beginDeckDelete(f.id)).toBe(true);
    expect(col.finalizeDeckDelete(f.id)).toBe(true);
    expect(col.decks.has(f.id)).toBe(false);
    expect(col.cards.size).toBe(3);
    expect(deleteEvents(col)).toHaveLength(0);
    expect(col.pendingChanges(50).filter((c) => c.store === 'decks' && c.data === null)).toHaveLength(1);
  });

  it('deleting a parent with a nested filtered deck deletes the cards it returned home', async () => {
    const persistence = new MemoryPersistence();
    const { col, parent } = await makeNestedFiltered(persistence);

    expect(col.beginDeckDelete(parent.id)).toBe(true);
    // The Cram cards went home to Lang::Words before any deck was deleted,
    // so they were deleted with it: no cards left pointing at a deleted deck.
    expect(col.cards.size).toBe(0);
    expect(col.notes.size).toBe(0);
    expect(col.decks.has(parent.id)).toBe(false);

    expect(col.finalizeDeckDelete(parent.id)).toBe(true);
    expect(deleteEvents(col)).toHaveLength(3);
    expect(col.pendingChanges(50).filter((c) => c.store === 'cards' && c.data === null)).toHaveLength(3);
    expect(col.pendingChanges(50).filter((c) => c.store === 'decks' && c.data === null)).toHaveLength(3);

    await col.flush();
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.cards.size).toBe(0);
    expect(deleteEvents(reloaded)).toHaveLength(3);
  });

  it('deleteDeck (immediate path) deletes the same nested filtered-deck cards', async () => {
    const { col, parent } = await makeNestedFiltered();
    col.deleteDeck(parent.id);
    expect(col.cards.size).toBe(0);
    expect(col.notes.size).toBe(0);
    expect(deleteEvents(col)).toHaveLength(3);
  });

  it('cancel does not clobber a shared note edited through a surviving card during the window', async () => {
    const { col, deck } = await make(0);
    const other = col.getOrCreateDeck('Other');
    const note = col.addNote(NT_REVERSED, ['front', 'back'], [], deck.id);
    const cards = col.cardsOfNote(note.id);
    expect(cards).toHaveLength(2);
    col.setDeck([cards[1].id], other.id); // one card survives in Other

    expect(col.beginDeckDelete(deck.id)).toBe(true);
    expect(col.notes.has(note.id)).toBe(true); // the surviving card keeps it
    expect(col.cards.size).toBe(1);

    // Edit the note through the surviving card during the window.
    col.updateNote({ ...col.notes.get(note.id)!, fields: ['edited', 'back'] });

    expect(col.cancelDeckDelete(deck.id)).toBe(true);
    expect(col.notes.get(note.id)?.fields).toEqual(['edited', 'back']);
    // The deck's own card is back in place.
    expect(col.cards.get(cards[0].id)?.deckId).toBe(deck.id);
    // (updateNote also regenerates the deck card's ord as a new card while
    // it is pending-deleted, so the total is 3, not 2; that is pre-existing
    // updateNote behaviour, the same as editing after an immediate delete.)
  });

  it('a delete interrupted by reload finalizes on load', async () => {
    const persistence = new MemoryPersistence();
    const col = new Collection(persistence);
    col.clock = () => T0;
    await col.load();
    const deck = col.getOrCreateDeck('Lang::Words');
    for (let i = 0; i < 2; i++) col.addNote(NT_BASIC, [`q${i}`, `a${i}`], [], deck.id);

    expect(col.beginDeckDelete(deck.id)).toBe(true);
    await col.flush();
    // The app is killed before the window expires: no timer fires.
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.decks.has(deck.id)).toBe(false);
    expect(reloaded.cards.size).toBe(0);
    expect(deleteEvents(reloaded)).toHaveLength(2);
    expect(reloaded.cancelDeckDelete(deck.id)).toBe(false);
  });

  it('deleting a home deck deletes cards claimed by an outside filtered deck; none strand', async () => {
    const persistence = new MemoryPersistence();
    const { col, words, cram } = await makeOutsideFiltered(persistence);

    expect(col.beginDeckDelete(words.id)).toBe(true);
    // During the window the claimed cards stay visible in the outside
    // filtered deck: the delete is not real yet. Their odid points at the
    // pending-deleted deck, which is the expected window state — they are
    // still reachable through their (live) deckId.
    const claimed = [...col.cards.values()].filter((c) => c.deckId === cram.id);
    expect(claimed).toHaveLength(2);
    expect(claimed.every((c) => c.odid === words.id)).toBe(true);
    expect(stranded(col)).toHaveLength(0);

    expect(col.finalizeDeckDelete(words.id)).toBe(true);
    expect(col.cards.size).toBe(0);
    expect(col.notes.size).toBe(0); // the claimed cards' notes orphan with them
    expect(deleteEvents(col)).toHaveLength(3);
    expect(col.pendingChanges(50).filter((c) => c.store === 'cards' && c.data === null)).toHaveLength(3);
    expect(col.pendingChanges(50).filter((c) => c.store === 'notes' && c.data === null)).toHaveLength(3);
    // Emptying the outside filtered deck afterwards has nothing to strand.
    col.emptyFiltered(cram.id);
    expect(stranded(col)).toHaveLength(0);

    await col.flush();
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.cards.size).toBe(0);
    expect(deleteEvents(reloaded)).toHaveLength(3);
  });

  it('cancel restores cards claimed by an outside filtered deck to that deck', async () => {
    const { col, words, cram } = await makeOutsideFiltered();
    expect(col.beginDeckDelete(words.id)).toBe(true);
    expect(col.cancelDeckDelete(words.id)).toBe(true);
    const claimed = [...col.cards.values()].filter((c) => c.deckId === cram.id);
    expect(claimed).toHaveLength(2);
    expect(claimed.every((c) => c.odid === words.id)).toBe(true);
    expect(col.cards.size).toBe(3);
    expect(stranded(col)).toHaveLength(0);
  });

  it('emptying the outside filtered deck during the window does not strand its cards', async () => {
    const { col, words, cram } = await makeOutsideFiltered();
    expect(col.beginDeckDelete(words.id)).toBe(true);
    col.emptyFiltered(cram.id);
    // The home deck is gone from the live maps, so return-home has nowhere
    // to go: the cards stay claimed instead of stranding in a dead deck.
    expect([...col.cards.values()].filter((c) => c.deckId === cram.id)).toHaveLength(2);
    expect(stranded(col)).toHaveLength(0);

    // Cancel puts everything back where it was.
    expect(col.cancelDeckDelete(words.id)).toBe(true);
    expect([...col.cards.values()].filter((c) => c.deckId === cram.id)).toHaveLength(2);

    // Finalize instead: the claimed cards are deleted with the deck.
    expect(col.beginDeckDelete(words.id)).toBe(true);
    col.emptyFiltered(cram.id);
    expect(col.finalizeDeckDelete(words.id)).toBe(true);
    expect(col.cards.size).toBe(0);
    expect(deleteEvents(col)).toHaveLength(3);
    expect(stranded(col)).toHaveLength(0);
  });

  it('a claimed card re-homed during the window survives finalize', async () => {
    const { col, words, cram } = await makeOutsideFiltered();
    const other = col.getOrCreateDeck('Other');
    const claimed = [...col.cards.values()].filter((c) => c.deckId === cram.id);
    expect(col.beginDeckDelete(words.id)).toBe(true);
    col.setDeck([claimed[0].id], other.id); // re-home: odid now points at Other
    expect(col.finalizeDeckDelete(words.id)).toBe(true);
    expect(col.cards.size).toBe(1);
    expect(col.cards.get(claimed[0].id)?.odid).toBe(other.id);
    expect(col.cards.get(claimed[0].id)?.deckId).toBe(cram.id);
    expect(deleteEvents(col)).toHaveLength(2);
    expect(stranded(col)).toHaveLength(0);
  });

  it('a delete interrupted by reload finalizes the outside-claimed cards too', async () => {
    const persistence = new MemoryPersistence();
    const { col, words } = await makeOutsideFiltered(persistence);
    expect(col.beginDeckDelete(words.id)).toBe(true);
    await col.flush();
    // The app is killed before the window expires: no timer fires.
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.cards.size).toBe(0);
    expect(reloaded.notes.size).toBe(0);
    expect(deleteEvents(reloaded)).toHaveLength(3);
    expect(stranded(reloaded)).toHaveLength(0);
  });

  it('deleteDeck (immediate path) deletes cards claimed by an outside filtered deck', async () => {
    const { col, words, cram } = await makeOutsideFiltered();
    col.deleteDeck(words.id);
    expect(col.cards.size).toBe(0);
    expect(col.notes.size).toBe(0);
    expect(deleteEvents(col)).toHaveLength(3);
    col.emptyFiltered(cram.id);
    expect(stranded(col)).toHaveLength(0);
  });

  it('overlapping deletes: deleting the outside filtered deck while the home delete is pending loses nothing (#135 review)', async () => {
    const { col, words, cram } = await makeOutsideFiltered();
    expect(col.beginDeckDelete(words.id)).toBe(true);
    expect(col.beginDeckDelete(cram.id)).toBe(true);
    // The filtered deck's begin must not sweep the claimed cards into its
    // own delete: their home deck's pending delete owns them, and deleting
    // a filtered deck never deletes cards. They stay live in the filtered
    // deck (whose deck record is itself pending-deleted — the transient
    // double-pending state, resolved when the home delete finalizes or
    // cancels) with their odid intact.
    const stillClaimed = [...col.cards.values()].filter((c) => c.deckId === cram.id);
    expect(stillClaimed).toHaveLength(2);
    expect(stillClaimed.every((c) => c.odid === words.id)).toBe(true);
    expect(deleteEvents(col)).toHaveLength(0);

    expect(col.cancelDeckDelete(words.id)).toBe(true);
    // Home restored, and the filtered deck is gone, so the claimed cards
    // return home instead of to the deleted deck.
    expect(col.cards.size).toBe(3);
    expect([...col.cards.values()].filter((c) => c.deckId === words.id)).toHaveLength(3);
    expect(deleteEvents(col)).toHaveLength(0);
    expect(stranded(col)).toHaveLength(0);

    expect(col.finalizeDeckDelete(cram.id)).toBe(true);
    expect(col.cards.size).toBe(3);
    expect(deleteEvents(col)).toHaveLength(0);
    expect(stranded(col)).toHaveLength(0);
  });

  it('overlapping deletes interrupted by reload finalize both, with a delete event per card (#135 review)', async () => {
    const persistence = new MemoryPersistence();
    const { col, words, cram } = await makeOutsideFiltered(persistence);
    expect(col.beginDeckDelete(words.id)).toBe(true);
    expect(col.beginDeckDelete(cram.id)).toBe(true);
    await col.flush();
    // The app is killed before either window expires: no timer fires.
    const reloaded = new Collection(persistence);
    reloaded.clock = () => T0;
    await reloaded.load();
    expect(reloaded.cards.size).toBe(0);
    expect(reloaded.notes.size).toBe(0);
    // Home card + both claimed cards each record a delete event.
    expect(deleteEvents(reloaded)).toHaveLength(3);
    expect(stranded(reloaded)).toHaveLength(0);
  });

  it('overlapping deletes expiring on their own delete the claimed cards with events (#135 review)', async () => {
    const { col, words, cram } = await makeOutsideFiltered();
    expect(col.beginDeckDelete(words.id)).toBe(true);
    expect(col.beginDeckDelete(cram.id)).toBe(true);
    vi.advanceTimersByTime(DELETE_UNDO_MS);
    expect(col.cards.size).toBe(0);
    expect(col.notes.size).toBe(0);
    expect(deleteEvents(col)).toHaveLength(3);
    expect(stranded(col)).toHaveLength(0);
  });

  it('finalizing the home delete then cancelling the filtered delete does not resurrect the claimed cards (#135 review)', async () => {
    const { col, words, cram } = await makeOutsideFiltered();
    expect(col.beginDeckDelete(words.id)).toBe(true);
    expect(col.beginDeckDelete(cram.id)).toBe(true);
    expect(col.finalizeDeckDelete(words.id)).toBe(true);
    // The claimed cards were deleted with the home deck.
    expect(col.cards.size).toBe(0);
    expect(deleteEvents(col)).toHaveLength(3);
    expect(col.cancelDeckDelete(cram.id)).toBe(true);
    // Cancelling the filtered delete restores the deck, not cards another
    // delete already deleted with events.
    expect(col.decks.has(cram.id)).toBe(true);
    expect(col.cards.size).toBe(0);
    expect(col.notes.size).toBe(0);
    expect(deleteEvents(col)).toHaveLength(3);
    expect(stranded(col)).toHaveLength(0);
  });

  it('cancelling both overlapping deletes restores the claimed cards to the filtered deck (#135 review)', async () => {
    const { col, words, cram } = await makeOutsideFiltered();
    expect(col.beginDeckDelete(words.id)).toBe(true);
    expect(col.beginDeckDelete(cram.id)).toBe(true);
    expect(col.cancelDeckDelete(cram.id)).toBe(true);
    expect(col.cancelDeckDelete(words.id)).toBe(true);
    const claimed = [...col.cards.values()].filter((c) => c.deckId === cram.id);
    expect(claimed).toHaveLength(2);
    expect(claimed.every((c) => c.odid === words.id)).toBe(true);
    expect(col.cards.size).toBe(3);
    expect(deleteEvents(col)).toHaveLength(0);
    expect(stranded(col)).toHaveLength(0);
  });

  // A sync pull landing inside the delete window (#64): the remote deck
  // doc was pushed before the delete, so the pull delivers it while the
  // row is gone from the live maps and the delete is not final yet. The
  // pull must not resurrect the deck, and the next push must carry the
  // deletion (with a tombstone), not an upsert of the resurrected row.
  it('a pull inside the delete window does not resurrect the deck (#64)', async () => {
    const { col, deck, parent } = await make();
    const deckRow = { ...col.decks.get(deck.id)! };
    expect(col.beginDeckDelete(deck.id)).toBe(true);
    expect(col.decks.has(deck.id)).toBe(false);

    col.beginRemoteApply();
    expect(col.applyFirestoreRecord('decks', deckRow as unknown as Record<string, unknown>)).toBe(false);
    col.endRemoteApply();
    expect(col.decks.has(deck.id)).toBe(false);

    vi.advanceTimersByTime(DELETE_UNDO_MS);
    expect(col.decks.has(deck.id)).toBe(false);
    expect(col.peekDeletedUid('decks', deck.id)).toBe(deckRow.uid);
    const changes = col.pendingChanges(50);
    const deckChange = changes.filter((c) => c.key === `decks:${deck.id}`);
    expect(deckChange).toHaveLength(1);
    expect(deckChange[0].data).toBeNull();
    expect(col.decks.has(parent.id)).toBe(true);
  });

  it('finalize removes a deck row resurrected during the window (#64)', async () => {
    const { col, deck } = await make();
    const deckRow = { ...col.decks.get(deck.id)! };
    expect(col.beginDeckDelete(deck.id)).toBe(true);
    // A row resurrected by a path the pull guard does not cover, put back
    // straight into the live maps with no sync bookkeeping of its own.
    col.decks.set(deck.id, deckRow);
    expect(col.decks.has(deck.id)).toBe(true);

    expect(col.finalizeDeckDelete(deck.id)).toBe(true);
    expect(col.decks.has(deck.id)).toBe(false);
    expect(col.peekDeletedUid('decks', deck.id)).toBe(deckRow.uid);
    const changes = col.pendingChanges(50);
    const deckChange = changes.filter((c) => c.key === `decks:${deck.id}`);
    expect(deckChange).toHaveLength(1);
    expect(deckChange[0].data).toBeNull();
  });

  it('deck with cards: a pull inside the window resurrects nothing after finalize (#64)', async () => {
    const { col, deck } = await make();
    const deckRow = { ...col.decks.get(deck.id)! };
    const cardRows = [...col.cards.values()].map((c) => ({ ...c }));
    expect(col.beginDeckDelete(deck.id)).toBe(true);
    expect(col.cards.size).toBe(0);

    // The pull delivers the remote deck doc and its card docs. The deck
    // doc is skipped by the pending-delete guard; the card docs still
    // materialise (the event log has no delete events yet), and finalize
    // must remove them again.
    col.beginRemoteApply();
    expect(col.applyFirestoreRecord('decks', deckRow as unknown as Record<string, unknown>)).toBe(false);
    for (const card of cardRows) {
      expect(col.applyFirestoreRecord('cards', card as unknown as Record<string, unknown>)).toBe(true);
    }
    col.endRemoteApply();
    expect(col.decks.has(deck.id)).toBe(false);
    expect(col.cards.size).toBe(3);

    vi.advanceTimersByTime(DELETE_UNDO_MS);
    expect(col.decks.has(deck.id)).toBe(false);
    expect(col.cards.size).toBe(0);
    expect(deleteEvents(col)).toHaveLength(3);
    const changes = col.pendingChanges(50);
    const deckChange = changes.filter((c) => c.key === `decks:${deck.id}`);
    expect(deckChange).toHaveLength(1);
    expect(deckChange[0].data).toBeNull();
    expect(changes.filter((c) => c.store === 'cards' && c.data === null)).toHaveLength(3);
    expect(changes.filter((c) => c.store === 'cards' && c.data !== null)).toHaveLength(0);
  });

  it('the deck menu wires delete to begin/cancel, never to the generic undo stack', () => {
    const detail = readFileSync(join(process.cwd(), 'src/ui/DeckDetail.tsx'), 'utf8');
    expect(detail).toContain('col.beginDeckDelete(d.id)');
    expect(detail).toContain('col.cancelDeckDelete(d.id)');
    expect(detail).toContain("label: 'Undo'");
    // The toast's Undo restores this deck only; it must not call col.undo().
    const deleteBlock = detail.slice(detail.indexOf('beginDeckDelete'));
    expect(deleteBlock.slice(0, 600)).not.toContain('col.undo()');
  });
});
