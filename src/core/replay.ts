import { difficultyShifted } from './fsrs';
import { orderByLamport } from './event-order';
import { nextStates, SUPPORTED_SCHED_VERSIONS } from './scheduler';
import { CardState, RevlogType, type Card, type Rating, type ReviewEvent, type Revlog } from './types';

const SCHEDULING_FIELDS = [
  'state',
  'due',
  'ivl',
  'ease',
  'reps',
  'lapses',
  'step',
  'stability',
  'difficulty',
  'lastReview',
  'suspended',
  'buried',
  'buriedDay',
  'flag',
] as const;

export interface ReplayResult {
  card: Card;
  /** One row per unique event, in deterministic replay order. */
  revlogs: Revlog[];
  eventIds: string[];
  leechEventIds: string[];
  /** Leech reviews that were later compensated by an undo patch. */
  compensatedLeechEventIds: string[];
  /** True when a review event was skipped for an unsupported scheduler version. */
  schedVersionBlocked: boolean;
  /** Review events skipped by the scheduler-version gate, in replay order. */
  blockedEventIds: string[];
  /**
   * True when the log holds a delete event for the card. The card is gone
   * from the live set and no later event resurrects it; its events and
   * revlog rows stay in history.
   */
  deleted: boolean;
}

export class ReplayBaseConflictError extends Error {
  constructor(cardUid: string, baseRev: number) {
    super(`Review events for card ${cardUid} disagree about their base state at revision ${baseRev}.`);
    this.name = 'ReplayBaseConflictError';
  }
}

function sameSchedulingState(a: Card, b: Card): boolean {
  return SCHEDULING_FIELDS.every((field) => a[field] === b[field]);
}

function applySnapshot(local: Card, snapshot: Card, homeDeckId: number): Card {
  const next = { ...local, deckId: homeDeckId, mod: snapshot.mod };
  for (const field of SCHEDULING_FIELDS) {
    (next as unknown as Record<string, unknown>)[field] = snapshot[field];
  }
  delete next.odid;
  delete next.odue;
  return next;
}

function sameEventPayload(a: ReviewEvent, b: ReviewEvent): boolean {
  const stripDelivery = (event: ReviewEvent) => {
    const { delivery: _delivery, ...payload } = event;
    return payload;
  };
  return JSON.stringify(stripDelivery(a)) === JSON.stringify(stripDelivery(b));
}

function manualResult(card: Card, event: ReviewEvent): Card {
  const manual = event.manual;
  if (!manual) throw new Error(`Manual event ${event.eventId} has no operation.`);
  switch (manual.action) {
    case 'forget':
      return {
        ...card,
        state: CardState.New,
        due: manual.newPosition,
        ivl: 0,
        ease: 0,
        step: 0,
        stability: undefined,
        difficulty: undefined,
        lastReview: undefined,
        reps: manual.resetCounts ? 0 : card.reps,
        lapses: manual.resetCounts ? 0 : card.lapses,
        mod: event.occurredAt,
      };
    case 'setDueDate':
      return {
        ...card,
        state: CardState.Review,
        due: manual.dueDay,
        ivl: manual.interval,
        ease: manual.ease,
        step: 0,
        mod: event.occurredAt,
      };
    case 'delete':
      // The card leaves the live set; the caller removes the row (see
      // ReplayResult.deleted). Its events and revlog rows stay in history.
      return card;
    case 'patch': {
      const next = { ...card } as Card & Record<string, unknown>;
      for (const [field, value] of Object.entries(manual.patch)) {
        if (value === null) delete next[field];
        else next[field] = value;
      }
      return { ...next, mod: event.occurredAt };
    }
  }
}

