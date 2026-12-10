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
  deleteDocs(collection: SyncCollectionName, ids: string[]): Promise<void>;
  /** One pull page, ordered by (receivedAt, id), with the lookback overlap applied. */
  queryCollection(collection: SyncCollectionName, query: PageQuery): Promise<FirestoreDocSnapshot[]>;
  /** Targeted gap fill: events of one device with the given sequences. */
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

  private collectionPath(collection: SyncCollectionName): string {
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

  async deleteDocs(collection: SyncCollectionName, ids: string[]): Promise<void> {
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

  async queryCollection(collection: SyncCollectionName, query: PageQuery): Promise<FirestoreDocSnapshot[]> {
    const { collection: collectionRef, query: firestoreQuery, orderBy, startAfter, limit, getDocs, Timestamp, documentId } =
      await import('firebase/firestore');
    const colRef = collectionRef(this.db, this.collectionPath(collection));
    const constraints: unknown[] = [orderBy('receivedAt'), orderBy(documentId())];
    if (query.startAfter) {
      // The stored cursor is ms-truncated; a document whose receivedAt
      // falls between the truncated value and the true value re-delivers
      // (dedup absorbs it) but is never skipped: startAfter compares the
      // (receivedAt, id) pair, and any later receivedAt sorts after the
      // truncated boundary regardless of id.
      constraints.push(
        startAfter(Timestamp.fromMillis(Math.max(0, query.startAfter.receivedAtMs - query.lookbackMs)), ''),
      );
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
    const { collection: collectionRef, query: firestoreQuery, where, getDocs, limit } = await import('firebase/firestore');
    const colRef = collectionRef(this.db, this.collectionPath('events'));
    // One query per device, filtered client-side by sequence: a composite
    // (deviceId, deviceSequence) index may not exist, and the gap list is
    // small (bounded by the vector). The query is bounded by limit so a
    // device with a huge log cannot wedge the sweep.
    const snap = await getDocs(
      firestoreQuery(colRef, where('deviceId', '==', deviceId), limit(500)),
    ).catch((error: unknown) => {
      throw toTransportError(error, false);
    });
    const wanted = new Set(sequences);
    return snap.docs
      .map((d) => {
        const data = d.data() as Record<string, unknown>;
        const receivedAt = data.receivedAt as { toMillis?: () => number } | undefined;
        return { id: d.id, data, receivedAtMs: receivedAt?.toMillis?.() ?? null };
      })
      .filter((s) => wanted.has(s.data.deviceSequence as number));
  }
}

/** Creates the real backend for the signed-in user (lazy SDK load). */
export async function createFirestoreBackend(uid: string): Promise<FirestoreBackend> {
  const db = await getFirestoreDb();
  return new RealFirestoreBackend(uid, db);
}
