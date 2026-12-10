/**
 * FSRS-6 TypeScript port retained from the original MIT-licensed upstream.
 * The model adapts FSRS implementation code from ts-fsrs v5.4.2 (MIT) and
 * fsrs-rs v6.6.2 (BSD-3-Clause). memoryFromSm2 follows fsrs-rs v6.6.2's
 * memory_state_from_sm2 implementation. See THIRD_PARTY_NOTICES.md.
 *
 * Pure functions of the weight vector allow the optimizer to evaluate arbitrary parameters.
 */

export const DEFAULT_W: readonly number[] = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835,
  0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

export const S_MIN = 0.001;
export const S_MAX = 36500;

/** Parameter bounds, as used by the FSRS optimizer. */
export const W_BOUNDS: readonly [number, number][] = [
  [S_MIN, 100],
  [S_MIN, 100],
  [S_MIN, 100],
  [S_MIN, 100],
  [1, 10],
  [0.001, 4],
  [0.001, 4],
  [0.001, 0.75],
  [0, 4.5],
  [0, 0.8],
  [0.001, 3.5],
  [0.001, 5],
  [0.001, 0.25],
  [0.001, 0.9],
  [0, 4],
  [0, 1],
  [1, 6],
  [0, 2],
  [0, 2],
  [0.01, 0.8],
  [0.1, 0.8],
];

