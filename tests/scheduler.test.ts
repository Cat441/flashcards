import { describe, expect, it } from 'vitest';
import { type Card, CardState, type DeckConfig, type Revlog, RevlogType } from '../src/core/types';
import { DEFAULT_W, intervalFor, memoryFromSm2, nextMemoryState, normalizeWeights } from '../src/core/fsrs';
import {
  DEFAULT_CONFIG,
  constrainedIvl,
  constrainedFuzzBounds,
  minimumReviewFuzzInterval,
  fsrsAllowShortTerm,
  fuzzRange,
  isLeech,
  memoryFromRevlog,
  nextStates,
  type SchedContext,
  stepOutcome,
  seededRandom,
} from '../src/core/scheduler';
import { dayOf, dayStart } from '../src/core/time';

const NOW = new Date(2026, 9, 29, 12, 0, 0).getTime();
const ROLL = 4;
const TODAY = dayOf(NOW, ROLL);

function conf(patch: Partial<DeckConfig> = {}): DeckConfig {
  return { ...DEFAULT_CONFIG, id: 1, uid: 'test-config', rev: 1, v: 1, name: 'Default', mod: 0, ...patch };
}

function ctx(patch: Partial<SchedContext> = {}): SchedContext {
  return { now: NOW, today: TODAY, rolloverHour: ROLL, conf: conf(), scheduler: 'sm2', fuzz: false, ...patch };
}

function newCard(patch: Partial<Card> = {}): Card {
  return {
    id: 1_700_000_000_000,
    uid: 'test-card',
    rev: 1,
    v: 1,
    noteId: 1,
    deckId: 1,
    ord: 0,
    state: CardState.New,
    due: 1,
    ivl: 0,
    ease: 0,
    reps: 0,
    lapses: 0,
    step: 0,
    suspended: false,
    buried: 0,
    flag: 0,
    mod: 0,
    ...patch,
  };
}

function reviewCard(ivl: number, ease = 2.5, daysSinceReview = ivl, patch: Partial<Card> = {}): Card {
  return newCard({
    state: CardState.Review,
    ivl,
    ease,
    reps: 5,
    due: TODAY - daysSinceReview + ivl,
    lastReview: dayStart(TODAY - daysSinceReview, ROLL) + 3_600_000,
    ...patch,
  });
}

function reviewLog(id: number, patch: Partial<Revlog> = {}): Revlog {
  return {
    id,
    eventId: `legacy-${id}`,
    v: 1,
    cardId: 1,
    ease: 3,
    ivl: 1,
    lastIvl: 1,
    factor: 2500,
    time: 0,
    type: RevlogType.Review,
    ...patch,
  };
}

describe('cross-device deterministic inputs', () => {
  it('produces identical fuzz for the same stable card UID despite different local numeric IDs', () => {
    const uid = 'b7a0a2d4-3c89-4f56-9b2d-3f8b4a6d7e10';
    const a = reviewCard(30, 2.5, 30, { id: 100, uid, reps: 12 });
    const b = reviewCard(30, 2.5, 30, { id: 9_999_999, uid, reps: 12 });
    const context = ctx({ scheduler: 'fsrs', fuzz: true, fuzzSeed: uid });
    expect(nextStates(a, context)[3].card.due).toBe(nextStates(b, context)[3].card.due);
    expect(seededRandom(uid, 12)).toBe(seededRandom(uid, 12));
  });

  it('orders same-time revlog rows by device and event identity, not local numeric IDs', () => {
    const first = reviewLog(900, { occurredAt: NOW, deviceId: 'device-a', eventId: 'event-a' });
    const second = reviewLog(2, { occurredAt: NOW, deviceId: 'device-b', eventId: 'event-b' });
    const a = memoryFromRevlog([first, second], DEFAULT_W, 0.9, TODAY, ROLL);
    const b = memoryFromRevlog([second, first], DEFAULT_W, 0.9, TODAY, ROLL);
    expect(a).toEqual(b);
  });
});

