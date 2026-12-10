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
let timer: ReturnType<typeof setTimeout> | undefined;
let interval: ReturnType<typeof setInterval> | undefined;
let offCol: (() => void) | undefined;

const onOnline = () => void syncClient.sync();
const onVisible = () => {
  if (document.visibilityState === 'visible') void syncClient.sync();
};

/** Connects to the Worker API when the app is served by it: pull state, load D1 content, keep syncing. */
export async function startServerSync() {
  if (started) return;
  // Claim the guard before the await: two rapid session changes would
  // otherwise both pass it and register the timers/listeners twice.
  started = true;
  let me: { email: string } | null;
  try {
    me = await serverIdentity();
  } catch (e) {
    if (e instanceof AuthRequiredError) syncClient.status = { state: 'auth', message: e.message };
    started = false;
    return;
  }
  if (!me) {
    started = false;
    return; // static hosting or `vite dev`: local-only mode
  }
  // A stop that landed while serverIdentity() was in flight wins: do not
  // register timers against a torn-down session.
  if (!started) return;
  syncClient.status = { state: 'idle', email: me.email };

  await syncClient.sync();
  try {
    const n = await loadServerContent(col);
    if (n) toast(`Loaded ${n} notes from the server`);
  } catch (e) {
    console.warn('content load failed', e);
  }
  await syncClient.sync();

  offCol = col.subscribe(() => {
    if (!col.syncJournal.size) return;
    clearTimeout(timer);
    timer = setTimeout(() => void syncClient.sync(), 4000);
  });
  interval = setInterval(() => void syncClient.sync(), 60_000);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);
}

/**
 * Stops the Worker sync timers and listeners (e.g. on sign-out, before the
 * next account's collection opens). The sync client itself is stopped by
 * the account session teardown, not here.
 */
export function stopServerSync() {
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
