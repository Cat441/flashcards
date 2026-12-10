import { useEffect, useState } from 'preact/hooks';
import { col, session, syncClient } from './session';
import { toast } from './state';
import { AuthRequiredError, loadServerContent, serverIdentity, type SyncStatus } from '../sync/client';

/**
 * The current account's sync client. A live binding owned by the account
 * session (src/ui/session.ts): every sign-in/out replaces it, and the old
 * client's in-flight runs are stopped before the swap.
 */
export { syncClient };

export function useSyncStatus(): SyncStatus {
  const [s, set] = useState(syncClient.status);
  useEffect(() => {
    let off = syncClient.onChange(() => set(syncClient.status));
    const offSession = session.onChange(() => {
      off();
      off = syncClient.onChange(() => set(syncClient.status));
      set(syncClient.status);
    });
    return () => {
      off();
      offSession();
    };
  }, []);
  return s;
}

let started = false;
/**
 * Generation counter for startServerSync (issue #34 follow-up to the #106
 * re-review). `started` alone cannot close the stop-start-stop race: a
 * start whose serverIdentity() round-trip is still in flight, followed by
 * a stop and a second start, would see `started === true` (set by the
 * second start) after its own await and register a second set of timers
 * and listeners against the new session — leaking a 60s interval plus
 * duplicate listeners. Every start claims a fresh generation before the
 * await and validates it after; a stop bumps the generation, so a
 * superseded start returns without registering anything.
 */
let syncGeneration = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let interval: ReturnType<typeof setInterval> | undefined;
let offCol: (() => void) | undefined;

const onOnline = () => void syncClient.sync();
const onVisible = () => {
  if (document.visibilityState === 'visible') void syncClient.sync();
};

/**
 * Connects the sync timers and listeners for the current session: the
 * Worker API when the app is served by it (pull state, load D1 content,
 * keep syncing), or the Firestore transport when the account syncs through
 * Firestore (issue #34). The identity lookup is injectable for tests; the
 * production call uses serverIdentity().
 */
export async function startServerSync(
  identity: () => Promise<{ email: string } | null> = serverIdentity,
) {
  if (started) return;
  // Claim the guard (and a fresh generation) before the await: two rapid
  // session changes would otherwise both pass it and register the
  // timers/listeners twice.
  started = true;
  const generation = ++syncGeneration;
  let me: { email: string } | null;
  try {
    me = await identity();
  } catch (e) {
    if (e instanceof AuthRequiredError) syncClient.status = { state: 'auth', message: e.message };
    started = false;
    return;
  }
  // A stop — or a second start — that landed while the identity check was
  // in flight wins: this start is superseded and registers nothing.
  if (generation !== syncGeneration || !started) return;
  const firestore = syncClient.kind === 'firestore';
  if (!me && !firestore) {
    started = false;
    return; // static hosting or `vite dev`: local-only mode
  }
  syncClient.status = { state: 'idle', email: me?.email ?? session.user?.email ?? undefined };

  await syncClient.sync();
  if (generation !== syncGeneration || !started) return;
  if (me) {
    try {
      const n = await loadServerContent(col);
      if (n) toast(`Loaded ${n} notes from the server`);
    } catch (e) {
      console.warn('content load failed', e);
    }
    await syncClient.sync();
    if (generation !== syncGeneration || !started) return;
  }

  offCol = col.subscribe(() => {
    if (!col.hasPendingSync()) return;
    clearTimeout(timer);
    timer = setTimeout(() => void syncClient.sync(), 4000);
  });
  interval = setInterval(() => void syncClient.sync(), 60_000);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);
}

/**
 * Stops the sync timers and listeners (e.g. on sign-out, before the next
 * account's collection opens). Bumps the generation so a start whose
 * identity check is still in flight is superseded. The sync client itself
 * is stopped by the account session teardown, not here.
 */
export function stopServerSync() {
  syncGeneration++;
  if (!started) return;
  started = false;
  clearTimeout(timer);
  clearInterval(interval);
  offCol?.();
  offCol = undefined;
  window.removeEventListener('online', onOnline);
  document.removeEventListener('visibilitychange', onVisible);
}

export async function reloadServerContent() {
  try {
    const n = await loadServerContent(col, true);
    toast(n ? `Updated ${n} notes from the server` : 'Content is up to date');
    await syncClient.sync();
  } catch (e) {
    toast((e as Error).message);
  }
}