export interface MemoryState {
  stability: number;
  difficulty: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/**
 * Upgrades FSRS-4.5/5 parameter vectors (17/19 weights) to FSRS-6 (21).
 *
 * FSRS-4.5 initial difficulty is linear, D(g) = w[4] - (g-3)*w[5]; FSRS-5/6 is
 * exponential, D(g) = w[4] - exp((g-1)*w[5]) + 1. The 17-weight migration transforms
 * w[4..6] (using the OLD w[5] for both terms) so the exponential curve passes exactly
 * through the linear function's endpoints (g=1 and g=4):
 *   w[4]' = 2*w[5] + w[4]
 *   w[5]' = ln(3*w[5] + 1) / 3
 *   w[6]' = w[6] + 0.5
 * then appends w[17..20] = [0, 0, 0, 0.5]. This is the transform agreed by ts-fsrs,
 * go-fsrs, and fsrs-rs.
 *
 * The migrated w[19] is 0 by construction. The W_BOUNDS[19] floor of 0.01 applies only
 * when short-term scheduling is enabled, so migrated vectors keep w[19] = 0 exactly
 * instead of being clamped up to 0.01.
 */
export function normalizeWeights(w: readonly number[] | undefined): number[] {
  if (!w || w.length === 0) return [...DEFAULT_W];
  let out = [...w];
  let migrated = false;
  if (out.length === 17) {
    const oldW5 = out[5];
    out = [
      ...out.slice(0, 4),
      2 * oldW5 + out[4],
      Math.log(3 * oldW5 + 1) / 3,
      out[6] + 0.5,
      ...out.slice(7),
      0,
      0,
      0,
      0.5,
    ];
    migrated = true;
  }
  if (out.length === 19) {
    out = [...out, 0, 0.5];
    migrated = true;
  }
  if (out.length !== 21 || out.some((x) => !Number.isFinite(x))) return [...DEFAULT_W];
  return out.map((x, i) => clamp(x, migrated && i === 19 ? 0 : W_BOUNDS[i][0], W_BOUNDS[i][1]));
}

export function decayFactor(w: readonly number[]) {
  const decay = -w[20];
  const factor = Math.exp(Math.log(0.9) / decay) - 1;
  return { decay, factor };
}

export function retrievability(w: readonly number[], elapsedDays: number, stability: number): number {
  const { decay, factor } = decayFactor(w);
  return Math.pow(1 + (factor * Math.max(0, elapsedDays)) / stability, decay);
}

/** Interval (days, unrounded) at which retrievability falls to `retention`. */
export function intervalFor(w: readonly number[], stability: number, retention: number): number {
  const { decay, factor } = decayFactor(w);
  return (stability / factor) * (Math.pow(retention, 1 / decay) - 1);
}

export function initStability(w: readonly number[], g: number): number {
  return Math.max(w[g - 1], 0.1);
}

export function initDifficulty(w: readonly number[], g: number): number {
  return w[4] - Math.exp((g - 1) * w[5]) + 1;
}

export function nextDifficulty(w: readonly number[], d: number, g: number): number {
  const delta = -w[6] * (g - 3);
  const next = d + (delta * (10 - d)) / 9;
  const reverted = w[7] * initDifficulty(w, 4) + (1 - w[7]) * next;
  return clamp(reverted, 1, 10);
}

export function nextRecallStability(w: readonly number[], d: number, s: number, r: number, g: number): number {
  const hardPenalty = g === 2 ? w[15] : 1;
  const easyBonus = g === 4 ? w[16] : 1;
  return clamp(
    s *
      (1 +
        Math.exp(w[8]) *
          (11 - d) *
          Math.pow(s, -w[9]) *
          (Math.exp((1 - r) * w[10]) - 1) *
          hardPenalty *
          easyBonus),
    S_MIN,
    S_MAX,
  );
}

export function nextForgetStability(w: readonly number[], d: number, s: number, r: number): number {
  const forget = w[11] * Math.pow(d, -w[12]) * (Math.pow(s + 1, w[13]) - 1) * Math.exp((1 - r) * w[14]);
  const floor = s / Math.exp(w[17] * w[18]);
  return clamp(Math.min(forget, floor), S_MIN, S_MAX);
}

export function nextShortTermStability(w: readonly number[], s: number, g: number): number {
  let sinc = Math.pow(s, -w[19]) * Math.exp(w[17] * (g - 3 + w[18]));
  if (g >= 2) sinc = Math.max(sinc, 1);
  return clamp(s * sinc, S_MIN, S_MAX);
}

/**
 * Memory state after rating `g` given the previous state (null for a first review) and the
 * whole days elapsed since the previous review.
 */
export function nextMemoryState(
  w: readonly number[],
  prev: MemoryState | null,
  elapsedDays: number,
  g: number,
): MemoryState {
  if (!prev) {
    return { stability: initStability(w, g), difficulty: clamp(initDifficulty(w, g), 1, 10) };
  }
  const { stability: s, difficulty: d } = prev;
  let ns: number;
  if (elapsedDays === 0) {
    ns = nextShortTermStability(w, s, g);
  } else {
    const r = retrievability(w, elapsedDays, s);
    ns = g === 1 ? nextForgetStability(w, d, s, r) : nextRecallStability(w, d, s, r, g);
  }
  return { stability: ns, difficulty: nextDifficulty(w, d, g) };
}

/**
 * Anki's shifted normalized difficulty, the value stored (x1000) in a revlog
 * `factor` when an FSRS memory state exists: (D-1)/9 + 0.1, range 0.1-1.1,
 * so the stored factor is 100-1100. See Anki rslib
 * `FsrsMemoryState::difficulty_shifted`. Anki recovers D from an exported
 * factor as D = (factor/1000 - 0.1) * 9 + 1, so writing ease x 1000 here
 * (1300-2500) would be read back as SM-2 ease instead of difficulty.
 */
export function difficultyShifted(difficulty: number): number {
  return (difficulty - 1) / 9 + 0.1;
}

/**
 * Approximate memory state for a card scheduled by SM-2 (no FSRS history), as Anki does when
 * FSRS is first enabled: stability from the interval, difficulty from the ease factor.
 *
 * This is fsrs-rs `memory_state_from_sm2` (inference.rs, v6.6.2): the difficulty depends
 * on stability, the weights, and retention, not just ease:
 *   D = 11 - (ease - 1) / (exp(w8) * S^(-w9) * expm1((1 - r) * w10)), clamped to [1, 10].
 * Verified against fsrs-rs's own `test_memory_from_sm2` fixtures: (ease 2.5, ivl 10)
 * gives D = 6.9140563 at r = 0.9, 9.393428 at r = 0.8, 1.2974405 at r = 0.95.
 */
export function memoryFromSm2(w: readonly number[], ivl: number, ease: number, retention: number): MemoryState {
  // Solve intervalFor(S) = ivl  ->  S = ivl * factor / (r^(1/decay) - 1)
  const { decay, factor } = decayFactor(w);
  const s = clamp((Math.max(ivl, 1) * factor) / (Math.pow(retention, 1 / decay) - 1), S_MIN, S_MAX);
  const d = clamp(
    11 - ((ease || 2.5) - 1) / (Math.exp(w[8]) * Math.pow(s, -w[9]) * Math.expm1((1 - retention) * w[10])),
    1,
    10,
  );
  return { stability: s, difficulty: d };
}
