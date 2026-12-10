/**
 * Firestore sync transport (issue #34, FIREBASE_SYNC_DESIGN.md rev 2).
 *
 * IndexedDB stays the local source of truth with a durable outbox; Firestore
 * is transport only. There is no FirestorePersistence: the engine pushes
 * review events (the outbox) and record documents, and pulls them back
 * through the Collection's existing apply paths.
 *
 * What this implements (spec §§1-11, §13):
 * - Events in users/{uid}/events/{eventId}, written by deterministic id
 *   with set(), never add(). The payload is stored verbatim in the outbox
 *   and re-sent byte-identical on retry.
 * - Per-event acknowledgements (§4): only `accepted` or `already-applied`
 *   ops leave the outbox. A batch commit failure is treated as
 *   unknown-outcome and resolved by a getAll pre-check (§3); a differing
 *   payload under the same eventId quarantines the op (never overwritten).
 * - Exponential backoff with full jitter (§5): base 1s, x2, cap 60s, reset
 *   on any successful sync. Quota exhaustion (resource-exhausted) backs off
 *   to an hourly probe with a `quota` status (§13).
 * - Structured pull state (§9): per-collection (receivedAt, eventId)
 *   cursors with a 5-minute lookback overlap, a per-device completeness
 *   vector with gap detection and a targeted gap sweep, a daily
 *   24-hour full sweep, and cursor-after-flush (the cursor is persisted
 *   only after the page is applied and flushed).
 * - Tombstones (§7): 90-day retention with lazy compaction, and a full
 *   snapshot guard for devices offline longer than retention.
 * - Per-field note merge (§11) with same-field conflicts recorded locally
 *   (both values, surfaced via getConflicts(); no resolution UI yet).
 * - Daily counters (§13.1) as derived absolute values, written best-effort
 *   outside event batches, never incremented, never regressing.
 *
 * What this does NOT do (separate issues / pending decisions):
 * - Security rules are issue #35: until they land, the transport relies on
 *   client-side checks (create-only via the pre-check, no overwrites).
 *   Do not treat this as an access boundary.
 * - No live Firestore verification exists yet: no Firebase project exists
 *   for this app (see docs/firebase-sync.md). The engine is verified
 *   against the in-memory fake backend in tests/firestore-sync.test.ts;
 *   the real SDK path (RealFirestoreBackend) is untested against a live
 *   project and must be verified after project creation.
 * - Media stays local-only (§13.2, issue #36); settings sync whole-doc
 *   LWW (spec §13 note); non-note records order by (rev, updatedBy) —
 *   the §11 headHash transaction protocol is future work, not silent LWW
 *   by wall clock.
 */
import type { Collection } from '../core/collection';
import { SCHEMA_VERSION, type Note, type ReviewEvent, type SyncConflict } from '../core/types';
import type { SyncClientLike, SyncStatus } from './client';
import {
  FirestoreTransportError,
  createFirestoreBackend,
  isQuotaError,
  type FirestoreBackend,
  type FirestoreDocSnapshot,
} from './firestoreBackend';
import {
  FULL_SWEEP_INTERVAL_MS,
  GAP_LOST_AFTER_MS,
  PULL_LOOKBACK_MS,
  PULL_PAGE_SIZE,
  PUSH_BATCH_SIZE,
  SYNC_COLLECTIONS,
  TOMBSTONE_RETENTION_MS,
  loadFirestoreSyncState,
  type CountedThrough,
  type FirestoreSyncState,
  type PullCursor,
  type SyncCollectionName,
} from './firestoreState';

export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 60_000;
export const QUOTA_PROBE_MS = 60 * 60_000;
/** Deletes per batch in deleteAccountData (under the 500-op batch limit). */
export const DELETE_BATCH_SIZE = 400;

/**
 * Full-jitter exponential backoff (§5): delay = min(cap, base * 2^n),
 * actual = random(0, delay). Attempt 0 is the first failure.
 */
export function computeBackoffDelay(attempt: number, random: () => number = Math.random): number {
  const delay = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return random() * delay;
}

export function isRetryableError(error: unknown): boolean {
  if (error instanceof FirestoreTransportError) return error.retryable;
  if (error instanceof TypeError) return true;
  return false;
}

/** Canonical-order comparison of counted-through markers (§13.1). */
export function counterExtends(next: CountedThrough | null, prev: CountedThrough | null): boolean {
  if (!next) return false;
  if (!prev) return true;
  if (next.lamport !== prev.lamport) return next.lamport > prev.lamport;
  if (next.deviceId !== prev.deviceId) return next.deviceId > prev.deviceId;
  return next.eventId > prev.eventId;
}

