import { describe, expect, it } from 'vitest';
import { FSRSAlgorithm, generatorParameters, default_w, forgetting_curve } from 'ts-fsrs';
import {
  DEFAULT_W,
  initDifficulty,
  initStability,
  intervalFor,
  memoryFromSm2,
  nextDifficulty,
  nextForgetStability,
  nextMemoryState,
  nextRecallStability,
  nextShortTermStability,
  normalizeWeights,
  retrievability,
} from '../src/core/fsrs';

const ref = new FSRSAlgorithm(generatorParameters({ enable_fuzz: false, enable_short_term: true }));

describe('FSRS-6 port matches ts-fsrs', () => {
  it('uses the same default weights', () => {
    expect([...DEFAULT_W]).toEqual([...default_w]);
  });

  it('initial stability and difficulty', () => {
    for (const g of [1, 2, 3, 4] as const) {
      expect(initStability(DEFAULT_W, g)).toBeCloseTo(ref.init_stability(g), 6);
      expect(initDifficulty(DEFAULT_W, g)).toBeCloseTo(ref.init_difficulty(g), 6);
    }
  });

  it('forgetting curve and intervals', () => {
    for (const [t, s] of [
      [1, 1],
      [10, 3.2],
      [100, 40],
    ]) {
      expect(retrievability(DEFAULT_W, t, s)).toBeCloseTo(forgetting_curve(default_w, t, s), 6);
    }
    // At desired retention 0.9 the interval equals the stability.
    expect(intervalFor(DEFAULT_W, 12.5, 0.9)).toBeCloseTo(12.5, 6);
    expect(intervalFor(DEFAULT_W, 10, 0.8)).toBeGreaterThan(10);
  });

  it('stability and difficulty updates', () => {
    for (const [d, s, r] of [
      [5, 3, 0.9],
      [2, 20, 0.7],
      [9, 1.2, 0.95],
    ]) {
      for (const g of [2, 3, 4] as const) {
        expect(nextRecallStability(DEFAULT_W, d, s, r, g)).toBeCloseTo(ref.next_recall_stability(d, s, r, g), 5);
        expect(nextDifficulty(DEFAULT_W, d, g)).toBeCloseTo(ref.next_difficulty(d, g), 5);
        expect(nextShortTermStability(DEFAULT_W, s, g)).toBeCloseTo(ref.next_short_term_stability(s, g), 5);
      }
      const floor = s / Math.exp(DEFAULT_W[17] * DEFAULT_W[18]);
      expect(nextForgetStability(DEFAULT_W, d, s, r)).toBeCloseTo(
        Math.min(ref.next_forget_stability(d, s, r), floor),
        5,
      );
    }
  });

  it('next_state agrees for a review sequence', () => {
    const seq: [number, 1 | 2 | 3 | 4][] = [
      [0, 3],
      [0, 3],
      [1, 3],
      [3, 2],
      [8, 1],
      [0, 3],
      [2, 4],
    ];
    let ours = null as ReturnType<typeof nextMemoryState> | null;
    let theirs = null as { stability: number; difficulty: number } | null;
    for (const [t, g] of seq) {
      ours = nextMemoryState(DEFAULT_W, ours, t, g);
      theirs = ref.next_state(theirs, t, g);
      expect(ours.stability).toBeCloseTo(theirs.stability, 4);
      expect(ours.difficulty).toBeCloseTo(theirs.difficulty, 4);
    }
  });
});

describe('memoryFromSm2 matches Anki fsrs-rs', () => {
  it('matches the rslib memory_state.rs fixture (ease 2.5, ivl 100)', () => {
    const m = memoryFromSm2(DEFAULT_W, 100, 2.5, 0.9);
    expect(m.stability).toBeCloseTo(100, 4);
    expect(m.difficulty).toBeCloseTo(5.003576, 4);
  });

  it('matches fsrs-rs 6.6.2 test_memory_from_sm2 fixtures', () => {
    // src/inference.rs, test_memory_from_sm2 (FSRS-6 default weights).
    const at09 = memoryFromSm2(DEFAULT_W, 10, 2.5, 0.9);
    expect(at09.stability).toBeCloseTo(10, 4);
    expect(at09.difficulty).toBeCloseTo(6.9140563, 4);
    const at08 = memoryFromSm2(DEFAULT_W, 10, 2.5, 0.8);
    expect(at08.stability).toBeCloseTo(3.01572, 4);
    expect(at08.difficulty).toBeCloseTo(9.393428, 4);
    const at095 = memoryFromSm2(DEFAULT_W, 10, 2.5, 0.95);
    expect(at095.stability).toBeCloseTo(24.841097, 4);
    expect(at095.difficulty).toBeCloseTo(1.2974405, 4);
    // Ease 1.3 at a short interval clamps to the difficulty ceiling.
    const low = memoryFromSm2(DEFAULT_W, 20, 1.3, 0.9);
    expect(low.stability).toBeCloseTo(20, 4);
    expect(low.difficulty).toBe(10);
  });

  it('ease 1.3, ivl 100: difficulty depends on interval, not just ease', () => {
    // NOTE: Anki's rslib test file carries the stale literal 9.979899 for this
    // case, from an older fsrs version; its assert_int_eq only compares the
    // rounded values (both 9.8007 and 9.979899 round to 10), so the stale
    // literal still passes there. The pinned fsrs-rs 6.6.2 formula gives
    // 9.8007: with the (2.5, 100) fixture above at 5.0036, linearity in
    // (ease - 1) fixes this value — 11 - 0.3 / 0.250149.
    const m = memoryFromSm2(DEFAULT_W, 100, 1.3, 0.9);
    expect(m.stability).toBeCloseTo(100, 4);
    expect(m.difficulty).toBeCloseTo(9.8007, 4);
    // And the old linear formula's answer (10.5, clamped to 10) is wrong:
    // difficulty depends on the interval — ease 2.5 gives 6.91 at 10 days
    // but 5.00 at 100 days, where the old formula gave 4.5 at any interval.
    expect(memoryFromSm2(DEFAULT_W, 10, 2.5, 0.9).difficulty).toBeCloseTo(6.9141, 3);
    expect(memoryFromSm2(DEFAULT_W, 100, 2.5, 0.9).difficulty).toBeCloseTo(5.0036, 3);
  });
});