describe('day numbers', () => {
  it('respects the rollover hour', () => {
    const before = new Date(2026, 9, 29, 3, 59).getTime();
    const after = new Date(2026, 9, 29, 4, 0).getTime();
    expect(dayOf(after, 4) - dayOf(before, 4)).toBe(1);
    expect(dayStart(dayOf(after, 4), 4)).toBe(after);
  });
});

describe('learning steps', () => {
  const steps = [1, 10];
  it('again goes back to the first step', () => {
    expect(stepOutcome(steps, 1, 1)).toEqual({ kind: 'step', step: 0, mins: 1 });
  });
  it('hard on the first step averages the first two steps', () => {
    expect(stepOutcome(steps, 0, 2)).toEqual({ kind: 'step', step: 0, mins: 5.5 });
  });
  it('hard with a single step is 1.5x, capped at one day more', () => {
    expect(stepOutcome([10], 0, 2)).toEqual({ kind: 'step', step: 0, mins: 15 });
    expect(stepOutcome([2880], 0, 2)).toEqual({ kind: 'step', step: 0, mins: 4320 });
  });
  it('hard on a later step repeats it', () => {
    expect(stepOutcome([1, 10, 60], 2, 2)).toEqual({ kind: 'step', step: 2, mins: 60 });
  });
  it('good advances, then graduates', () => {
    expect(stepOutcome(steps, 0, 3)).toEqual({ kind: 'step', step: 1, mins: 10 });
    expect(stepOutcome(steps, 1, 3)).toEqual({ kind: 'graduate', easy: false });
  });
  it('easy graduates immediately', () => {
    expect(stepOutcome(steps, 0, 4)).toEqual({ kind: 'graduate', easy: true });
  });
});

