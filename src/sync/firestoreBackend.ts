/**
 * Firestore backend abstraction (issue #34, FIREBASE_SYNC_DESIGN.md §2-3, §13).
 *
 * The sync engine talks only to this interface, so the whole transport is
 * testable against an in-memory fake (tests/firestore-sync.test.ts) with
 * controllable faults. The real backend is the Firestore web SDK, loaded
 * lazily so unconfigured (local-only) builds never fetch it.
 *
 * Paths are `users/{uid}/{collection}/{docId}`. Event and entity documents
 * use deterministic ids (the eventId / entity uid) and are written with
 * set(), never add(): the same operation retried lands on the same path
 * and writes identical bytes. receivedAt is a server timestamp set on
 * first write only; it is never part of a payload comparison and never
 * re-sent, so a retry cannot move a document's pull-cursor position.
 *
 * The SDK has no batch get; getEventDocs issues one getDoc per id (bounded
 * by the batch size of 100, and only on the unknown-outcome retry path).
 */
import type { Firestore } from 'firebase/firestore';
import { getFirestoreDb } from '../firebase';
import type { PullCursor, SyncCollectionName } from './firestoreState';

/** One Firestore document as the engine sees it. */
export interface FirestoreDocSnapshot {
  id: string;
  data: Record<string, unknown>;
  /** Server timestamp of the write, in ms; null when the timestamp has not resolved yet. */
  receivedAtMs: number | null;
}

export interface PageQuery {
  startAfter: PullCursor | null;
  lookbackMs: number;
  limit: number;
}

export interface FirestoreBackend {
  /** Writes event docs (one batch). Throws FirestoreTransportError on failure. */
  writeEvents(docs: { id: string; data: Record<string, unknown> }[]): Promise<void>;
  /** Reads event docs by id (the §3 retry pre-check). Missing ids map to null. */
  getEventDocs(ids: string[]): Promise<Map<string, FirestoreDocSnapshot | null>>;
  /** Reads one record doc (the §13.1 counter read-back). Null when absent. */
  getDoc(collection: SyncCollectionName | 'counters', id: string): Promise<FirestoreDocSnapshot | null>;
  /** Writes record docs (upsert). One call per collection per push. */
  writeRecords(
    collection: SyncCollectionName | 'counters',
    docs: { id: string; data: Record<string, unknown> }[],
  ): Promise<void>;
  /** Deletes record docs. */
  deleteDocs(collection: SyncCollectionName | 'counters', ids: string[]): Promise<void>;
  /** One pull page, ordered by (receivedAt, id), with the lookback overlap applied. */
  queryCollection(collection: SyncCollectionName | 'counters', query: PageQuery): Promise<FirestoreDocSnapshot[]>;
  /**
   * Targeted gap fill: events of one device with the given sequences.
   * Implementations page the device's log in deviceSequence order (see the
   * (deviceId, deviceSequence) composite index in firestore.indexes.json);
   * an unordered bounded sample must never stand in for the wanted rows.
   */
  queryEventsByDevice(deviceId: string, sequences: number[]): Promise<FirestoreDocSnapshot[]>;
}

/**
 * A failed Firestore operation. `maybeCommitted` distinguishes the two
 * retry paths (§3): false means nothing was written (retry as-is); true
 * means the batch may have committed before the response was lost (run the
 * getAll pre-check before writing anything again).
 */
export class FirestoreTransportError extends Error {
  readonly maybeCommitted: boolean;
  readonly code: string | undefined;
  readonly retryable: boolean;

