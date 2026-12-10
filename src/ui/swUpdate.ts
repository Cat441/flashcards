// On-demand service-worker update check (redesign PR 4, issue #123).
//
// The app already prompts when a new version is found while it runs
// (main.tsx registers with registerSW and toasts onNeedRefresh). This
// module adds a manual "Check for updates" row in Settings: it asks the
// registered service worker to check now and says plainly what it found.
// Quiet by design: no banner, no badge, no nagging, and it never
// interrupts a study session — applying an update is always the user's
// explicit tap on Apply, which reloads the page.
//
// The registration and the updateSW function come from main.tsx's
// registerSW call (onRegisteredSW). Everything here is injectable so the
// check is unit-testable without a real service worker.
import { useEffect, useState } from 'preact/hooks';

export type UpdateCheckStatus =
  | 'ready' // a new worker is waiting; Apply reloads into it
  | 'available' // a new worker is downloading; not ready yet
  | 'up-to-date'
  | 'offline' // the check itself failed (usually no network)
  | 'unsupported'; // no service worker registration (e.g. this browser)

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
}

export interface ServiceWorkerLike {
  update(): Promise<unknown>;
  readonly installing: unknown | null;
  readonly waiting: unknown | null;
}

export interface UpdateHandles {
  registration: ServiceWorkerLike | null;
  /** Reloads into the waiting worker (registerSW's updateSW(true)). */
  applyUpdate: () => Promise<void> | void;
}

let handles: UpdateHandles = { registration: null, applyUpdate: () => {} };

/** Called once from main.tsx when the service worker registers. */
export function setUpdateHandles(next: UpdateHandles) {
  handles = next;
}

/** True while a manual check is running. main.tsx suppresses its
 * automatic "new version is ready" toast during that window, so a manual
 * check reports exactly once, in the Settings row that asked for it. */
let manualCheckActive = false;
export function isManualCheckActive() {
  return manualCheckActive;
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

/**
 * Asks the service worker to check for an update now and reports what it
 * found. `now` and the poll budget are injectable for tests. Never throws:
 * every failure is reported as a status.
 */
export async function checkForUpdate(
  h: UpdateHandles = handles,
  opts: { pollMs?: number; stepMs?: number } = {},
): Promise<UpdateCheckResult> {
  const { pollMs = 4000, stepMs = 150 } = opts;
  const reg = h.registration;
  if (!reg || typeof reg.update !== 'function') return { status: 'unsupported' };
  if (reg.waiting) return { status: 'ready' };
  manualCheckActive = true;
  try {
    await reg.update();
  } catch {
    manualCheckActive = false;
    return { status: 'offline' };
  }
  const deadline = Date.now() + pollMs;
  let status: UpdateCheckStatus = 'up-to-date';
  for (;;) {
    if (reg.waiting) {
      status = 'ready';
      break;
    }
    if (reg.installing) status = 'available';
    if (Date.now() >= deadline) break;
    await sleep(stepMs);
  }
  manualCheckActive = false;
  return { status };
}

/** Applies a waiting update by asking the worker to skip waiting and
 * reloading the page. Only meaningful after a 'ready' check. */
export function applyUpdate(h: UpdateHandles = handles) {
  return h.applyUpdate();
}

/** Renders the plain-language line a Settings row shows for a result. */
export function updateStatusText(status: UpdateCheckStatus): string {
  switch (status) {
    case 'ready':
      return 'Update ready — apply it to restart with the new version.';
    case 'available':
      return 'Update found — still downloading. Check again shortly.';
    case 'up-to-date':
      return 'You\u2019re up to date.';
    case 'offline':
      return 'Couldn\u2019t check — you appear to be offline.';
    case 'unsupported':
      return 'App updates aren\u2019t available in this browser.';
  }
}

// ---------- hook for the Settings row ----------

export type UpdateRowState =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'done'; status: UpdateCheckStatus; at: number };

export function useUpdateCheck() {
  const [state, setState] = useState<UpdateRowState>({ phase: 'idle' });
  useEffect(() => {
    // A waiting worker found earlier (e.g. the automatic prompt) is
    // still ready to apply when Settings opens.
    if (handles.registration?.waiting) setState({ phase: 'done', status: 'ready', at: Date.now() });
  }, []);
  const run = async () => {
    setState({ phase: 'checking' });
    const r = await checkForUpdate();
    setState({ phase: 'done', status: r.status, at: Date.now() });
  };
  return [state, run] as const;
}