describe('SM-2', () => {
  it('new card: steps then graduating/easy intervals', () => {
    const s = nextStates(newCard(), ctx());
    expect(s[1].card.state).toBe(CardState.Learning);
    expect(s[1].secs).toBe(60);
    expect(s[1].card.due).toBe(NOW + 60_000);
    expect(s[2].secs).toBe(330);
    expect(s[3].secs).toBe(600);
    expect(s[3].card.step).toBe(1);
    expect(s[4].card.state).toBe(CardState.Review);
    expect(s[4].card.ivl).toBe(4);
    expect(s[4].card.due).toBe(TODAY + 4);
    expect(s[4].card.ease).toBe(2.5);
  });

  it('graduating from the last learning step', () => {
    const card = newCard({ state: CardState.Learning, step: 1, reps: 1, due: NOW, lastReview: NOW - 600_000 });
    const s = nextStates(card, ctx());
    expect(s[3].card.state).toBe(CardState.Review);
    expect(s[3].card.ivl).toBe(1);
    expect(s[3].card.due).toBe(TODAY + 1);
  });

  it('truncates fractional learning minutes to whole seconds', () => {
    const s = nextStates(newCard(), ctx({ conf: conf({ learnSteps: [1.001] }) }));
    expect(s[1].secs).toBe(60);
    expect(s[1].card.due).toBe(NOW + 60_000);
  });

  it('adds deterministic learning fuzz up to 25 percent and caps it at five minutes', () => {
    const short = nextStates(newCard(), ctx({ fuzz: true, fuzzSeed: 'learning-seed' }))[1];
    const repeated = nextStates(newCard(), ctx({ fuzz: true, fuzzSeed: 'learning-seed' }))[1];
    expect(short.secs).toBeGreaterThanOrEqual(60);
    expect(short.secs).toBeLessThan(75);
    expect(short.secs).toBe(repeated.secs);

    const capped = nextStates(
      newCard(),
      ctx({ fuzz: true, fuzzSeed: 'learning-cap', conf: conf({ learnSteps: [40] }) }),
    )[1];
    expect(capped.secs).toBeGreaterThanOrEqual(2400);
    expect(capped.secs).toBeLessThan(2700);
  });

  it('converts learning intervals that cross the next rollover into day-based intervals', () => {
    const s = nextStates(newCard(), ctx({ conf: conf({ learnSteps: [1000] }) }));
    expect(s[1].card.due).toBe(dayStart(TODAY + 1, ROLL));
    expect(s[1].revlogIvl).toBe(1);
    expect(s[1].secs).toBe(86_400);
  });

  it('interday learning steps are due at the start of a day', () => {
    const s = nextStates(newCard(), ctx({ conf: conf({ learnSteps: [1440, 4320] }) }));
    expect(s[1].card.due).toBe(dayStart(TODAY + 1, ROLL));
    expect(s[3].card.due).toBe(dayStart(TODAY + 3, ROLL));
  });

  it('review intervals follow Anki v3 formulas', () => {
    const s = nextStates(reviewCard(10, 2.5), ctx());
    expect(s[2].card.ivl).toBe(12); // 10 * 1.2
    expect(s[3].card.ivl).toBe(25); // 10 * 2.5
    expect(s[4].card.ivl).toBe(33); // 10 * 2.5 * 1.3 = 32.5 -> 33
    expect(s[2].card.ease).toBeCloseTo(2.35);
    expect(s[3].card.ease).toBeCloseTo(2.5);
    expect(s[4].card.ease).toBeCloseTo(2.65);
  });

  it('uses separate early-review formulas and records early reviews as filtered', () => {
    const s = nextStates(reviewCard(10, 2.5, 5), ctx());
    expect(s[2].card.ivl).toBe(6);
    expect(s[3].card.ivl).toBe(13);
    expect(s[4].card.ivl).toBe(14);
    expect(s[1].revlogType).toBe(RevlogType.Filtered);
    expect(s[2].revlogType).toBe(RevlogType.Filtered);
    expect(s[3].revlogType).toBe(RevlogType.Filtered);
    expect(s[4].revlogType).toBe(RevlogType.Filtered);
  });

  it('overdue days count half for good and fully for easy', () => {
    const s = nextStates(reviewCard(10, 2.5, 14), ctx());
    expect(s[3].card.ivl).toBe(30); // (10 + 4/2) * 2.5
    expect(s[4].card.ivl).toBe(46); // (10 + 4) * 2.5 * 1.3 = 45.5
  });

  it('hard >= ivl+1, good > hard, easy > good for tiny intervals', () => {
    const s = nextStates(reviewCard(1, 1.3), ctx());
    expect(s[2].card.ivl).toBe(2);
    expect(s[3].card.ivl).toBe(3);
    expect(s[4].card.ivl).toBe(4);
  });

  it('lapse: relearning, ease penalty, new interval', () => {
    const s = nextStates(reviewCard(20, 2.5), ctx({ conf: conf({ lapseMult: 0.5 }) }));
    const again = s[1].card;
    expect(again.state).toBe(CardState.Relearning);
    expect(again.lapses).toBe(1);
    expect(again.ease).toBeCloseTo(2.3);
    expect(again.ivl).toBe(10);
    expect(again.due).toBe(NOW + 10 * 60_000);
    // finishing relearning returns to review with the lapse interval
    const back = nextStates({ ...again }, ctx({ now: NOW + 600_000 }))[3].card;
    expect(back.state).toBe(CardState.Review);
    expect(back.ivl).toBe(10);
    expect(back.lapses).toBe(1);
  });

  it('applies lapse fuzz and maximum interval constraints', () => {
    const s = nextStates(
      reviewCard(20, 2.5, 20),
      ctx({ fuzz: true, fuzzSeed: 'lapse-seed', conf: conf({ lapseMult: 0.5, minIvl: 5, maxIvl: 10 }) }),
    );
    expect(s[1].card.ivl).toBeGreaterThanOrEqual(8);
    expect(s[1].card.ivl).toBeLessThanOrEqual(10);
  });

  it('lapse without relearning steps stays in review', () => {
    const s = nextStates(reviewCard(20), ctx({ conf: conf({ relearnSteps: [] }) }));
    expect(s[1].card.state).toBe(CardState.Review);
    expect(s[1].card.due).toBe(TODAY + 1);
  });

  it('empty learn steps graduate in SM-2, with no short-term learning', () => {
    const s = nextStates(newCard(), ctx({ conf: conf({ learnSteps: [] }) }));
    expect(s[1].card.state).toBe(CardState.Review);
    expect(s[1].card.ivl).toBe(1);
    expect(s[1].card.due).toBe(TODAY + 1);
  });

  it('respects the maximum interval', () => {
    const s = nextStates(reviewCard(300), ctx({ conf: conf({ maxIvl: 365 }) }));
    expect(s[4].card.ivl).toBe(365);
  });
});