  constructor(
    message: string,
    opts: { maybeCommitted?: boolean; code?: string; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'FirestoreTransportError';
    this.maybeCommitted = opts.maybeCommitted ?? false;
    this.code = opts.code;
    this.retryable = opts.retryable ?? true;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/** Firestore error codes that are never retried (§5). */
export const NON_RETRYABLE_CODES = new Set([
  'permission-denied',
  'unauthenticated',
  'invalid-argument',
  'failed-precondition',
]);

export function isQuotaError(error: unknown): boolean {
  return (
    (error instanceof FirestoreTransportError && error.code === 'resource-exhausted') ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'resource-exhausted')
  );
}

function toTransportError(error: unknown, maybeCommitted: boolean): FirestoreTransportError {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined;
  if (code && NON_RETRYABLE_CODES.has(code)) {
    return new FirestoreTransportError(`Firestore ${code}: ${(error as Error).message ?? error}`, {
      maybeCommitted,
      code,
      retryable: false,
      cause: error,
    });
  }
  if (code === 'resource-exhausted') {
    return new FirestoreTransportError('Firestore quota exhausted (resource-exhausted)', {
      maybeCommitted,
      code,
      retryable: true,
      cause: error,
    });
  }
  const retryable =
    !code ||
    ['unavailable', 'deadline-exceeded', 'aborted', 'internal', 'unknown'].includes(code) ||
    error instanceof TypeError;
  return new FirestoreTransportError(`Firestore ${code ?? 'error'}: ${(error as Error).message ?? error}`, {
    maybeCommitted,
    code,
    retryable,
    cause: error,
  });
}

/** The real Firestore backend for one signed-in user. */
export class RealFirestoreBackend implements FirestoreBackend {
  constructor(
    private readonly uid: string,
    private readonly db: Firestore,
  ) {}

  private docPath(collection: SyncCollectionName | 'counters', id: string): string {
    return `users/${this.uid}/${collection}/${id}`;
  }

  private collectionPath(collection: SyncCollectionName | 'counters'): string {
    return `users/${this.uid}/${collection}`;
  }

  async writeEvents(docs: { id: string; data: Record<string, unknown> }[]): Promise<void> {
    const { writeBatch, doc, serverTimestamp } = await import('firebase/firestore');
    const batch = writeBatch(this.db);
    for (const { id, data } of docs) {
      batch.set(doc(this.db, this.docPath('events', id)), { ...data, receivedAt: serverTimestamp() });
    }
    try {
      await batch.commit();
    } catch (error) {
      // A batch commit either lands or it does not, but a lost response
      // (network error after send, app killed mid-commit) is
      // indistinguishable from a failed commit from here: treat every
      // failure of a commit attempt as unknown-outcome, never as
      // definitely-not-written. The engine's pre-check resolves it.
      throw toTransportError(error, true);
    }
  }

  async getEventDocs(ids: string[]): Promise<Map<string, FirestoreDocSnapshot | null>> {
    const { doc, getDoc } = await import('firebase/firestore');
    const out = new Map<string, FirestoreDocSnapshot | null>();
    const snapshots = await Promise.all(
      ids.map(async (id) => {
        try {
          return { id, snap: await getDoc(doc(this.db, this.docPath('events', id))) };
        } catch (error) {
          throw toTransportError(error, false);
        }
      }),
    );
    for (const { id, snap } of snapshots) {
      if (!snap.exists()) {
        out.set(id, null);
        continue;
      }
      const data = snap.data() as Record<string, unknown>;
      const receivedAt = data.receivedAt as { toMillis?: () => number } | undefined;
      out.set(id, { id, data, receivedAtMs: receivedAt?.toMillis?.() ?? null });
    }
    return out;
  }

  async getDoc(
    collection: SyncCollectionName | 'counters',
    id: string,
  ): Promise<FirestoreDocSnapshot | null> {
    const { doc, getDoc } = await import('firebase/firestore');
    let snap;
    try {
      snap = await getDoc(doc(this.db, this.docPath(collection, id)));
    } catch (error) {
      throw toTransportError(error, false);
    }
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, unknown>;
    const receivedAt = data.receivedAt as { toMillis?: () => number } | undefined;
    return { id, data, receivedAtMs: receivedAt?.toMillis?.() ?? null };
  }

  async writeRecords(
    collection: SyncCollectionName | 'counters',
    docs: { id: string; data: Record<string, unknown> }[],
  ): Promise<void> {
    const { writeBatch, doc, serverTimestamp } = await import('firebase/firestore');
    const batch = writeBatch(this.db);
    for (const { id, data } of docs) {
      batch.set(doc(this.db, this.docPath(collection, id)), { ...data, receivedAt: serverTimestamp() });
    }
    try {
      await batch.commit();
    } catch (error) {
      throw toTransportError(error, true);
    }
  }

  async deleteDocs(collection: SyncCollectionName | 'counters', ids: string[]): Promise<void> {
    const { writeBatch, doc } = await import('firebase/firestore');
    const batch = writeBatch(this.db);
    for (const id of ids) {
      batch.delete(doc(this.db, this.docPath(collection, id)));
    }
    try {
      await batch.commit();
    } catch (error) {
      throw toTransportError(error, true);
    }
  }

  async queryCollection(collection: SyncCollectionName | 'counters', query: PageQuery): Promise<FirestoreDocSnapshot[]> {
    const { collection: collectionRef, query: firestoreQuery, orderBy, startAfter, startAt, limit, getDocs, Timestamp, documentId } =
      await import('firebase/firestore');
    const colRef = collectionRef(this.db, this.collectionPath(collection));
    const constraints: unknown[] = [orderBy('receivedAt'), orderBy(documentId())];
    if (query.startAfter) {
      // The stored cursor is ms-truncated; a document whose receivedAt
      // falls between the truncated value and the true value re-delivers
      // (dedup absorbs it) but is never skipped: startAfter compares the
      // (receivedAt, id) pair, and any later receivedAt sorts after the
      // truncated boundary regardless of id. A lookback restarts from the
      // window's beginning; without one the cursor resumes exactly after
      // its last doc, so pages always advance even when 500+ docs share
      // one lookback window.
      //
      // The lookback restart must NOT pass '' as the documentId() value:
      // the SDK resolves '' to the collection path itself and rejects the
      // query ("... must result in a valid document path, but
      // 'users/<uid>/<collection>' is not because it contains an odd
      // number of segments", issue #138). A single-value startAt on
      // receivedAt returns exactly the intended set instead (receivedAt
      // >= boundary, any id) — the boundary docs re-deliver and dedup
      // absorbs them.
      const boundaryMs = Math.max(0, query.startAfter.receivedAtMs - query.lookbackMs);
      if (query.lookbackMs > 0) {
        constraints.push(startAt(Timestamp.fromMillis(boundaryMs)));
      } else {
        constraints.push(startAfter(Timestamp.fromMillis(query.startAfter.receivedAtMs), query.startAfter.id));
      }
    }
    constraints.push(limit(query.limit));
    const snap = await getDocs(firestoreQuery(colRef, ...(constraints as never[]))).catch((error: unknown) => {
      throw toTransportError(error, false);
    });
    return snap.docs.map((d) => {
      const data = d.data() as Record<string, unknown>;
      const receivedAt = data.receivedAt as { toMillis?: () => number } | undefined;
      return { id: d.id, data, receivedAtMs: receivedAt?.toMillis?.() ?? null };
    });
  }

  async queryEventsByDevice(deviceId: string, sequences: number[]): Promise<FirestoreDocSnapshot[]> {
    const { collection: collectionRef, query: firestoreQuery, where, orderBy, startAfter, limit, getDocs } =
      await import('firebase/firestore');
    const colRef = collectionRef(this.db, this.collectionPath('events'));
    const wanted = new Set(sequences);
    if (!wanted.size) return [];
    // The (deviceId, deviceSequence) composite index (firestore.indexes.json)
    // orders the device's whole log by sequence, so the wanted sequences
    // are found by paging through it 500 docs at a time until every one
    // is found or the log is exhausted. Never an unordered limit(500):
    // without an order the 500 returned are document-ID-ordered over
    // random-UUID event ids — an arbitrary sample that misses gaps on any
    // device with more than 500 events.
    const found: FirestoreDocSnapshot[] = [];
    let cursor: unknown = null;
    for (;;) {
      const constraints: unknown[] = [where('deviceId', '==', deviceId), orderBy('deviceSequence'), limit(500)];
      if (cursor !== null) constraints.push(startAfter(cursor));
      const snap = await getDocs(firestoreQuery(colRef, ...(constraints as never[]))).catch((error: unknown) => {
        throw toTransportError(error, false);
      });
      if (snap.empty) break;
      for (const d of snap.docs) {
        const data = d.data() as Record<string, unknown>;
        if (!wanted.has(data.deviceSequence as number)) continue;
        const receivedAt = data.receivedAt as { toMillis?: () => number } | undefined;
        found.push({ id: d.id, data, receivedAtMs: receivedAt?.toMillis?.() ?? null });
      }
      if (found.length === wanted.size) break;
      if (snap.docs.length < 500) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
    return found;
  }
}

/** Creates the real backend for the signed-in user (lazy SDK load). */
export async function createFirestoreBackend(uid: string): Promise<FirestoreBackend> {
  const db = await getFirestoreDb();
  return new RealFirestoreBackend(uid, db);
}
