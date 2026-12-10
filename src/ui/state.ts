import { useEffect, useState, useReducer } from 'preact/hooks';
import type { Collection } from '../core/collection';
import { checkStorageStatus, type StorageStatus } from '../core/storage';
import { col, session, type SessionSnapshot } from './session';

/**
 * The current account's collection. This is a live binding owned by the
 * account session (src/ui/session.ts): sign-in/out reassigns it, and every
 * importer here sees the new collection. Never cache it in module state.
 */
export { col };

/** Re-renders the component whenever the collection changes or is replaced by a sign-in/out. */
export function useCol(): Collection {
  const [, force] = useReducer((x: number, _: void) => x + 1, 0);
  useEffect(() => {
    let offCol = col.subscribe(() => force());
    const offSession = session.onChange(() => {
      offCol();
      offCol = col.subscribe(() => force());
      force();
    });
    return () => {
      offCol();
      offSession();
    };
  }, []);
  return col;
}

/** Re-renders when the account session changes (sign-in, sign-out, local mode). */
export function useSession(): SessionSnapshot {
  const [snap, setSnap] = useState(session.snapshot);
  useEffect(() => session.onChange(() => setSnap(session.snapshot)), []);
  return snap;
}

// ---------- routing (hash based) ----------

export interface Route {
  path: string[];
  query: URLSearchParams;
}

function parseHash(): Route {
  const raw = location.hash.replace(/^#\/?/, '');
  const [p, q = ''] = raw.split('?');
  return { path: p.split('/').filter(Boolean).map(decodeURIComponent), query: new URLSearchParams(q) };
}

export function useRoute(): Route {
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const on = () => setRoute(parseHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

let depth = 0;

export function navigate(path: string, replace = false) {
  const url = '#/' + path.replace(/^#?\/?/, '');
  if (replace) {
    history.replaceState(null, '', url);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    depth++;
    location.hash = url;
  }
}

/** Goes back within the app, or to `fallback` when there is no in-app history. */
export function back(fallback = '') {
  if (depth > 0) {
    depth--;
    history.back();
  } else navigate(fallback, true);
}

// ---------- toasts ----------

// Toasts auto-hide after 3.2s, or 5.2s when they carry an action (redesign
// spec section 9). The toast sits at bottom 112px on phone, 34px on
// desktop (see .toast in styles.css).
export interface ToastAction {
  label: string;
  run: () => void;
}

export interface ToastOptions {
  /** A green check mark, for confirmations like "Card added". */
  icon?: 'check';
}

type ToastListener = (msg: string | null, action?: ToastAction, opts?: ToastOptions) => void;
const toastListeners = new Set<ToastListener>();
let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function toast(msg: string, action?: ToastAction, opts?: ToastOptions) {
  for (const l of toastListeners) l(msg, action, opts);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastListeners.forEach((l) => l(null)), action ? 5200 : 3200);
}

export function useToast() {
  const [state, setState] = useState<{ msg: string; action?: ToastAction; icon?: 'check' } | null>(null);
  useEffect(() => {
    const l: ToastListener = (msg, action, opts) => setState(msg ? { msg, action, icon: opts?.icon } : null);
    toastListeners.add(l);
    return () => void toastListeners.delete(l);
  }, []);
  return [state, () => setState(null)] as const;
}

// ---------- add-card sheet ----------

// The Add/Edit card sheet (redesign spec section 9) opens as an overlay
// from the navbar's nav-add, the deck detail "Add card" button and the
// empty-decks "Add a note" button, none of which own the screen they sit
// on. App renders the sheet from this bus, like the toast above.
export interface AddCardSheetState {
  /** Deck the new card goes to; undefined means the current deck. */
  deckId?: number;
}

type AddCardListener = (state: AddCardSheetState | null) => void;
const addCardListeners = new Set<AddCardListener>();

export function openAddCard(deckId?: number) {
  for (const l of addCardListeners) l({ deckId });
}

export function closeAddCard() {
  for (const l of addCardListeners) l(null);
}

export function useAddCardSheet() {
  const [state, setState] = useState<AddCardSheetState | null>(null);
  useEffect(() => {
    const l: AddCardListener = (s) => setState(s);
    addCardListeners.add(l);
    return () => void addCardListeners.delete(l);
  }, []);
  return [state, closeAddCard] as const;
}

// ---------- storage durability ----------

let storageStatus: StorageStatus | null = null;
let storageWarningDismissed = false;
const storageListeners = new Set<() => void>();

function notifyStorage() {
  for (const l of storageListeners) l();
}

/** Last known persistent-storage status (null until first checked). */
export function getStorageStatus(): StorageStatus | null {
  return storageStatus;
}

/** Re-renders when the storage status changes; also exposes the banner dismiss. */
export function useStorageStatus() {
  const [, force] = useReducer((x: number, _: void) => x + 1, 0);
  useEffect(() => {
    const l = () => force();
    storageListeners.add(l);
    return () => void storageListeners.delete(l);
  }, []);
  return { status: storageStatus, dismissed: storageWarningDismissed, dismiss: dismissStorageWarning };
}

export function dismissStorageWarning() {
  storageWarningDismissed = true;
  notifyStorage();
}

/** Asks the browser whether storage is persistent and how much is used. Never throws. */
export async function refreshStorageStatus(): Promise<StorageStatus> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  const next = await checkStorageStatus(storage);
  storageStatus = next;
  notifyStorage();
  return next;
}

// ---------- theme ----------

export function applyTheme() {
  const s = col.settings;
  const dark = s.theme === 'dark' || (s.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.setProperty('--card-scale', String(s.fontScale));
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#000000' : '#f2f2f7');
}

export function isDark() {
  return document.documentElement.dataset.theme === 'dark';
}

export function downloadFile(name: string, data: BlobPart, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
