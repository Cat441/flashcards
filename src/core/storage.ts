/**
 * Storage durability helpers (Phase 1 item 5): quota detection, the
 * navigator.storage.persist() check, and usage formatting. These are pure
 * functions over an injected storage object so the logic is unit-testable
 * without a browser; the app wires the real navigator.storage in
 * src/ui/state.ts.
 */

export interface StorageEstimateLike {
  usage?: number;
  quota?: number;
}

export interface StorageManagerLike {
  persist?: () => Promise<boolean>;
  estimate?: () => Promise<StorageEstimateLike>;
}

export interface StorageStatus {
  /** True only when the browser granted persistent storage. */
  persisted: boolean;
  /** Bytes currently used by the origin, when the browser reports it. */
  usage?: number;
  /** Bytes available to the origin, when the browser reports it. */
  quota?: number;
}

/** True for an IndexedDB QuotaExceededError (a DOMException, or a plain Error carrying the name). */
export function isQuotaError(err: unknown): boolean {
  return (err as { name?: unknown } | null | undefined)?.name === 'QuotaExceededError';
}

/** User-facing message for a failed flush: quota gets actionable advice, other errors a generic line. */
export function flushErrorMessage(err: unknown): string {
  if (isQuotaError(err)) {
    return 'Storage is full — free device space or delete unused decks or media. Your changes are kept and will save once there is room.';
  }
  return 'Changes could not be saved. They are kept and will be retried.';
}

/**
 * Checks persistent-storage status and usage. A missing or throwing
 * persist() counts as not granted, never a crash; a missing or throwing
 * estimate() just leaves usage unknown.
 */
export async function checkStorageStatus(storage: StorageManagerLike | undefined): Promise<StorageStatus> {
  let persisted = false;
  try {
    persisted = (await storage?.persist?.()) ?? false;
  } catch {
    persisted = false;
  }
  let usage: number | undefined;
  let quota: number | undefined;
  try {
    const est = await storage?.estimate?.();
    if (typeof est?.usage === 'number') usage = est.usage;
    if (typeof est?.quota === 'number') quota = est.quota;
  } catch {
    // Usage is informational only; keep whatever persist() reported.
  }
  return { persisted, usage, quota };
}

/** Human-readable byte count, e.g. 1536 -> "1.5 KB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  const rounded = v >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
  return `${rounded} ${units[u]}`;
}
