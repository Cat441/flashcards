/**
 * Persisted Firestore sync state (issue #34, FIREBASE_SYNC_DESIGN.md §9).
 *
 * This is the structured sync state that replaces the single Durable Object
 * cursor: one pull cursor per collection, a per-device completeness vector
 * with gap detection, and the bookkeeping for tombstones, counters, note
 * merge bases, and quarantined events. It lives in the account's IndexedDB
 * `meta` store (Collection field `firestoreSyncState`, meta key
 * `firestoreSyncState`) — local-only, never synced; the server never
 * interprets it. The Firestore `meta/sync` doc holds only cross-device
 * visibility data (devices, lastSync); the cursors live here.
 *
 * A pull cursor is (receivedAt, eventId): Firestore has no global sequence,
 * so each collection is ordered by the server timestamp the server assigned
 * on write, with the document id as the tie-break. Every pull overlaps the
 * cursor by PULL_LOOKBACK_MS so a late-arriving document whose receivedAt
 * predates the cursor is still delivered; dedup by eventId / uid absorbs
 * the overlap.
 */
import type { SyncConflict } from '../core/types';

export const PULL_LOOKBACK_MS = 5 * 60_000;
export const PULL_PAGE_SIZE = 500;
export const PUSH_BATCH_SIZE = 100;
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60_000;
export const GAP_LOST_AFTER_MS = 7 * 24 * 60 * 60_000;
export const FULL_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;

export type SyncCollectionName =
  | 'events'
  | 'cards'
  | 'notes'
  | 'decks'
  | 'configs'
  | 'notetypes'
  | 'tombstones'
  | 'settings';

export const SYNC_COLLECTIONS: SyncCollectionName[] = [
  'events',
  'cards',
  'notes',
  'decks',
  'configs',
  'notetypes',
  'tombstones',
  'settings',
];

/** The (receivedAt, eventId) position of the last pulled change in one collection. */
export interface PullCursor {
  receivedAtMs: number;
  id: string;
}

/** One device's completeness: the highest contiguous deviceSequence seen, and the gaps below the max. */
export interface DeviceVectorEntry {
  contiguousThrough: number;
  maxSeen: number;
  gaps: { seq: number; firstSeenAt: number }[];
  /**
   * Sequences declared lost after 7 days (§4.3). Replay proceeds without
   * them, and later pulls must not re-record them as fresh gaps: a lost
   * sequence counts toward contiguity until it actually arrives.
   */
  lost: number[];
}

/** The last event included in a counter doc, in canonical order. */
export interface CountedThrough {
  lamport: number;
  deviceId: string;
  eventId: string;
}

/** Base snapshot a note merge is computed against (last pushed or pulled state). */
export interface NoteMergeBase {
  fields: string[];
  tags: string[];
  rev: number;
}

export interface FirestoreSyncState {
  v: 1;
  cursors: Record<SyncCollectionName, PullCursor | null>;
  devices: Record<string, DeviceVectorEntry>;
  lastGapSweep: number;
  lastFullSweep: number;
  /** Wall-clock ms of the last sync run that completed push and pull. */
  lastSyncAt: number;
  lastCounterWrite: { day: string; countedThrough: CountedThrough | null } | null;
  /** Wall-clock ms of the last counter read-back (§13.1 daily reconciliation). */
  lastCounterCheck: number;
  /** Event ids whose server copy differs from the outbox payload: never retried, surfaced, never overwritten (§3). */
  quarantinedEventIds: string[];
  /**
   * Merged snapshots waiting to become the base. The base is the last
   * version both sides have seen: a pure local edit must NOT advance it
   * (the remote side's edits are based on the old base), but a merged
   * snapshot becomes the new common state once its push is acked. Until
   * then the old base stays, so re-pulling the same remote doc re-merges
   * idempotently instead of undoing the merge.
   */
  noteBasesPendingAdvance: Record<string, NoteMergeBase>;
  /** Tombstones pulled from the server (uid -> tombstone), pruned past retention. */
  tombstones: Record<string, { store: string; deletedAt: number }>;
  /** Card uids whose derived state is provisional because a sequence gap may affect them (§9). */
  syncPendingCardUids: string[];
  /** Pulled event ids skipped as unparseable: never applied, never re-logged. */
  skippedPullEventIds: string[];
}

export function defaultFirestoreSyncState(): FirestoreSyncState {
  return {
    v: 1,
    cursors: {
      events: null,
      cards: null,
      notes: null,
      decks: null,
      configs: null,
      notetypes: null,
      tombstones: null,
      settings: null,
    },
    devices: {},
    lastGapSweep: 0,
    lastFullSweep: 0,
    lastSyncAt: 0,
    lastCounterWrite: null,
    lastCounterCheck: 0,
    quarantinedEventIds: [],
    noteBasesPendingAdvance: {},
    tombstones: {},
    syncPendingCardUids: [],
    skippedPullEventIds: [],
  };
}

export function loadFirestoreSyncState(raw: unknown): FirestoreSyncState {
  const base = defaultFirestoreSyncState();
  if (!raw || typeof raw !== 'object') return base;
  const state = raw as Partial<FirestoreSyncState>;
  if (state.v !== 1) return base;
  return {
    ...base,
    ...state,
    cursors: { ...base.cursors, ...(state.cursors ?? {}) },
    devices: Object.fromEntries(
      Object.entries(state.devices ?? {}).map(([deviceId, entry]) => [
        deviceId,
        { contiguousThrough: entry.contiguousThrough ?? 0, maxSeen: entry.maxSeen ?? 0, gaps: entry.gaps ?? [], lost: entry.lost ?? [] },
      ]),
    ),
    noteBasesPendingAdvance: state.noteBasesPendingAdvance ?? {},
    tombstones: state.tombstones ?? {},
    quarantinedEventIds: state.quarantinedEventIds ?? [],
    syncPendingCardUids: state.syncPendingCardUids ?? [],
    skippedPullEventIds: state.skippedPullEventIds ?? [],
  };
}

export function loadSyncConflicts(raw: unknown): SyncConflict[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (c): c is SyncConflict =>
      !!c && typeof c === 'object' && typeof (c as SyncConflict).id === 'string' && (c as SyncConflict).status !== 'resolved',
  );
}
