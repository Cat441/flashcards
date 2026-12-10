// Pushes local changes to the per-user Durable Object and pulls changes made on other devices.
// IndexedDB stays the source of truth while offline; conflicts resolve last-write-wins per record.
import type { Collection } from '../core/collection';
import { MAX_PUSH, type SyncRequest, type SyncResponse, type SyncRow } from './protocol';
import { WORKER_SYNC_META_NAME } from './workerMarker';
import { importRows, type CardStoreRow } from '../importers/ankidb';

export type Transport = (req: SyncRequest) => Promise<SyncResponse>;

export class AuthRequiredError extends Error {}

export interface SyncStatus {
  state: 'disabled' | 'idle' | 'syncing' | 'offline' | 'auth' | 'error' | 'quota';
  message?: string;
  lastSync?: number;
  email?: string;
}

/**
 * The surface the UI and session depend on. Both the Worker sync client
 * (kind 'worker') and the Firestore sync client (kind 'firestore', issue
 * #34) implement it; the session picks one per account.
 */
export interface SyncClientLike {
  readonly kind: 'worker' | 'firestore';
  status: SyncStatus;
  onChange(fn: () => void): () => void;
  sync(): Promise<void>;
  stop(): void;
  /**
   * Deletes every document in the signed-in user's Firestore subtree
   * and returns the count (issue #35). Only the Firestore client
   * implements it; the Worker client has no per-user server data.
   */
  deleteAccountData?: () => Promise<number>;
}

export class SyncClient implements SyncClientLike {
  readonly kind = 'worker' as const;
  status: SyncStatus = { state: 'disabled' };
  private running: Promise<void> | null = null;
  private again = false;
  private listeners = new Set<() => void>();
  /**
   * Bumped by stop(); an in-flight run whose generation no longer matches
   * discards its results instead of applying them (design §12 step 3).
   */
  private generation = 0;
  /**
   * Set by stop(). sync() refuses to start a run on a stopped client, so a
   * timer firing in the teardown window cannot sync against the disposed
   * collection / closed database.
   */
  private stopped = false;

  constructor(
    private col: Collection,
    private transport: Transport,
  ) {}

  /**
   * Stops any in-flight run: its acks and pulled rows are discarded, never
   * applied to another account's collection. The client is not reused after
   * this; the account session creates a fresh one per account. sync() on a
   * stopped client is a no-op.
   */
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

  private async run() {
    const generation = this.generation;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.set({ state: 'offline' });
      return;
    }
    this.set({ state: 'syncing', message: undefined });
    try {
      for (let i = 0; i < 200; i++) {
        const pending = this.col.pendingChanges(MAX_PUSH);
        const res = await this.transport({
          clientId: this.col.syncState.clientId,
          since: this.col.syncState.cursor,
          changes: pending.map(({ store, id, changedAt, data }) => ({ store, id, changedAt, data }) as SyncRow),
        });
        // Signed out (or switched account) while the request was in flight:
        // the response belongs to the old account. Discard it entirely.
        if (generation !== this.generation) return;
        this.col.markPushed(pending);
        this.col.applyRemote(res.rows);
        this.col.saveSyncState({ cursor: res.cursor });
        if (!res.more && (pending.length < MAX_PUSH || this.col.syncJournal.size === 0)) break;
      }
      if (generation !== this.generation) return;
      await this.col.flush();
      if (generation !== this.generation) return;
      this.set({ state: 'idle', lastSync: Date.now() });
    } catch (e) {
      if (generation !== this.generation) return;
      if (e instanceof AuthRequiredError) this.set({ state: 'auth', message: e.message });
      else if (e instanceof TypeError) this.set({ state: 'offline', message: e.message });
      else this.set({ state: 'error', message: (e as Error).message });
    }
  }
}

async function api(path: string, init?: RequestInit): Promise<Response> {
  // `manual` so an expired Access session (302 to the login page) is detected instead of followed.
  const res = await fetch(path, { credentials: 'same-origin', redirect: 'manual', ...init });
  if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) {
    throw new AuthRequiredError('Sign in again through Cloudflare Access (reload the page)');
  }
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res;
}

export const httpTransport: Transport = async (req) => {
  const res = await api('/api/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
  });
  return res.json();
};

/** True when this page was served by the Cloudflare Worker, which injects the marker meta tag into the HTML. False on static hosting, in `vite dev`, and in tests, where there is no document. */
export function isWorkerServed(): boolean {
  return typeof document !== 'undefined' && document.querySelector(`meta[name="${WORKER_SYNC_META_NAME}"]`) !== null;
}

/** The signed-in identity, or null when the app isn't served by the Worker (static hosting, dev). No request is made when the Worker marker is absent: a probe that 404s is logged by the browser even though the failure is caught. */
export async function serverIdentity(): Promise<{ email: string } | null> {
  if (!isWorkerServed()) return null;
  try {
    const res = await api('/api/me');
    if (!res.headers.get('content-type')?.includes('application/json')) return null;
    return await res.json();
  } catch (e) {
    if (e instanceof AuthRequiredError) throw e;
    return null;
  }
}

/** Loads deck content from D1 through the Worker; skipped when the version hasn't changed. Throws without fetching when the app isn't served by the Worker. */
export async function loadServerContent(col: Collection, force = false): Promise<number> {
  if (!isWorkerServed()) throw new Error('Deck content is only available when the app is served by the Cloudflare Worker');
  const res = await api('/api/content');
  const { version, rows } = (await res.json()) as { version: string; rows: CardStoreRow[] };
  if (!force && col.localMeta.contentVersion === version) return 0;
  const r = importRows(col, rows, { deterministic: true });
  col.saveLocalMeta({ contentVersion: version });
  await col.flush();
  return r.notesAdded + r.notesUpdated;
}