export type SyncAckStatus = 'accepted' | 'rejected' | 'conflict' | 'already-applied';

export interface SyncAck {
  opId: string;
  status: SyncAckStatus;
  reason?: string;
  serverSeq?: string;
}

const RECORD_STORES = ['cards', 'notes', 'notetypes', 'decks', 'configs'] as const;
type RecordStore = (typeof RECORD_STORES)[number];

function isRecordStore(store: string): store is RecordStore {
  return (RECORD_STORES as readonly string[]).includes(store);
}

/** The wire form of an event: the stored payload, without local delivery state. */
export function eventToWire(event: ReviewEvent): Record<string, unknown> {
  const { delivery: _delivery, ...payload } = event;
  return payload as unknown as Record<string, unknown>;
}

function stripReceivedAt(data: Record<string, unknown>): Record<string, unknown> {
  const { receivedAt: _receivedAt, ...rest } = data;
  return rest;
}

/** Canonical deep equality: object key order is not part of payload equality. */
function canonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, i) => canonicalEqual(value, b[i]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord).sort();
  const bKeys = Object.keys(bRecord).sort();
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key, i) => key === bKeys[i] && canonicalEqual(aRecord[key], bRecord[key]));
}

/** Payload equality ignoring the server-set receivedAt (§3 pre-check). */
export function wirePayloadEquals(serverData: Record<string, unknown>, wire: Record<string, unknown>): boolean {
  return canonicalEqual(stripReceivedAt(serverData), wire);
}

export interface FirestoreSyncClientOptions {
  backend?: FirestoreBackend | (() => Promise<FirestoreBackend>);
  /** Wall clock; defaults to Date.now. Tests inject a fixed clock. */
  now?: () => number;
  random?: () => number;
}

export class FirestoreSyncClient implements SyncClientLike {
  readonly kind = 'firestore' as const;
  status: SyncStatus = { state: 'disabled' };
  private running: Promise<void> | null = null;
  private again = false;
  private listeners = new Set<() => void>();
  private generation = 0;
  private stopped = false;
  private backend: FirestoreBackend | null = null;
  private backendPromise: Promise<FirestoreBackend> | null = null;
  private consecutiveFailures = 0;
  private backoffUntil = 0;
  private quotaUntil = 0;
  private state: FirestoreSyncState;

  constructor(
    private col: Collection,
    private uid: string,
    private opts: FirestoreSyncClientOptions = {},
  ) {
    // The state is owned by the Collection (IndexedDB meta
    // `firestoreSyncState`), so a fresh client over a reloaded collection
    // resumes its cursors, vector, and tombstones.
    this.state = loadFirestoreSyncState(col.firestoreSyncState);
  }

  /** A copy of the persisted sync state (cursors, vector, gaps, tombstones). */
  getState(): FirestoreSyncState {
    return structuredClone(this.state);
  }

  getConflicts(): SyncConflict[] {
    return this.col.getSyncConflicts();
  }

  getSyncPendingCardUids(): string[] {
    return [...this.state.syncPendingCardUids];
  }

  /**
   * Deletes the whole Firestore subtree for this user (issue #35) and
   * returns the number of documents deleted. Pages every collection
   * (records, events, tombstones, settings, counters), deletes the
   * listed docs in batches, and repeats the sweep until a pass finds
   * nothing — so a sync run already in flight when deletion starts
   * cannot leave resurrected docs behind. Must be called after stop():
   * a running client could re-push into the subtree being deleted.
   * Throws on any backend failure, and also if documents remain after
   * the final pass: the caller (AccountSession.deleteAccount) aborts
   * without touching the Auth user or the local database, so a failed
   * deletion is retryable — and no orphaned server docs are left
   * behind under a deleted uid.
   *
   * This is a rare, user-initiated op: a 5,000-card account costs on
   * the order of 15,000 reads and 15,000 deletes — nearly a day's
   * delete quota — documented in docs/firebase-sync.md.
   */
  async deleteAccountData(): Promise<number> {
    if (!this.stopped) throw new Error('Stop the sync client before deleting account data');
    const backend = await this.resolveBackend();
    const collections: (SyncCollectionName | 'counters')[] = [...SYNC_COLLECTIONS, 'counters'];
    let total = 0;
    let deletedThisPass = 0;
    for (let pass = 0; pass < 3; pass++) {
      deletedThisPass = 0;
      for (const name of collections) {
        const ids = await this.listCollectionDocIds(backend, name);
        for (let i = 0; i < ids.length; i += DELETE_BATCH_SIZE) {
          await backend.deleteDocs(name, ids.slice(i, i + DELETE_BATCH_SIZE));
        }
        deletedThisPass += ids.length;
      }
      total += deletedThisPass;
      if (deletedThisPass === 0) break;
    }
    if (deletedThisPass > 0) {
      throw new Error(
        `Account data deletion incomplete: ${deletedThisPass} document(s) remain after 3 deletion passes; refusing to delete the Auth user while server documents would be orphaned`,
      );
    }
    return total;
  }