describe('FSRS', () => {
  const fctx = (patch: Partial<SchedContext> = {}) => ctx({ scheduler: 'fsrs', ...patch });

  it('first rating sets the initial memory state', () => {
    const s = nextStates(newCard(), fctx());
    expect(s[3].card.stability).toBeCloseTo(2.3065, 4);
    expect(s[4].card.stability).toBeCloseTo(8.2956, 4);
    expect(s[4].card.state).toBe(CardState.Review);
    expect(s[4].card.ivl).toBe(8);
  });

  it('easy graduation is longer than good graduation', () => {
    const learning = newCard({ state: CardState.Learning, step: 1, reps: 1, stability: 2.3, difficulty: 5, lastReview: NOW - 600_000 });
    const s = nextStates(learning, fctx());
    expect(s[3].card.state).toBe(CardState.Review);
    expect(s[4].card.ivl).toBeGreaterThan(s[3].card.ivl);
  });

  it('review intervals grow and keep hard <= good < easy', () => {
    const card = reviewCard(10, 2.5, 10, { stability: 10, difficulty: 5 });
    const s = nextStates(card, fctx());
    expect(s[2].card.ivl).toBeLessThanOrEqual(s[3].card.ivl);
    expect(s[3].card.ivl).toBeGreaterThan(10);
    expect(s[4].card.ivl).toBeGreaterThan(s[3].card.ivl);
    expect(s[1].card.stability!).toBeLessThan(10);
    expect(s[1].card.state).toBe(CardState.Relearning);
  });

  it('lower desired retention gives longer intervals', () => {
    const card = reviewCard(10, 2.5, 10, { stability: 10, difficulty: 5 });
    const hi = nextStates(card, fctx({ conf: conf({ desiredRetention: 0.95 }) }));
    const lo = nextStates(card, fctx({ conf: conf({ desiredRetention: 0.8 }) }));
    expect(lo[3].card.ivl).toBeGreaterThan(hi[3].card.ivl);
  });

  it('uses the raw FSRS Again interval instead of clamping it to the previous interval', () => {
    const card = reviewCard(1, 2.5, 1, { stability: 100, difficulty: 5 });
    const w = normalizeWeights(conf().fsrsParams);
    const memory = nextMemoryState(w, { stability: 100, difficulty: 5 }, 1, 1);
    const expected = Math.max(1, Math.round(intervalFor(w, memory.stability, 0.9)));
    const s = nextStates(card, fctx({ conf: conf({ relearnSteps: [10] }) }));
    expect(expected).toBeGreaterThan(card.ivl);
    expect(s[1].card.ivl).toBe(expected);
  });

  it('converts a short-term FSRS interval to a day-based interval when it crosses rollover', () => {
    const lateNow = new Date(2026, 9, 29, 23, 0, 0).getTime();
    const lateToday = dayOf(lateNow, ROLL);
    const s = nextStates(
      newCard(),
      fctx({ now: lateNow, today: lateToday, conf: conf({ learnSteps: [] }) }),
    );
    expect(s[1].card.state).toBe(CardState.Learning);
    expect(s[1].card.due).toBe(dayStart(lateToday + 1, ROLL));
    expect(s[1].revlogIvl).toBe(1);
  });

  it('derives memory from SM-2 data when switching schedulers', () => {
    const s = nextStates(reviewCard(30, 2.5), fctx());
    expect(s[3].card.stability).toBeGreaterThan(30);
    expect(s[3].card.difficulty).toBeGreaterThan(0);
  });

  it('derives SM-2 memory with historical retention, not desired retention', () => {
    // Review card with no FSRS state, ivl 100, ease 2.5, reviewed on time.
    // Historical retention 0.9 derives S = 100, D = 5.0036; had desired
    // retention 0.8 been used instead, S would be ~30 and D ~8.64. Anki's
    // `set_memory_state` passes the config's historical retention (default
    // 0.9); desired retention only drives the intervals that follow.
    const card = reviewCard(100, 2.5, 100);
    const s = nextStates(card, fctx({ conf: conf({ desiredRetention: 0.8, historicalRetention: 0.9 }) }));
    const expected = nextMemoryState(DEFAULT_W, memoryFromSm2(DEFAULT_W, 100, 2.5, 0.9), 100, 3);
    expect(s[3].card.stability).toBeCloseTo(expected.stability, 4);
    expect(s[3].card.difficulty).toBeCloseTo(expected.difficulty, 4);
    const wrong = nextMemoryState(DEFAULT_W, memoryFromSm2(DEFAULT_W, 100, 2.5, 0.8), 100, 3);
    expect(Math.abs(s[3].card.stability! - wrong.stability)).toBeGreaterThan(100);
    expect(Math.abs(s[3].card.difficulty! - wrong.difficulty)).toBeGreaterThan(1);
  });

  it('falls back to historical retention 0.9 when the config predates the field', () => {
    // Stored configs from before this change have no historicalRetention.
    const card = reviewCard(100, 2.5, 100);
    const s = nextStates(
      card,
      fctx({ conf: conf({ desiredRetention: 0.8, historicalRetention: undefined }) }),
    );
    const expected = nextMemoryState(DEFAULT_W, memoryFromSm2(DEFAULT_W, 100, 2.5, 0.9), 100, 3);
    expect(s[3].card.stability).toBeCloseTo(expected.stability, 4);
    expect(s[3].card.difficulty).toBeCloseTo(expected.difficulty, 4);
  });

  it('replays a truncated review history using Anki memory-state fixtures', () => {
    // fsrs/memory_state.rs: a 100-day SM-2 review seeds the state, then a
    // review 99 days later updates it to these FSRS-6 values.
    const logs = [
      reviewLog(NOW - 99 * 86_400_000, { ivl: 100 }),
      reviewLog(NOW, { ivl: 1 }),
    ];
    const state = memoryFromRevlog(logs, DEFAULT_W, 0.9, TODAY, ROLL);
    expect(state?.stability).toBeCloseTo(248.9251, 3);
    expect(state?.difficulty).toBeCloseTo(4.9938006, 3);
  });

  it('recovers FSRS difficulty from the shifted revlog factor', () => {
    const state = memoryFromRevlog(
      [reviewLog(NOW, { ivl: 100, factor: 600 })],
      DEFAULT_W,
      0.9,
      TODAY,
      ROLL,
    );
    expect(state?.stability).toBeCloseTo(100, 4);
    expect(state?.difficulty).toBeCloseTo(5.5, 4);
  });

  it('uses replayed history when scheduling a migrated review card', () => {
    const logs = [
      reviewLog(NOW - 99 * 86_400_000, { ivl: 100 }),
      reviewLog(NOW, { ivl: 1 }),
    ];
    const previous = memoryFromRevlog(logs, DEFAULT_W, 0.9, TODAY, ROLL)!;
    const expected = nextMemoryState(DEFAULT_W, previous, 0, 3);
    const card = reviewCard(100, 2.5, 0, { lastReview: NOW });
    const actual = nextStates(card, ctx({ scheduler: 'fsrs' }), logs)[3].card;
    expect(actual.stability).toBeCloseTo(expected.stability, 6);
    expect(actual.difficulty).toBeCloseTo(expected.difficulty, 6);
  });

  it('replays from the most recent learning sequence instead of older reviews', () => {
    const logs = [
      reviewLog(NOW - 30 * 86_400_000, { ivl: 30 }),
      reviewLog(NOW - 10 * 86_400_000, { type: RevlogType.Learn, ease: 1, ivl: -60 }),
      reviewLog(NOW, { ivl: 10 }),
    ];
    const initial = nextMemoryState(DEFAULT_W, null, 0, 1);
    const expected = nextMemoryState(DEFAULT_W, initial, 10, 3);
    const actual = memoryFromRevlog(logs, DEFAULT_W, 0.9, TODAY, ROLL);
    expect(actual?.stability).toBeCloseTo(expected.stability, 6);
    expect(actual?.difficulty).toBeCloseTo(expected.difficulty, 6);
  });

  it('treats a reset as a history boundary and skips manual/filtered entries', () => {
    const logs = [
      reviewLog(NOW - 100 * 86_400_000, { ivl: 100 }),
      reviewLog(NOW - 50 * 86_400_000, { ease: 0, ivl: 0, factor: 0, type: RevlogType.Manual }),
      reviewLog(NOW - 20 * 86_400_000, { ease: 3, ivl: 20, factor: 2500, type: RevlogType.Filtered }),
      reviewLog(NOW, { ivl: 30 }),
    ];
    const expected = memoryFromSm2(DEFAULT_W, 30, 2.5, 0.9);
    const actual = memoryFromRevlog(logs, DEFAULT_W, 0.9, TODAY, ROLL);
    expect(actual?.stability).toBeCloseTo(expected.stability, 6);
    expect(actual?.difficulty).toBeCloseTo(expected.difficulty, 6);
    expect(
      memoryFromRevlog(
        [reviewLog(NOW, { ease: 3, type: RevlogType.Filtered })],
        DEFAULT_W,
        0.9,
        TODAY,
        ROLL,
      ),
    ).toBeNull();
  });

  it('does not use history before a reset when no post-reset review exists', () => {
    const logs = [
      reviewLog(NOW - 100 * 86_400_000, { ivl: 100 }),
      reviewLog(NOW, { ease: 0, ivl: 0, factor: 0, type: RevlogType.Manual }),
    ];
    expect(memoryFromRevlog(logs, DEFAULT_W, 0.9, TODAY, ROLL)).toBeNull();
  });

  it('lapse with no relearn steps and a sub-day FSRS interval stays in relearning due in hours', () => {
    // S=1, D=5, elapsed 1d: FSRS Again stability ~0.317, interval ~0.317d.
    const card = reviewCard(1, 2.5, 1, { stability: 1, difficulty: 5 });
    const s = nextStates(card, fctx({ conf: conf({ relearnSteps: [] }) }));
    const again = s[1];
    expect(again.card.state).toBe(CardState.Relearning);
    expect(again.card.step).toBe(0);
    expect(again.card.ivl).toBe(1);
    expect(again.card.lapses).toBe(1);
    expect(again.secs).toBeGreaterThanOrEqual(27000);
    expect(again.secs).toBeLessThan(28000);
    expect(again.card.due).toBe(NOW + again.secs * 1000);
    expect(again.revlogIvl).toBe(-again.secs);
    expect(again.revlogType).toBe(RevlogType.Review);
  });

  it('new card again with empty learn steps stays in learning due in hours', () => {
    // Fresh card: FSRS Again stability w[0]=0.212, interval ~0.212d.
    const s = nextStates(newCard(), fctx({ conf: conf({ learnSteps: [] }) }));
    const again = s[1];
    expect(again.card.state).toBe(CardState.Learning);
    expect(again.card.step).toBe(0);
    expect(again.secs).toBeGreaterThanOrEqual(18000);
    expect(again.secs).toBeLessThan(19000);
    expect(again.card.due).toBe(NOW + again.secs * 1000);
    expect(again.revlogIvl).toBe(-again.secs);
    expect(again.revlogType).toBe(RevlogType.Learn);
    // Hard/Good/Easy intervals are >= 0.5d, so they graduate as before.
    expect(s[2].card.state).toBe(CardState.Review);
    expect(s[3].card.state).toBe(CardState.Review);
    expect(s[4].card.state).toBe(CardState.Review);
  });

  it('hard and good stay in short-term learning when their FSRS interval is under half a day', () => {
    // Learning card just failed (S=0.212), reviewed again the same day:
    // same-day Good stability ~0.247, interval ~0.247d; Hard stays ~0.212d.
    const card = newCard({
      state: CardState.Learning,
      step: 0,
      reps: 1,
      stability: 0.212,
      difficulty: 7.6,
      lastReview: NOW,
    });
    const s = nextStates(card, fctx({ conf: conf({ learnSteps: [] }) }));
    expect(s[2].card.state).toBe(CardState.Learning);
    expect(s[2].secs).toBeGreaterThanOrEqual(18000);
    expect(s[2].secs).toBeLessThan(19000);
    expect(s[3].card.state).toBe(CardState.Learning);
    expect(s[3].secs).toBeGreaterThanOrEqual(21000);
    expect(s[3].secs).toBeLessThan(22000);
    // Easy always graduates; its minimum is the fuzzed good interval + 1.
    expect(s[4].card.state).toBe(CardState.Review);
    expect(s[4].card.ivl).toBe(2);
  });

  it('hard and good stay in short-term relearning when their FSRS interval is under half a day', () => {
    // Relearning card (S=0.3), reviewed again the same day with no steps.
    const card = reviewCard(1, 2.5, 0, {
      state: CardState.Relearning,
      step: 0,
      stability: 0.3,
      difficulty: 5,
      lastReview: NOW,
    });
    const s = nextStates(card, fctx({ conf: conf({ relearnSteps: [] }) }));
    expect(s[1].card.state).toBe(CardState.Relearning);
    expect(s[1].secs).toBeGreaterThanOrEqual(9000);
    expect(s[1].secs).toBeLessThan(11000);
    expect(s[2].card.state).toBe(CardState.Relearning);
    expect(s[2].secs).toBeGreaterThanOrEqual(25000);
    expect(s[2].secs).toBeLessThan(27000);
    expect(s[3].card.state).toBe(CardState.Relearning);
    expect(s[3].secs).toBeGreaterThanOrEqual(29000);
    expect(s[3].secs).toBeLessThan(30000);
    expect(s[3].card.ivl).toBe(1);
    // Easy always graduates; its minimum is the fuzzed good interval + 1.
    expect(s[4].card.state).toBe(CardState.Review);
    expect(s[4].card.ivl).toBe(2);
  });

  it('intervals of half a day or more still graduate', () => {
    // Mature lapse: FSRS Again interval ~1.39d.
    const mature = reviewCard(10, 2.5, 10, { stability: 10, difficulty: 5 });
    const s = nextStates(mature, fctx({ conf: conf({ relearnSteps: [] }) }));
    expect(s[1].card.state).toBe(CardState.Review);
    expect(s[1].card.ivl).toBe(1);
    expect(s[1].card.due).toBe(TODAY + 1);
    // Fresh-card Good interval ~2.31d.
    const fresh = nextStates(newCard(), fctx({ conf: conf({ learnSteps: [] }) }));
    expect(fresh[3].card.state).toBe(CardState.Review);
    expect(fresh[3].card.ivl).toBe(2);
  });

  it('migrated FSRS-4.5 params do not use short-term scheduling', () => {
    // 17-weight FSRS-4.5 defaults migrate to w[17] = w[18] = 0.
    const w45 = [
      0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367,
      1.0461, 2.1072, 0.0793, 0.3246, 1.587, 0.2272, 2.8755,
    ];
    const card = reviewCard(1, 2.5, 1, { stability: 0.5, difficulty: 5 });
    const s = nextStates(card, fctx({ conf: conf({ relearnSteps: [], fsrsParams: w45 }) }));
    // The FSRS Again interval is ~0.34d (< 0.5), but short-term is off, so
    // the lapse graduates to a 1-day review as before.
    expect(s[1].card.state).toBe(CardState.Review);
    expect(s[1].card.ivl).toBe(1);
    expect(s[1].card.due).toBe(TODAY + 1);
    // Same card with default params stays in relearning due in hours.
    const d = nextStates(card, fctx({ conf: conf({ relearnSteps: [] }) }));
    expect(d[1].card.state).toBe(CardState.Relearning);
    expect(d[1].secs).toBeGreaterThanOrEqual(16000);
    expect(d[1].secs).toBeLessThan(17500);
  });
});