function recomputeReview(card: Card, event: ReviewEvent): { card: Card; revlog: Revlog; leech: boolean } {
  const sched = event.sched;
  if (!sched || event.rating < 1 || event.rating > 4) {
    throw new Error(`Review event ${event.eventId} has invalid scheduler inputs.`);
  }
  const rating = event.rating as Rating;
  const schedulerCard =
    sched.baseMemoryState && (!card.stability || !card.difficulty)
      ? { ...card, stability: sched.baseMemoryState.stability, difficulty: sched.baseMemoryState.difficulty }
      : card;
  const outcome = nextStates(
    schedulerCard,
    {
      now: sched.now,
      today: sched.today,
      rolloverHour: sched.rolloverHour,
      conf: sched.conf,
      scheduler: sched.scheduler,
      fuzz: sched.fuzz,
      fuzzSeed: sched.fuzzSeed,
      // Pinned inputs (§6.4): replay uses the originating device's elapsed
      // days and reps, never values recomputed from the replayed card.
      elapsedDays: sched.elapsedDays,
      seedReps: sched.seedReps,
    },
    [],
  )[rating];
  const next = { ...outcome.card };
  if (outcome.leech && sched.conf.leechAction === 'suspend') next.suspended = true;

  const template = event.result.revlog;
  if (!template) throw new Error(`Review event ${event.eventId} has no revlog result.`);
  const factor =
    sched.scheduler === 'fsrs' && next.difficulty !== undefined
      ? Math.round(difficultyShifted(next.difficulty) * 1000)
      : Math.round((next.ease || 0) * 1000);
  const revlog: Revlog = {
    ...template,
    occurredAt: event.occurredAt,
    eventId: event.eventId,
    deviceId: event.deviceId,
    deviceSequence: event.deviceSequence,
    ease: event.rating,
    ivl: outcome.revlogIvl,
    lastIvl: outcome.lastIvl,
    factor,
    time: event.timeMs,
    type: template.type === RevlogType.Filtered ? RevlogType.Filtered : outcome.revlogType,
    stability: next.stability,
    difficulty: next.difficulty,
  };
  return { card: next, revlog, leech: outcome.leech };
}

/** Event IDs undone by a manual patch compensation in the log. */
export function compensatedEventIds(events: ReviewEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.manual?.action === 'patch' && event.manual.undoOfEventId) ids.add(event.manual.undoOfEventId);
  }
  return ids;
}

/**
 * Rebuilds one card's scheduling state from its event history.
 *
 * Events replay in canonical Lamport order (lamport, deviceId, eventId):
 * causal across devices even when wall clocks skew, total and deterministic
 * offline. A cached result is accepted only when both its base revision and
 * scheduling state match the replay head; stale results are recomputed from
 * the stored rating and scheduler inputs.
 *
 * A review event carrying a scheduler version outside the supported set
 * stops review replay for this card: the event stays in the log, the
 * derived state freezes at the last replayable review, and the card is
 * flagged via `schedVersionBlocked` until the app is updated. Manual events
 * carry no scheduler version and keep applying past a blocked review.
 */
