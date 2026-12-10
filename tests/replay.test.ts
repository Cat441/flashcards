import { describe, expect, it } from 'vitest';
import { difficultyShifted } from '../src/core/fsrs';
import { dayOf } from '../src/core/time';
import { DEFAULT_CONFIG, nextStates } from '../src/core/scheduler';
import { CardState, RevlogType, type Card, type ReviewEvent, type Revlog } from '../src/core/types';
import { ReplayBaseConflictError, replayReviewEvents } from '../src/core/replay';

const NOW = new Date(2026, 9, 29, 12, 0, 0).getTime();
const ROLLOVER = 4;

function card(patch: Partial<Card> = {}): Card {
  return {
    id: 100,
    uid: 'stable-card-uid',
    rev: 1,
    v: 1,
    noteId: 10,
    deckId: 20,
    ord: 0,
    state: CardState.Review,
    due: dayOf(NOW, ROLLOVER),
    ivl: 10,
    ease: 2.5,
    reps: 5,
    lapses: 0,
    step: 0,
    stability: 10,
    difficulty: 5,
    lastReview: NOW - 10 * 86_400_000,
    suspended: false,
    buried: 0,
    flag: 0,
    mod: NOW - 10 * 86_400_000,
    ...patch,
  };
}

function reviewEvent(
  base: Card,
  rating: 1 | 2 | 3 | 4,
  deviceId: string,
  deviceSequence: number,
  occurredAt: number,
  eventId: string,
): ReviewEvent {
  const sched = {
    now: occurredAt,
    today: dayOf(occurredAt, ROLLOVER),
    rolloverHour: ROLLOVER,
    conf: { ...DEFAULT_CONFIG, id: 20, uid: 'config-uid', rev: 1, v: 1, name: 'Default', mod: NOW },
    scheduler: 'fsrs' as const,
    fuzz: false,
    fuzzSeed: base.uid,
    baseMemoryState: base.stability !== undefined && base.difficulty !== undefined ? { stability: base.stability, difficulty: base.difficulty } : null,
  };
  const outcome = nextStates(base, sched, [])[rating];
  const next = { ...outcome.card, rev: base.rev + 1 };
  const revlog: Revlog = {
    id: occurredAt,
    occurredAt,
    eventId,
    deviceId,
    deviceSequence,
    v: 1,
    cardId: base.id,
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
    v: 2,
    eventId,
    kind: 'review',
    cardUid: base.uid,
    deckUid: 'home-deck-uid',
    deviceId,
    deviceSequence,
    occurredAt,
    baseRev: base.rev,
    baseState: { ...base },
    rating,
    timeMs: 900,
    sched,
    result: { card: next, revlog },
    delivery: 'pending',
  };
}