describe('fsrs short-term gate', () => {
  it('allows short-term with default params, blocks it for zero short-term weights', () => {
    expect(fsrsAllowShortTerm('fsrs', [])).toBe(true);
    expect(fsrsAllowShortTerm('fsrs', undefined)).toBe(true);
    expect(fsrsAllowShortTerm('sm2', [])).toBe(false);
    expect(fsrsAllowShortTerm('fsrs', [...DEFAULT_W])).toBe(true);
    const noShortTerm = [...DEFAULT_W];
    noShortTerm[17] = 0;
    noShortTerm[18] = 0;
    expect(fsrsAllowShortTerm('fsrs', noShortTerm)).toBe(false);
    const oneZero = [...DEFAULT_W];
    oneZero[18] = 0;
    expect(fsrsAllowShortTerm('fsrs', oneZero)).toBe(false);
    // FSRS-4.5 17-weight vectors have no short-term weights.
    expect(
      fsrsAllowShortTerm('fsrs', [
        0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367,
        1.0461, 2.1072, 0.0793, 0.3246, 1.587, 0.2272, 2.8755,
      ]),
    ).toBe(false);
  });
});

describe('fuzz', () => {
  it('matches Anki fuzz ranges', () => {
    expect(fuzzRange(1)).toEqual([1, 1]);
    expect(fuzzRange(10)).toEqual([8, 12]);
    expect(fuzzRange(100)).toEqual([93, 107]);
  });
  it('stays within the window and bounds', () => {
    for (let r = 0; r < 1; r += 0.05) {
      const v = constrainedIvl(100, 1, 36500, true, r);
      expect(v).toBeGreaterThanOrEqual(93);
      expect(v).toBeLessThanOrEqual(107);
    }
    expect(constrainedIvl(100, 120, 36500, true, 0)).toBe(120);
    expect(constrainedIvl(100, 1, 95, true, 0.99)).toBe(95);
  });
  it('uses Anki constrained bounds and preserves the previous FSRS interval when required', () => {
    expect(constrainedFuzzBounds(100, 1, 95)).toEqual([88, 95]);
    expect(constrainedIvl(1, 2, 100, false, 0.5)).toBe(2);
    expect(minimumReviewFuzzInterval(2.7269483, 4, 36500)).toBe(4);
    expect(minimumReviewFuzzInterval(2.7269483, 5, 36500)).toBe(0);
    expect(minimumReviewFuzzInterval(4.591988, 4, 36500)).toBe(5);
  });
  it('previews equal the actual outcome (deterministic seed)', () => {
    const card = reviewCard(40, 2.5);
    const a = nextStates(card, ctx({ fuzz: true }));
    const b = nextStates(card, ctx({ fuzz: true }));
    expect(a[3].card.ivl).toBe(b[3].card.ivl);
  });
});

describe('leeches', () => {
  it('triggers at the threshold and every half-threshold after', () => {
    expect(isLeech(7, 8)).toBe(false);
    expect(isLeech(8, 8)).toBe(true);
    expect(isLeech(10, 8)).toBe(false);
    expect(isLeech(12, 8)).toBe(true);
  });
});