export function replayReviewEvents(
  localCard: Card,
  input: readonly ReviewEvent[],
  homeDeckId: number | ((event: ReviewEvent) => number),
  opts: { supportedSchedVersions?: ReadonlySet<string> } = {},
): ReplayResult {
  const supportedVersions = opts.supportedSchedVersions ?? SUPPORTED_SCHED_VERSIONS;
  const deckIdFor = (event: ReviewEvent) => typeof homeDeckId === 'number' ? homeDeckId : homeDeckId(event);
  const unique = new Map<string, ReviewEvent>();
  for (const event of input) {
    if (event.cardUid !== localCard.uid) continue;
    const prior = unique.get(event.eventId);
    if (prior && !sameEventPayload(prior, event)) {
      throw new Error(`Conflicting payloads share review event ID ${event.eventId}.`);
    }
    if (!prior) unique.set(event.eventId, event);
  }
  const events = orderByLamport([...unique.values()]);
  if (!events.length) {
    return { card: localCard, revlogs: [], eventIds: [], leechEventIds: [], compensatedLeechEventIds: [], schedVersionBlocked: false, blockedEventIds: [], deleted: false };
  }
  // A delete event is terminal: the card leaves the live set and no later
  // event resurrects it. The loop still runs so every event keeps its
  // revlog row in history.
  const deleted = events.some((event) => event.manual?.action === 'delete');

  const minBaseRev = Math.min(...events.map((event) => event.baseRev));
  const baseCandidates = events
    .filter((event) => event.baseRev === minBaseRev)
    .sort((a, b) => a.lamport - b.lamport || a.deviceId.localeCompare(b.deviceId) || a.deviceSequence - b.deviceSequence || a.eventId.localeCompare(b.eventId));
  const baseline = baseCandidates[0].baseState;
  if (baseCandidates.some((event) => !sameSchedulingState(event.baseState, baseline))) {
    throw new ReplayBaseConflictError(localCard.uid, minBaseRev);
  }
  let card = applySnapshot(localCard, baseline, deckIdFor(baseCandidates[0]));
  card.rev = minBaseRev;
  const revlogs: Revlog[] = [];
  const leechEventIds: string[] = [];
  const compensatedLeechEventIds: string[] = [];
  // A leech review undone by a patch compensation no longer marks the note.
  const compensated = compensatedEventIds(events);
  const blockedEventIds: string[] = [];
  // Once a review is blocked by its scheduler version, every later review
  // is unreplayable too: its recompute would run from the frozen state
  // with inputs computed against the blocked review's result. Manual
  // events are absolute assignments and keep applying.
  let reviewBlocked = false;

  for (const event of events) {
    if (event.kind === 'review') {
      const version = event.sched?.schedVersion;
      if (version && !supportedVersions.has(version)) reviewBlocked = true;
      if (reviewBlocked) {
        blockedEventIds.push(event.eventId);
        continue;
      }
    }

    const previous = card;
    const baseMatches = event.baseRev === previous.rev && sameSchedulingState(previous, event.baseState);
    let next: Card;
    let revlog: Revlog | undefined;
    let leech = false;

    if (baseMatches) {
      next = applySnapshot(previous, event.result.card, deckIdFor(event));
      revlog = event.result.revlog ? { ...event.result.revlog } : undefined;
      leech = event.result.leech ?? false;
    } else if (event.kind === 'review') {
      const recomputed = recomputeReview(previous, event);
      next = recomputed.card;
      next.deckId = deckIdFor(event);
      delete next.odid;
      delete next.odue;
      revlog = recomputed.revlog;
      leech = recomputed.leech;
    } else {
      next = manualResult(previous, event);
      next.deckId = deckIdFor(event);
      delete next.odid;
      delete next.odue;
      revlog = event.result.revlog ? { ...event.result.revlog } : undefined;
    }

    // Card revisions can also advance for local-only deck placement changes.
    // Preserve those gaps while ensuring concurrent events still advance once.
    next.rev = Math.max(previous.rev + 1, event.baseRev + 1);
    next.mod = event.occurredAt;
    if (leech) {
      if (compensated.has(event.eventId)) compensatedLeechEventIds.push(event.eventId);
      else leechEventIds.push(event.eventId);
    }
    if (revlog) {
      revlog.id = event.result.revlog!.id;
      revlog.cardId = localCard.id;
      revlog.occurredAt = event.occurredAt;
      revlog.eventId = event.eventId;
      revlog.deviceId = event.deviceId;
      revlog.deviceSequence = event.deviceSequence;
      revlog.v = event.result.revlog!.v;
      revlogs.push(revlog);
    }
    card = next;
  }

  return {
    card,
    revlogs,
    eventIds: events.map((event) => event.eventId),
    leechEventIds,
    compensatedLeechEventIds,
    schedVersionBlocked: blockedEventIds.length > 0,
    blockedEventIds,
    deleted,
  };
}