describe('deterministic review replay', () => {
  it('replays concurrent Good and Again events identically across different local numeric IDs', () => {
    const baseA = card({ id: 100, noteId: 10, deckId: 20 });
    const baseB = card({ id: 900, noteId: 90, deckId: 200 });
    const good = reviewEvent(baseA, 3, 'device-a', 1, NOW + 1_000, 'event-good');
    const again = reviewEvent(baseA, 1, 'device-b', 1, NOW + 2_000, 'event-again');

    const replayA = replayReviewEvents(baseA, [good, again], 20);
    const replayB = replayReviewEvents(baseB, [again, good], 200);

    expect(replayA.card).toMatchObject({
      uid: baseA.uid,
      id: 100,
      deckId: 20,
      state: replayB.card.state,
      due: replayB.card.due,
      ivl: replayB.card.ivl,
      reps: replayB.card.reps,
      lapses: replayB.card.lapses,
      stability: replayB.card.stability,
      difficulty: replayB.card.difficulty,
      rev: 3,
    });
    expect(replayB.card.id).toBe(900);
    expect(replayB.card.noteId).toBe(90);
    expect(replayB.card.deckId).toBe(200);
    expect(replayA.revlogs).toHaveLength(2);
    expect(replayB.revlogs).toHaveLength(2);
    expect(replayA.revlogs.map((row) => row.eventId)).toEqual(['event-good', 'event-again']);
    expect(replayB.revlogs.every((row) => row.cardId === 900)).toBe(true);
    expect(replayA.revlogs[1].difficulty).not.toBe(again.result.revlog!.difficulty);
  });

  it('uses cached results when the event base revision and state match', () => {
    const base = card();
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-1');
    const second = reviewEvent(first.result.card, 2, 'device-a', 2, NOW + 2_000, 'event-2');
    const replay = replayReviewEvents(base, [second, first], 20);
    expect(replay.card).toMatchObject({
      state: second.result.card.state,
      due: second.result.card.due,
      ivl: second.result.card.ivl,
      stability: second.result.card.stability,
      difficulty: second.result.card.difficulty,
      rev: 3,
    });
    expect(replay.revlogs.map((row) => row.eventId)).toEqual(['event-1', 'event-2']);
  });

  it('preserves per-device causal order when the wall clock moves backwards', () => {
    const base = card();
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 2_000, 'event-first');
    const second = reviewEvent(
      { ...first.result.card, rev: first.result.card.rev },
      2,
      'device-a',
      2,
      NOW + 1_000,
      'event-second',
    );
    const replay = replayReviewEvents(base, [second, first], 20);
    expect(replay.eventIds).toEqual(['event-first', 'event-second']);
    expect(replay.card.rev).toBe(base.rev + 2);
  });

  it('preserves revision gaps caused by local-only card placement changes', () => {
    const base = card();
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-1');
    const gappedBase = { ...first.result.card, rev: base.rev + 2 };
    const second = reviewEvent(gappedBase, 2, 'device-a', 2, NOW + 2_000, 'event-2');
    const replay = replayReviewEvents(base, [first, second], 20);
    expect(replay.card.rev).toBe(gappedBase.rev + 1);
    expect(replay.eventIds).toEqual(['event-1', 'event-2']);
  });

  it('deduplicates repeated delivery by eventId', () => {
    const base = card();
    const event = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'same-event');
    const replay = replayReviewEvents(base, [event, event], 20);
    expect(replay.eventIds).toEqual(['same-event']);
    expect(replay.revlogs).toHaveLength(1);
    expect(replay.card.rev).toBe(2);
  });

  it('uses device ID and per-device sequence as deterministic tie-breakers for equal timestamps', () => {
    const base = card();
    const a = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-z');
    const b = reviewEvent(base, 2, 'device-a', 2, NOW + 1_000, 'event-a');
    const replay = replayReviewEvents(base, [a, b], 20);
    expect(replay.eventIds).toEqual(['event-z', 'event-a']);
  });

  it('replays manual scheduling patches without manufacturing review rows', () => {
    const base = card();
    const event: ReviewEvent = {
      v: 2,
      eventId: 'manual-patch',
      kind: 'manual',
      cardUid: base.uid,
      deckUid: 'home-deck-uid',
      deviceId: 'device-a',
      deviceSequence: 1,
      occurredAt: NOW + 1_000,
      baseRev: base.rev,
      baseState: { ...base },
      rating: 0,
      timeMs: 0,
      sched: null,
      manual: { action: 'patch', patch: { suspended: true, flag: 3 } },
      result: {
        card: { ...base, suspended: true, flag: 3, rev: base.rev + 1, mod: NOW + 1_000 },
      },
      delivery: 'pending',
    };
    const replay = replayReviewEvents(base, [event], 77);
    expect(replay.card).toMatchObject({ suspended: true, flag: 3, deckId: 77, rev: 2 });
    expect(replay.revlogs).toEqual([]);
  });

  it('clears optional card fields when a manual patch carries null', () => {
    const base = card({ buried: 2, buriedDay: 20 });
    const review = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'review-before-unbury');
    const unbury: ReviewEvent = {
      v: 2,
      eventId: 'manual-unbury',
      kind: 'manual',
      cardUid: base.uid,
      deckUid: 'home-deck-uid',
      deviceId: 'device-b',
      deviceSequence: 1,
      occurredAt: NOW + 2_000,
      baseRev: base.rev,
      baseState: { ...base },
      rating: 0,
      timeMs: 0,
      sched: null,
      manual: { action: 'patch', patch: { buried: 0, buriedDay: null } },
      result: {
        card: { ...base, buried: 0, buriedDay: undefined, rev: base.rev + 1, mod: NOW + 2_000 },
      },
      delivery: 'pending',
    };
    const replay = replayReviewEvents(base, [review, unbury], 20);
    expect(replay.card.buried).toBe(0);
    expect(replay.card.buriedDay).toBeUndefined();
  });

  it('rejects inconsistent base snapshots at the same base revision', () => {
    const base = card();
    const a = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-a');
    const differentBase = card({ ivl: 12 });
    const b = reviewEvent(differentBase, 2, 'device-b', 1, NOW + 2_000, 'event-b');
    expect(() => replayReviewEvents(base, [a, b], 20)).toThrow(ReplayBaseConflictError);
  });

  it('replays supported manual scheduling events when their cached base no longer matches', () => {
    const base = card();
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-review');
    const manual: ReviewEvent = {
      v: 2,
      eventId: 'event-forget',
      kind: 'manual',
      cardUid: base.uid,
      deckUid: 'home-deck-uid',
      deviceId: 'device-b',
      deviceSequence: 1,
      occurredAt: NOW + 2_000,
      baseRev: base.rev,
      baseState: { ...base },
      rating: 0,
      timeMs: 0,
      sched: null,
      manual: { action: 'forget', resetCounts: true, newPosition: 88 },
      result: {
        card: {
          ...base,
          state: CardState.New,
          due: 88,
          ivl: 0,
          ease: 0,
          reps: 0,
          lapses: 0,
          stability: undefined,
          difficulty: undefined,
          lastReview: undefined,
          rev: 2,
          mod: NOW + 2_000,
        },
        revlog: {
          id: NOW + 2_000,
          occurredAt: NOW + 2_000,
          eventId: 'event-forget',
          deviceId: 'device-b',
          deviceSequence: 1,
          v: 1,
          cardId: base.id,
          ease: 0,
          ivl: 0,
          lastIvl: base.ivl,
          factor: 0,
          time: 0,
          type: RevlogType.Manual,
        },
      },
      delivery: 'pending',
    };
    const replay = replayReviewEvents(base, [first, manual], 20);
    expect(replay.card.state).toBe(CardState.New);
    expect(replay.card.due).toBe(88);
    expect(replay.card.stability).toBeUndefined();
    expect(replay.card.reps).toBe(0);
    expect(replay.revlogs).toHaveLength(2);
  });
});
