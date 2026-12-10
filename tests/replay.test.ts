import { describe, expect, it } from 'vitest';
import { difficultyShifted } from '../src/core/fsrs';
import { dayOf } from '../src/core/time';
import { DEFAULT_CONFIG, elapsedDays, nextStates, SCHED_VERSIONS } from '../src/core/scheduler';
import { CardState, RevlogType, type Card, type ReviewEvent, type Revlog } from '../src/core/types';
import { ReplayBaseConflictError, replayReviewEvents } from '../src/core/replay';
import { orderByLamport } from '../src/core/event-order';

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
  lamport: number,
  fuzz = false,
): ReviewEvent {
  const sched = {
    now: occurredAt,
    today: dayOf(occurredAt, ROLLOVER),
    rolloverHour: ROLLOVER,
    conf: { ...DEFAULT_CONFIG, id: 20, uid: 'config-uid', rev: 1, v: 1, name: 'Default', mod: NOW },
    scheduler: 'fsrs' as const,
    fuzz,
    fuzzSeed: base.uid,
    baseMemoryState: base.stability !== undefined && base.difficulty !== undefined ? { stability: base.stability, difficulty: base.difficulty } : null,
    schedVersion: SCHED_VERSIONS.fsrs,
    elapsedDays: elapsedDays(base, { today: dayOf(occurredAt, ROLLOVER), rolloverHour: ROLLOVER }),
    seedReps: base.reps,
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
    v: 3,
    eventId,
    kind: 'review',
    cardUid: base.uid,
    deckUid: 'home-deck-uid',
    deviceId,
    deviceSequence,
    lamport,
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
    const good = reviewEvent(baseA, 3, 'device-a', 1, NOW + 1_000, 'event-good', 1);
    const again = reviewEvent(baseA, 1, 'device-b', 1, NOW + 2_000, 'event-again', 1);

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
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-1', 1);
    const second = reviewEvent(first.result.card, 2, 'device-a', 2, NOW + 2_000, 'event-2', 2);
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
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 2_000, 'event-first', 1);
    const second = reviewEvent(
      { ...first.result.card, rev: first.result.card.rev },
      2,
      'device-a',
      2,
      NOW + 1_000,
      'event-second',
      2,
    );
    const replay = replayReviewEvents(base, [second, first], 20);
    expect(replay.eventIds).toEqual(['event-first', 'event-second']);
    expect(replay.card.rev).toBe(base.rev + 2);
  });

  it('preserves revision gaps caused by local-only card placement changes', () => {
    const base = card();
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-1', 1);
    const gappedBase = { ...first.result.card, rev: base.rev + 2 };
    const second = reviewEvent(gappedBase, 2, 'device-a', 2, NOW + 2_000, 'event-2', 2);
    const replay = replayReviewEvents(base, [first, second], 20);
    expect(replay.card.rev).toBe(gappedBase.rev + 1);
    expect(replay.eventIds).toEqual(['event-1', 'event-2']);
  });

  it('deduplicates repeated delivery by eventId', () => {
    const base = card();
    const event = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'same-event', 1);
    const replay = replayReviewEvents(base, [event, event], 20);
    expect(replay.eventIds).toEqual(['same-event']);
    expect(replay.revlogs).toHaveLength(1);
    expect(replay.card.rev).toBe(2);
  });

  it('orders by Lamport before timestamp: a later-observed event sorts after despite an earlier wall clock', () => {
    const base = card();
    // B's clock runs behind: B's event reads earlier, but B observed A's
    // event first, so B's Lamport timestamp is strictly larger. Under the
    // old (occurredAt, deviceId, eventId) order this replayed backwards.
    const a = reviewEvent(base, 3, 'device-a', 1, NOW + 2_000, 'event-a', 5);
    const b = reviewEvent(base, 2, 'device-b', 1, NOW + 1_000, 'event-b', 6);
    const replay = replayReviewEvents(base, [b, a], 20);
    expect(replay.eventIds).toEqual(['event-a', 'event-b']);
  });

  it('breaks equal Lamport timestamps by device ID, not by wall clock', () => {
    const base = card();
    const a = reviewEvent(base, 3, 'device-a', 1, NOW + 2_000, 'event-a', 1);
    const b = reviewEvent(base, 2, 'device-b', 1, NOW + 1_000, 'event-b', 1);
    const replay = replayReviewEvents(base, [b, a], 20);
    expect(replay.eventIds).toEqual(['event-a', 'event-b']);
  });

  it('orders same-device events by Lamport when the wall clock moves backwards', () => {
    const base = card();
    const a = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-z', 1);
    const b = reviewEvent(base, 2, 'device-a', 2, NOW + 1_000, 'event-a', 2);
    const replay = replayReviewEvents(base, [b, a], 20);
    expect(replay.eventIds).toEqual(['event-z', 'event-a']);
  });

  it('breaks a full Lamport and device tie by event ID', () => {
    const ordered = orderByLamport([
      { eventId: 'event-b', lamport: 1, deviceId: 'device-a' },
      { eventId: 'event-a', lamport: 1, deviceId: 'device-a' },
    ]);
    expect(ordered.map((item) => item.eventId)).toEqual(['event-a', 'event-b']);
  });

  it('replays manual scheduling patches without manufacturing review rows', () => {
    const base = card();
    const event: ReviewEvent = {
      v: 3,
      eventId: 'manual-patch',
      kind: 'manual',
      cardUid: base.uid,
      deckUid: 'home-deck-uid',
      deviceId: 'device-a',
      deviceSequence: 1,
      lamport: 1,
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
    const review = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'review-before-unbury', 1);
    const unbury: ReviewEvent = {
      v: 3,
      eventId: 'manual-unbury',
      kind: 'manual',
      cardUid: base.uid,
      deckUid: 'home-deck-uid',
      deviceId: 'device-b',
      deviceSequence: 1,
      lamport: 1,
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
    const a = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-a', 1);
    const differentBase = card({ ivl: 12 });
    const b = reviewEvent(differentBase, 2, 'device-b', 1, NOW + 2_000, 'event-b', 1);
    expect(() => replayReviewEvents(base, [a, b], 20)).toThrow(ReplayBaseConflictError);
  });

  it('replays supported manual scheduling events when their cached base no longer matches', () => {
    const base = card();
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-review', 1);
    const manual: ReviewEvent = {
      v: 3,
      eventId: 'event-forget',
      kind: 'manual',
      cardUid: base.uid,
      deckUid: 'home-deck-uid',
      deviceId: 'device-b',
      deviceSequence: 1,
      lamport: 1,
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

  it('replays a concurrent review from its pinned elapsed days, not from the replayed card', () => {
    const base = card({ lastReview: NOW - 12 * 86_400_000 });
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-first', 1);
    const second = reviewEvent(base, 3, 'device-b', 1, NOW + 2_000, 'event-second', 2);
    const replay = replayReviewEvents(base, [second, first], 20);
    const pinned = nextStates(first.result.card, second.sched!, [])[3];
    const unpinned = nextStates(
      first.result.card,
      { ...second.sched!, elapsedDays: undefined, seedReps: undefined },
      [],
    )[3];
    // The fixture must actually distinguish the two computations: the
    // replayed card was reviewed a moment ago (elapsed 0), while the
    // concurrent event was computed 12 days after the previous review.
    expect(pinned.card.stability).not.toBe(unpinned.card.stability);
    expect(replay.card.stability).toBe(pinned.card.stability);
    expect(replay.card.ivl).toBe(pinned.card.ivl);
  });

  it('replays a concurrent review with its pinned fuzz-seed reps', () => {
    const base = card({ lastReview: NOW - 12 * 86_400_000 });
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-first', 1, true);
    const second = reviewEvent(base, 3, 'device-b', 1, NOW + 2_000, 'event-second', 2, true);
    const replay = replayReviewEvents(base, [second, first], 20);
    const pinned = nextStates(first.result.card, second.sched!, [])[3];
    // The unpinned draw uses the replayed card's incremented reps as the
    // fuzz seed instead of the originating card's pinned reps, so the
    // fixture must actually distinguish the two draws.
    const unpinned = nextStates(first.result.card, { ...second.sched!, seedReps: undefined }, [])[3];
    expect(pinned.card.ivl).not.toBe(unpinned.card.ivl);
    expect(replay.card.ivl).toBe(pinned.card.ivl);
    expect(replay.card.stability).toBe(pinned.card.stability);
  });

  it('freezes replay at a review event with an unsupported scheduler version', () => {
    const base = card();
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-1', 1);
    const future = reviewEvent(first.result.card, 3, 'device-b', 1, NOW + 2_000, 'event-future', 2);
    const futureEvent: ReviewEvent = { ...future, sched: { ...future.sched!, schedVersion: 'fsrs-9/candidate-1' } };
    const replay = replayReviewEvents(base, [futureEvent, first], 20);
    expect(replay.card).toMatchObject({
      state: first.result.card.state,
      due: first.result.card.due,
      ivl: first.result.card.ivl,
      rev: first.result.card.rev,
    });
    expect(replay.revlogs).toHaveLength(1);
    expect(replay.schedVersionBlocked).toBe(true);
    expect(replay.blockedEventIds).toEqual(['event-future']);
    expect(replay.eventIds).toEqual(['event-1', 'event-future']);
  });

  it('still applies manual events past a blocked review event', () => {
    const base = card();
    const future = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-future', 1);
    const futureEvent: ReviewEvent = { ...future, sched: { ...future.sched!, schedVersion: 'fsrs-9/candidate-1' } };
    const manual: ReviewEvent = {
      v: 3,
      eventId: 'event-forget',
      kind: 'manual',
      cardUid: base.uid,
      deckUid: 'home-deck-uid',
      deviceId: 'device-b',
      deviceSequence: 1,
      lamport: 2,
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
    const replay = replayReviewEvents(base, [manual, futureEvent], 20);
    expect(replay.card.state).toBe(CardState.New);
    expect(replay.card.due).toBe(88);
    expect(replay.schedVersionBlocked).toBe(true);
    expect(replay.blockedEventIds).toEqual(['event-future']);
    expect(replay.revlogs).toHaveLength(1);
    expect(replay.revlogs[0].eventId).toBe('event-forget');
  });

  it('replays past a blocked event once the scheduler version is supported', () => {
    const base = card();
    const first = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-1', 1);
    const future = reviewEvent(first.result.card, 3, 'device-b', 1, NOW + 2_000, 'event-future', 2);
    const futureEvent: ReviewEvent = { ...future, sched: { ...future.sched!, schedVersion: 'fsrs-9/candidate-1' } };
    const replay = replayReviewEvents(base, [futureEvent, first], 20, {
      supportedSchedVersions: new Set([SCHED_VERSIONS.fsrs, 'fsrs-9/candidate-1']),
    });
    expect(replay.schedVersionBlocked).toBe(false);
    expect(replay.blockedEventIds).toEqual([]);
    expect(replay.revlogs).toHaveLength(2);
    expect(replay.card.rev).toBe(3);
  });
});

describe('delete events (SYNC_TEST_PLAN §6.6)', () => {
  function deleteEvent(
    base: Card,
    deviceId: string,
    deviceSequence: number,
    occurredAt: number,
    eventId: string,
    lamport: number,
  ): ReviewEvent {
    return {
      v: 3,
      eventId,
      kind: 'manual',
      cardUid: base.uid,
      deckUid: 'deck-uid',
      deviceId,
      deviceSequence,
      lamport,
      occurredAt,
      baseRev: base.rev,
      baseState: { ...base },
      rating: 0,
      timeMs: 0,
      sched: null,
      manual: { action: 'delete' },
      result: {
        card: { ...base },
        revlog: {
          id: occurredAt,
          occurredAt,
          eventId,
          deviceId,
          deviceSequence,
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
  }

  it('marks the card deleted and keeps every event in history', () => {
    const base = card();
    const review = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-review', 1);
    const del = deleteEvent(review.result.card, 'device-a', 2, NOW + 2_000, 'event-delete', 2);
    const replay = replayReviewEvents(base, [review, del], 20);
    expect(replay.deleted).toBe(true);
    expect(replay.revlogs).toHaveLength(2);
    expect(replay.eventIds).toEqual(['event-review', 'event-delete']);
  });

  it('a review after the delete still lands in history but does not resurrect the card', () => {
    const base = card();
    const review = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-review', 1);
    const del = deleteEvent(review.result.card, 'device-a', 2, NOW + 2_000, 'event-delete', 2);
    const late = reviewEvent(del.result.card, 1, 'device-b', 1, NOW + 3_000, 'event-late', 3);
    const replay = replayReviewEvents(base, [review, del, late], 20);
    expect(replay.deleted).toBe(true);
    expect(replay.revlogs).toHaveLength(3);
  });

  it('a log without a delete event is not deleted', () => {
    const base = card();
    const review = reviewEvent(base, 3, 'device-a', 1, NOW + 1_000, 'event-review', 1);
    expect(replayReviewEvents(base, [review], 20).deleted).toBe(false);
  });
});

describe('leech tag after undo (SYNC_TEST_PLAN §6)', () => {
  function undoPatch(
    reviewed: Card,
    reverted: Card,
    eventId: string,
    lamport: number,
    undoOfEventId?: string,
  ): ReviewEvent {
    return {
      v: 3,
      eventId,
      kind: 'manual',
      cardUid: reviewed.uid,
      deckUid: 'home-deck-uid',
      deviceId: 'device-a',
      deviceSequence: 2,
      lamport,
      occurredAt: NOW + 2_000,
      baseRev: reviewed.rev,
      baseState: { ...reviewed },
      rating: 0,
      timeMs: 0,
      sched: null,
      manual: { action: 'patch', patch: { lapses: reverted.lapses, suspended: false }, undoOfEventId },
      result: {
        card: { ...reverted, rev: reviewed.rev + 1, mod: NOW + 2_000 },
      },
      delivery: 'pending',
    };
  }

  it('a compensated leech review leaves leechEventIds and lands in compensatedLeechEventIds', () => {
    const base = card();
    const review = reviewEvent(base, 1, 'device-a', 1, NOW + 1_000, 'event-leech', 1);
    const leechReview: ReviewEvent = { ...review, result: { ...review.result, leech: true } };
    const patch = undoPatch(leechReview.result.card, base, 'event-undo', 2, 'event-leech');
    const replay = replayReviewEvents(base, [leechReview, patch], 20);
    expect(replay.leechEventIds).toEqual([]);
    expect(replay.compensatedLeechEventIds).toEqual(['event-leech']);
    expect(replay.revlogs).toHaveLength(1);
  });

  it('an uncompensated leech review still marks the note', () => {
    const base = card();
    const review = reviewEvent(base, 1, 'device-a', 1, NOW + 1_000, 'event-leech', 1);
    const leechReview: ReviewEvent = { ...review, result: { ...review.result, leech: true } };
    const replay = replayReviewEvents(base, [leechReview], 20);
    expect(replay.leechEventIds).toEqual(['event-leech']);
    expect(replay.compensatedLeechEventIds).toEqual([]);
  });

  it('a patch without undoOfEventId does not compensate the leech', () => {
    const base = card();
    const review = reviewEvent(base, 1, 'device-a', 1, NOW + 1_000, 'event-leech', 1);
    const leechReview: ReviewEvent = { ...review, result: { ...review.result, leech: true } };
    const patch = undoPatch(leechReview.result.card, base, 'event-patch', 2);
    const replay = replayReviewEvents(base, [leechReview, patch], 20);
    expect(replay.leechEventIds).toEqual(['event-leech']);
    expect(replay.compensatedLeechEventIds).toEqual([]);
  });
});
