import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { difficultyShifted } from '../src/core/fsrs';
import { dayOf } from '../src/core/time';
import { nextStates } from '../src/core/scheduler';
import { NT_BASIC } from '../src/core/notetypes';
import { CardState, RevlogType, type ReviewEvent, type Revlog } from '../src/core/types';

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

function remoteReview(base: ReturnType<typeof makeCollection> extends Promise<infer T> ? T extends { card: infer C } ? C : never : never, deckUid: string): ReviewEvent {
  const foreign = { ...base, id: base.id + 90_000, noteId: base.noteId + 90_000, deckId: base.deckId + 90_000 };
  const occurredAt = NOW + 1_000;
  const conf = { ...({} as typeof base), ...({} as object) } as never;
  void conf;
  return {} as ReviewEvent;
}