  /** All doc ids in one collection, paged by (receivedAt, id). */
  private async listCollectionDocIds(
    backend: FirestoreBackend,
    name: SyncCollectionName | 'counters',
  ): Promise<string[]> {
    const ids: string[] = [];
    let cursor: PullCursor | null = null;
    for (;;) {
      const page = await backend.queryCollection(name, { startAfter: cursor, lookbackMs: 0, limit: PULL_PAGE_SIZE });
      if (!page.length) break;
      for (const snap of page) ids.push(snap.id);
      const last = page[page.length - 1];
      if (last.receivedAtMs === null || page.length < PULL_PAGE_SIZE) break;
      cursor = { receivedAtMs: last.receivedAtMs, id: last.id };
    }
    return ids;
  }

  stop() {
    this.stopped = true;
    this.generation++;
    this.again = false;
    this.set({ state: 'disabled' });
  }

  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(s: Partial<SyncStatus>) {
    this.status = { ...this.status, ...s };
    for (const l of this.listeners) l();
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private random(): number {
    return this.opts.random ? this.opts.random() : Math.random();
  }

  /** Runs a sync; concurrent calls coalesce into one follow-up run. */
  sync(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.run().finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        void this.sync();
      }
    });
    return this.running;
  }

  private async resolveBackend(): Promise<FirestoreBackend> {
    if (this.backend) return this.backend;
    if (!this.backendPromise) {
      const factory = this.opts.backend;
      this.backendPromise = (async () => {
        if (!factory) return createFirestoreBackend(this.uid);
        return typeof factory === 'function' ? factory() : factory;
      })();
    }
    this.backend = await this.backendPromise;
    return this.backend;
  }

  private saveState() {
    this.col.saveFirestoreSyncState(this.state);
  }

  private async run() {
    const generation = this.generation;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.set({ state: 'offline' });
      return;
    }
    const now = this.now();
    if (now < this.backoffUntil || now < this.quotaUntil) return;
    this.set({ state: 'syncing', message: undefined });
    try {
      const backend = await this.resolveBackend();
      if (generation !== this.generation) return;
      // Devices offline longer than tombstone retention must snapshot
      // before pushing, or a stale local copy could resurrect a delete
      // whose tombstone has since been compacted (§7 guard).
      if (this.state.lastSyncAt > 0 && now - this.state.lastSyncAt > TOMBSTONE_RETENTION_MS) {
        await this.runSnapshotGuard(backend);
        if (generation !== this.generation) return;
      }
      await this.pushEvents(backend);
      if (generation !== this.generation) return;
      await this.pushRecords(backend);
      if (generation !== this.generation) return;
      await this.pullAll(backend);
      if (generation !== this.generation) return;
      await this.writeCounter(backend);
      await this.gapSweep(backend);
      await this.maybeFullSweep(backend);
      if (generation !== this.generation) return;
      this.consecutiveFailures = 0;
      this.backoffUntil = 0;
      this.quotaUntil = 0;
      this.state.lastSyncAt = this.now();
      this.saveState();
      await this.col.flush();
      if (generation !== this.generation) return;
      this.set({ state: 'idle', lastSync: Date.now() });
    } catch (e) {
      if (generation !== this.generation) return;
      if (isQuotaError(e)) {
        // Quota exhaustion is a service outage for every user on the
        // shared project (§13): stop the loop, probe hourly, keep
        // accumulating locally. No local data is lost.
        this.quotaUntil = this.now() + QUOTA_PROBE_MS;
        this.set({
          state: 'quota',
          message: 'Sync paused — the shared free quota is used up for today. Your reviews are saved on this device and will sync tomorrow.',
        });
        return;
      }
      if (isRetryableError(e)) {
        const delay = computeBackoffDelay(this.consecutiveFailures, () => this.random());
        this.consecutiveFailures++;
        this.backoffUntil = this.now() + delay;
        this.set({ state: 'error', message: (e as Error).message });
        return;
      }
      this.set({ state: 'error', message: (e as Error).message });
    }
  }

  // ---------- push ----------

  /**
   * Pushes pending events in batches of 100, in deviceSequence order.
   * Only acked events leave the outbox: `accepted` (written by this run)
   * or `already-applied` (the pre-check found the identical payload
   * already written). A batch that fails before sending stays pending; a
   * batch whose outcome is unknown is resolved by getAll, never re-sent
   * blindly (§3). A differing payload under the same eventId quarantines
   * the op: it is never overwritten and never retried.
   */
  private async pushEvents(backend: FirestoreBackend): Promise<SyncAck[]> {
    const acks: SyncAck[] = [];
    const quarantined = new Set(this.state.quarantinedEventIds);
    for (;;) {
      const batch = this.col
        .pendingEvents(PUSH_BATCH_SIZE)
        .filter((event) => !quarantined.has(event.eventId));
      if (!batch.length) break;
      const wire = batch.map((event) => ({ id: event.eventId, data: eventToWire(event) }));
      let acked: ReviewEvent[] = [];
      try {
        await backend.writeEvents(wire);
        acked = batch;
        acks.push(...batch.map((event) => ({ opId: event.eventId, status: 'accepted' as const })));
      } catch (error) {
        if (!(error instanceof FirestoreTransportError) || !error.maybeCommitted) throw error;
        const found = await backend.getEventDocs(batch.map((event) => event.eventId));
        const retry: ReviewEvent[] = [];
        for (const event of batch) {
          const doc = found.get(event.eventId);
          if (!doc) {
            retry.push(event);
            continue;
          }
          if (wirePayloadEquals(doc.data, eventToWire(event))) {
            acked.push(event);
            acks.push({ opId: event.eventId, status: 'already-applied', serverSeq: doc.receivedAtMs?.toString() });
          } else {
            quarantined.add(event.eventId);
            acks.push({ opId: event.eventId, status: 'rejected', reason: 'payload-mismatch' });
            console.warn(`[Firestore sync] Event ${event.eventId} quarantined: server payload differs from outbox payload.`);
          }
        }
        // Events the pre-check confirmed on the server are acked before
        // the retry write: a failed retry must not leave confirmed events
        // pending (§4).
        if (acked.length) {
          this.col.markEventsAcked(acked.map((event) => event.eventId));
          await this.col.flush();
          acked = [];
        }
        if (retry.length) {
          await backend.writeEvents(retry.map((event) => ({ id: event.eventId, data: eventToWire(event) })));
          acked.push(...retry);
          acks.push(...retry.map((event) => ({ opId: event.eventId, status: 'accepted' as const })));
        }
      }
      if (acked.length) {
        this.col.markEventsAcked(acked.map((event) => event.eventId));
        await this.col.flush();
      }
      this.state.quarantinedEventIds = [...quarantined];
      this.saveState();
    }
    return acks;
  }

  /**
   * Pushes coalesced record documents from the sync journal. Reviews are
   * the exception (each event is pushed); a record mutated twice before a
   * sync pushes only its latest state. Record writes are upserts of
   * identical bytes, so a retried batch is safe without a pre-check (§3.1).
   * Deletions (data null) delete the doc and write a tombstone from the
   * uid stashed at deletion time; the journal entry is dropped only after
   * the batch lands, never before (§4).
   */
  private async pushRecords(backend: FirestoreBackend): Promise<SyncAck[]> {
    const acks: SyncAck[] = [];
    const pending = this.col.pendingChanges(1000).filter((entry) => isRecordStore(entry.store) || entry.store === 'settings');
    if (!pending.length) return acks;
    const byStore = new Map<string, { key: string; changedAt: number; id: string; data: unknown | null }[]>();
    for (const entry of pending) {
      const list = byStore.get(entry.store) ?? [];
      list.push(entry);
      byStore.set(entry.store, list);
    }
    const ackedEntries: { key: string; changedAt: number }[] = [];
    for (const [store, entries] of byStore) {
      const writes: { id: string; data: Record<string, unknown> }[] = [];
      const deletes: string[] = [];
      const tombstones: { id: string; data: Record<string, unknown> }[] = [];
      const droppedUids: { store: string; id: string }[] = [];
      for (const entry of entries) {
        if (store === 'settings') {
          writes.push({
            id: 'settings',
            data: { ...this.col.settings, v: SCHEMA_VERSION, updatedBy: this.col.deviceId },
          });
          continue;
        }
        if (entry.data === null) {
          // Peek, do not take: the stash is consumed (dropDeletedUid,
          // below) only after the tombstone write lands. A failed write
          // leaves the uid stashed, so the retry re-addresses the same
          // deletion instead of dropping it as unaddressable.
          const uid = this.col.peekDeletedUid(store, entry.id);
          if (uid) {
            deletes.push(uid);
            tombstones.push({
              id: `${store}:${uid}`,
              data: {
                v: 1,
                store,
                uid,
                deletedAt: this.now(),
                deletedBy: this.col.deviceId,
                deletedByEventId: '',
                schemaVersionAtDelete: SCHEMA_VERSION,
              },
            });
            droppedUids.push({ store, id: entry.id });
          } else {
            // A deletion whose uid was never stashed (predates the stash):
            // the server doc cannot be addressed, so the entry is dropped
            // rather than retried forever. The card-delete path is
            // unaffected: delete events carry the uid and the row removal
            // journals the deletion, so the tombstone is written from the
            // stash in the normal case.
            console.warn(`[Firestore sync] Dropping unaddressable deletion ${entry.key}: no uid stashed.`);
          }
          continue;
        }
        writes.push({ id: (entry.data as { uid: string }).uid, data: this.recordToWire(store, entry.data) });
      }
      if (writes.length) await backend.writeRecords(store as SyncCollectionName, writes);
      if (deletes.length) await backend.deleteDocs(store as SyncCollectionName, deletes);
      if (tombstones.length) {
        await backend.writeRecords('tombstones', tombstones);
        for (const tomb of tombstones) {
          const uid = (tomb.data.uid as string) ?? '';
          this.state.tombstones[uid] = { store: tomb.data.store as string, deletedAt: tomb.data.deletedAt as number };
        }
      }
      // Only now, with the batch landed, do the entries leave the journal.
      ackedEntries.push(...entries.map(({ key, changedAt }) => ({ key, changedAt })));
      for (const { store: s, id } of droppedUids) this.col.dropDeletedUid(s, id);
      // A merged snapshot becomes the merge base once its push is
      // acked (§11). A pure local edit does NOT advance the base: the
      // remote side's edits are based on the old base, and advancing it
      // here would make the next merge discard the local edit.
      for (const { data } of entries) {
        if (store === 'notes' && data) {
          const note = data as Note;
          const pendingAdvance = this.state.noteBasesPendingAdvance[note.uid];
          if (pendingAdvance && pendingAdvance.rev === note.rev) {
            this.col.setNoteBase(note.uid, { ...pendingAdvance });
            delete this.state.noteBasesPendingAdvance[note.uid];
          }
        }
      }
      acks.push(
        ...entries.map((entry) => ({ opId: entry.key, status: 'accepted' as const })),
      );
    }
    if (ackedEntries.length) {
      this.col.markPushed(ackedEntries);
      this.saveState();
      await this.col.flush();
    }
    return acks;
  }

  private recordToWire(store: string, data: unknown): Record<string, unknown> {
    const record: Record<string, unknown> = { ...(data as Record<string, unknown>), updatedBy: this.col.deviceId, v: SCHEMA_VERSION };
    if (store === 'decks') {
      // Deck.today counters are derived from the event log, never synced
      // as deck writes (§13.1): N deck writes per review, all contending
      // on the same hot docs.
      const { today: _today, ...rest } = record;
      return rest as Record<string, unknown>;
    }
    return record;
  }

  // ---------- pull ----------

  private async pullAll(backend: FirestoreBackend): Promise<void> {
    for (const name of SYNC_COLLECTIONS) {
      await this.pullCollection(backend, name, this.state.cursors[name]);
    }
    // Cards whose decks arrived in a later page than their events replay now.
    await this.col.replayStoredEvents();
    await this.col.flush();
  }

  private async pullCollection(
    backend: FirestoreBackend,
    name: SyncCollectionName,
    startCursor: FirestoreSyncState['cursors'][SyncCollectionName],
  ): Promise<FirestoreDocSnapshot[]> {
    const all: FirestoreDocSnapshot[] = [];
    let cursor = startCursor;
    // The lookback overlap applies only to the first page: it re-delivers
    // late docs near the resume point. Later pages resume exactly after
    // the previous page's last doc — re-applying the lookback every page
    // would re-deliver the same first page forever whenever 500+ docs
    // share one lookback window.
    let lookbackMs = PULL_LOOKBACK_MS;
    for (;;) {
      const page = await backend.queryCollection(name, {
        startAfter: cursor,
        lookbackMs,
        limit: PULL_PAGE_SIZE,
      });
      lookbackMs = 0;
      if (!page.length) break;
      all.push(...page);
      await this.applyPage(name, page);
      await this.col.flush();
      // Cursor advances only after the page is applied AND flushed (§9).
      // A null receivedAt on the last doc leaves no cursor to advance to:
      // break out instead of re-fetching the same page forever.
      const last = page[page.length - 1];
      if (last.receivedAtMs === null) break;
      cursor = { receivedAtMs: last.receivedAtMs, id: last.id };
      this.state.cursors[name] = cursor;
      this.saveState();
      if (name === 'tombstones') await this.compactTombstones(backend, page);
      if (page.length < PULL_PAGE_SIZE) break;
    }
    return all;
  }

  private async applyPage(name: SyncCollectionName, page: FirestoreDocSnapshot[]): Promise<void> {
    if (name === 'events') {
      const events = page.map((snap) => snap.data as unknown as ReviewEvent);
      // One corrupt event must not wedge the page: apply it alone, skip it
      // on failure, and keep the rest. Skipped ids are remembered so the
      // daily sweep does not log them again; the cursor still advances past
      // them (they are never applied, never re-pulled forever).
      try {
        await this.col.applyReviewEvents(events);
      } catch {
        for (const event of events) {
          if (this.state.skippedPullEventIds.includes(event.eventId)) continue;
          try {
            await this.col.applyReviewEvents([event]);
          } catch (error) {
            this.state.skippedPullEventIds.push(event.eventId);
            console.warn(`[Firestore sync] Skipping unparseable pulled event ${event.eventId}:`, error);
          }
        }
      }
      this.observeEvents(events);
      return;
    }
    if (name === 'settings') {
      // applyRemote owns the applyingRemote flag (it resets it in its
      // finally), so settings are applied outside the block below.
      for (const snap of page) {
        this.col.applyRemote([
          { store: 'settings', id: 'settings', changedAt: snap.receivedAtMs ?? 0, data: snap.data },
        ]);
      }
      return;
    }
    this.col.beginRemoteApply();
    try {
      for (const snap of page) {
        const data = snap.data;
        if (name === 'tombstones') {
          this.col.applyTombstone(data as { store: string; uid: string; deletedAt: number });
          const uid = data.uid as string;
          if (uid) this.state.tombstones[uid] = { store: data.store as string, deletedAt: data.deletedAt as number };
          continue;
        }
        if (name === 'notes') {
          const remote = data as unknown as Note;
          const base = this.col.getNoteBase(remote.uid);
          const result = this.col.applyNoteDoc(remote, base);
          if (result.applied && result.wholesale) {
            // Wholesale: the remote doc is the new common state.
            this.col.setNoteBase(remote.uid, {
              fields: [...result.note.fields],
              tags: [...result.note.tags],
              rev: result.note.rev,
            });
          } else if (result.applied) {
            // Merge: the base stays at the common ancestor until this
            // merged snapshot is acked on push (see pushRecords). A
            // re-pull before then re-merges idempotently against the old
            // base instead of undoing the merge.
            this.state.noteBasesPendingAdvance[remote.uid] = {
              fields: [...result.note.fields],
              tags: [...result.note.tags],
              rev: result.note.rev,
            };
          }
          continue;
        }
        this.col.applyFirestoreRecord(name, data);
      }
    } finally {
      this.col.endRemoteApply();
    }
  }

  /** Records pulled events in the per-device completeness vector (§9). */
  /**
   * Records newly observed events in the per-device completeness vector
   * (§4.2). The vector is recomputed from the local event log (the source
   * of truth) rather than advanced incrementally: a sequence that arrives
   * after its gap was declared lost still counts toward contiguity, and
   * a re-delivered event cannot double-record a gap. A gap's
   * firstSeenAt is preserved across recomputes so the 7-day loss clock
   * (§4.3) is not reset by later pulls.
   */
  private observeEvents(events: ReviewEvent[]): void {
    const deviceIds = new Set(events.map((event) => event.deviceId));
    for (const deviceId of deviceIds) {
      const entry = this.state.devices[deviceId] ?? { contiguousThrough: 0, maxSeen: 0, gaps: [], lost: [] };
      const sequences = new Set(
        [...this.col.events.values()]
          .filter((event) => event.deviceId === deviceId)
          .map((event) => event.deviceSequence),
      );
      if (sequences.size) entry.maxSeen = Math.max(entry.maxSeen, ...sequences);
      // A lost sequence that finally arrives leaves the lost set: it is
      // in the log now, so contiguity no longer needs the exemption.
      entry.lost = (entry.lost ?? []).filter((seq) => !sequences.has(seq));
      // Lost sequences count toward contiguity (replay proceeds without
      // them) and are never re-recorded as gaps by a later pull or sweep.
      const effective = new Set([...sequences, ...entry.lost]);
      const previousGaps = new Map(entry.gaps.map((gap) => [gap.seq, gap.firstSeenAt]));
      let contiguous = 0;
      while (effective.has(contiguous + 1)) contiguous++;
      entry.contiguousThrough = contiguous;
      entry.gaps = [];
      for (let seq = contiguous + 1; seq <= entry.maxSeen; seq++) {
        if (!effective.has(seq)) entry.gaps.push({ seq, firstSeenAt: previousGaps.get(seq) ?? this.now() });
      }
      this.state.devices[deviceId] = entry;
    }
    this.recomputeSyncPendingFlags();
  }

  private recomputeSyncPendingFlags(): void {
    const flagged = new Set<string>();
    for (const [deviceId, entry] of Object.entries(this.state.devices)) {
      for (const gap of entry.gaps) {
        for (const event of this.col.events.values()) {
          if (event.deviceId === deviceId && event.deviceSequence > gap.seq) flagged.add(event.cardUid);
        }
      }
    }
    this.state.syncPendingCardUids = [...flagged];
  }

  /**
   * Targeted gap fill (§9): fetches the missing sequences for each gapped
   * device. A gap older than 7 days is declared lost: it is logged, removed
   * from the vector, its syncPending flags clear, and replay proceeds over
   * the log as it stands. The missing event is never requested again.
   */
  private async gapSweep(backend: FirestoreBackend): Promise<void> {
    const now = this.now();
    const gapped = Object.entries(this.state.devices).filter(([, entry]) => entry.gaps.length > 0);
    if (!gapped.length) return;
    this.state.lastGapSweep = now;
    for (const [deviceId, entry] of gapped) {
      const lost = entry.gaps.filter((g) => now - g.firstSeenAt > GAP_LOST_AFTER_MS);
      for (const gap of lost) {
        console.warn(`[Firestore sync] Gap for device ${deviceId} sequence ${gap.seq} declared lost after 7 days.`);
      }
      entry.lost = [...(entry.lost ?? []), ...lost.map((g) => g.seq)];
      entry.gaps = entry.gaps.filter((g) => now - g.firstSeenAt <= GAP_LOST_AFTER_MS);
      if (!entry.gaps.length) continue;
      const docs = await backend.queryEventsByDevice(
        deviceId,
        entry.gaps.map((g) => g.seq),
      );
      if (docs.length) {
        // applyPage reuses the corrupt-event fallback and the vector update.
        await this.applyPage('events', docs);
        await this.col.flush();
      }
    }
    this.recomputeSyncPendingFlags();
    this.saveState();
  }

  /**
   * Daily full-consistency sweep (§9): re-pulls the last 24 h of every
   * collection so late events from devices the vector has never seen are
   * caught. Dedup absorbs the overlap.
   */
  private async maybeFullSweep(backend: FirestoreBackend): Promise<void> {
    const now = this.now();
    if (now - this.state.lastFullSweep < FULL_SWEEP_INTERVAL_MS) return;
    for (const name of SYNC_COLLECTIONS) {
      // Local cursor: the sweep is a re-read, so the persisted cursor
      // must not move. Pages loop until short, exactly like a pull: the
      // lookback applies only to the first page, later pages resume
      // exactly after the previous page's last doc.
      let cursor = this.state.cursors[name];
      let lookbackMs = FULL_SWEEP_INTERVAL_MS;
      for (;;) {
        const page = await backend.queryCollection(name, {
          startAfter: cursor,
          lookbackMs,
          limit: PULL_PAGE_SIZE,
        });
        lookbackMs = 0;
        if (!page.length) break;
        await this.applyPage(name, page);
        await this.col.flush();
        const last = page[page.length - 1];
        if (last.receivedAtMs === null) break;
        cursor = { receivedAtMs: last.receivedAtMs, id: last.id };
        if (page.length < PULL_PAGE_SIZE) break;
      }
    }
    await this.col.replayStoredEvents();
    await this.col.flush();
    this.state.lastFullSweep = now;
    this.saveState();
  }

  /**
   * Lazy tombstone compaction (§7): a tombstone older than retention is
   * deleted when pulled, in the same run, once the pull cursor is past it.
   */
  private async compactTombstones(backend: FirestoreBackend, page: FirestoreDocSnapshot[]): Promise<void> {
    const now = this.now();
    const eligible = page
      .filter((snap) => typeof snap.data.deletedAt === 'number' && now - (snap.data.deletedAt as number) > TOMBSTONE_RETENTION_MS)
      .map((snap) => snap.id);
    if (!eligible.length) return;
    try {
      await backend.deleteDocs('tombstones', eligible);
      for (const id of eligible) {
        const uid = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
        delete this.state.tombstones[uid];
      }
    } catch (error) {
      console.warn('[Firestore sync] Tombstone compaction failed (best-effort, will retry):', error);
    }
  }

  /**
   * Full snapshot guard (§7): a device offline longer than retention may
   * have missed a compacted tombstone. Pull every live entity doc; any
   * local entity absent from the snapshot and absent from the live
   * tombstone set is treated as deleted — removed locally and never
   * re-pushed. Runs before any push.
   */
  private async runSnapshotGuard(backend: FirestoreBackend): Promise<void> {
    // Refresh the tombstone set first: the guard treats "absent from the
    // live snapshot AND absent from the tombstone set" as deleted, so a
    // stale tombstone map would delete live entities.
    await this.pullCollection(backend, 'tombstones', null);
    const live = new Map<string, Set<string>>();
    for (const name of ['cards', 'notes', 'decks', 'configs', 'notetypes'] as const) {
      const docs = await this.pullCollection(backend, name, null);
      live.set(name, new Set(docs.map((snap) => String(snap.data.uid ?? snap.id))));
    }
    const tombstoned = new Set(Object.keys(this.state.tombstones));
    this.col.applySnapshotGuard(live, tombstoned);
    await this.col.flush();
    this.saveState();
  }

  /**
   * Daily counter (§13.1): derived absolute values from the local event
   * log, written separately from event batches, best-effort. A retry sends
   * the same absolute values for the same log prefix; a counter computed
   * from a shorter prefix than the last write is never written.
   */
  private async writeCounter(backend: FirestoreBackend): Promise<void> {
    // deriveTodayCounters returns the rollover-aware YYYY-MM-DD label.
    const totals = this.col.deriveTodayCounters();
    const last = this.state.lastCounterWrite;
    const now = this.now();
    const extendsLast =
      !last || last.day !== totals.day || counterExtends(totals.countedThrough, last.countedThrough);
    if (extendsLast) {
      try {
        await backend.writeRecords('counters', [
          {
            id: totals.day,
            data: {
              v: 1,
              day: totals.day,
              newDone: totals.newDone,
              revDone: totals.revDone,
              countedThrough: totals.countedThrough,
              computedAt: now,
              computedBy: this.col.deviceId,
            },
          },
        ]);
        this.state.lastCounterWrite = { day: totals.day, countedThrough: totals.countedThrough };
        this.state.lastCounterCheck = now;
        this.saveState();
      } catch (error) {
        // Best-effort: the log is authoritative and the counter is a cache.
        console.warn('[Firestore sync] Daily counter write failed (best-effort, skipped):', error);
      }
      return;
    }
    // No new events, but once a day verify the stored counter still matches
    // the log (§13.1 daily reconciliation): a corrupted or regressed doc is
    // repaired here, and only here, so the check costs one read per day.
    if (now - this.state.lastCounterCheck < FULL_SWEEP_INTERVAL_MS) return;
    try {
      const existing = await backend.getDoc('counters', totals.day);
      this.state.lastCounterCheck = now;
      const data = existing?.data;
      if (data && data.newDone === totals.newDone && data.revDone === totals.revDone) {
        this.saveState();
        return;
      }
      await backend.writeRecords('counters', [
        {
          id: totals.day,
          data: {
            v: 1,
            day: totals.day,
            newDone: totals.newDone,
            revDone: totals.revDone,
            countedThrough: totals.countedThrough,
            computedAt: now,
            computedBy: this.col.deviceId,
          },
        },
      ]);
      this.state.lastCounterWrite = { day: totals.day, countedThrough: totals.countedThrough };
      this.saveState();
    } catch (error) {
      console.warn('[Firestore sync] Daily counter check failed (best-effort, skipped):', error);
    }
  }
}