/** Genuine FSRS-4.5 default weights (17), as published by open-spaced-repetition. */
const FSRS45_DEFAULT_W = [
  0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072,
  0.0793, 0.3246, 1.587, 0.2272, 2.8755,
];

/** FSRS-5 default weights (19), as published by open-spaced-repetition. */
const FSRS5_DEFAULT_W = [
  0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192, 1.01925,
  1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621,
];

function expectWeightsClose(actual: readonly number[], expected: readonly number[]) {
  expect(actual).toHaveLength(expected.length);
  for (const [i, x] of expected.entries()) {
    expect(Math.abs(actual[i] - x)).toBeLessThanOrEqual(1e-6);
  }
}

describe('normalizeWeights FSRS-4.5/5 migration', () => {
  it('migrates the go-fsrs 17-weight fixture', () => {
    const migrated = normalizeWeights([
      0.4, 0.6, 2.4, 5.8, 4.93, 0.94, 0.86, 0.01, 1.49, 0.14, 0.94, 2.18, 0.05, 0.34, 1.26, 0.29,
      2.61,
    ]);
    expectWeightsClose(migrated, [
      0.4, 0.6, 2.4, 5.8, 6.81, 0.44675013, 1.36, 0.01, 1.49, 0.14, 0.94, 2.18, 0.05, 0.34, 1.26,
      0.29, 2.61, 0, 0, 0, 0.5,
    ]);
    // The migrated tail is exact: w[19] stays 0, not the 0.01 W_BOUNDS floor.
    expect(migrated.slice(17)).toEqual([0, 0, 0, 0.5]);
    expect(migrated[19]).toBe(0);
  });

  it('migrates genuine FSRS-4.5 defaults and preserves the difficulty endpoints', () => {
    const migrated = normalizeWeights(FSRS45_DEFAULT_W);
    expect(migrated[4]).toBeCloseTo(7.6214, 6);
    expect(migrated[5]).toBeCloseTo(0.515102, 5);
    expect(migrated[6]).toBeCloseTo(1.3975, 6);
    expect(migrated.slice(17)).toEqual([0, 0, 0, 0.5]);
    // The exponential curve passes through the linear function's endpoints (g=1, g=4).
    expect(initDifficulty(migrated, 1)).toBeCloseTo(7.6214, 4);
    expect(initDifficulty(migrated, 4)).toBeCloseTo(3.932, 4);
  });

  it('appends [0, 0.5] to a 19-weight vector, keeping w[19] = 0', () => {
    expect(normalizeWeights(FSRS5_DEFAULT_W)).toEqual([...FSRS5_DEFAULT_W, 0, 0.5]);
  });

  it('passes a 21-weight vector through unchanged', () => {
    expect(normalizeWeights(DEFAULT_W)).toEqual([...DEFAULT_W]);
  });

  it('falls back to defaults for invalid lengths', () => {
    for (const bad of [[1, 2], new Array(18).fill(1), new Array(20).fill(1)]) {
      expect(normalizeWeights(bad)).toEqual([...DEFAULT_W]);
    }
    expect(normalizeWeights(undefined)).toEqual([...DEFAULT_W]);
    expect(normalizeWeights([])).toEqual([...DEFAULT_W]);
  });

  it('five Good reviews on a migrated FSRS-4.5 card', () => {
    const w = normalizeWeights(FSRS45_DEFAULT_W);
    let state = null as ReturnType<typeof nextMemoryState> | null;
    let elapsed = 0;
    const intervals: number[] = [];
    for (let i = 0; i < 5; i++) {
      state = nextMemoryState(w, state, elapsed, 3);
      const ivl = intervalFor(w, state.stability, 0.9);
      intervals.push(ivl);
      elapsed = Math.round(ivl); // Anki schedules whole days.
    }
    expect(intervals.map((x) => Number(x.toFixed(1)))).toEqual([3.7, 13.6, 42.9, 120.9, 313.4]);
  });
});
