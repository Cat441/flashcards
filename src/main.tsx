import { render } from 'preact';
import { registerSW } from 'virtual:pwa-register';
import './styles.css';
import { App } from './ui/App';
import { applyTheme, col, navigate, refreshStorageStatus, toast } from './ui/state';
import { flushErrorMessage } from './core/storage';
import { initSession, session } from './ui/session';
import { startServerSync, stopServerSync } from './ui/sync';
import { isManualCheckActive, setUpdateHandles } from './ui/swUpdate';

async function start() {
  const root = document.getElementById('app')!;
  try {
    // Opens the restored account's collection, the local-only collection,
    // or the sign-in screen (issue #33). Replaces the old bare col.load().
    await initSession();
  } catch (e) {
    root.innerHTML = `<div class="empty-state"><h2>Could not open storage</h2><p>${String(e)}</p></div>`;
    return;
  }
  applyTheme();
  render(<App />, root);
  // Prompt before activating an update so an in-progress study session is not
  // interrupted. The app shell is precached, so navigation falls back to the
  // local index.html when the device is offline.
  let updateSW: (reloadPage?: boolean) => Promise<void> = async () => {};
  updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      // A manual "Check for updates" reports in its own Settings row;
      // don't also toast over it.
      if (isManualCheckActive()) return;
      toast('A new version is ready.', { label: 'Update', run: () => void updateSW(true) });
    },
    onOfflineReady() {
      toast('The app is ready to use offline.');
    },
    onRegisteredSW(_url, registration) {
      setUpdateHandles({ registration: registration ?? null, applyUpdate: () => void updateSW(true) });
    },
  });
  // A failed flush keeps its data queued for retry (see Collection.flush),
  // but the user must hear about it: surface it here instead of letting it
  // fail silently or as an unhandled rejection. Re-attached on every
  // account switch, since the collection (and its listeners) is replaced.
  const attachFlushErrorHandler = () => {
    col.onFlushError((err) => {
      // Keep the toast concise, but retain the underlying IndexedDB exception
      // in the browser console so storage failures can be diagnosed accurately.
      console.error('[Flashcards] IndexedDB flush failed; changes remain queued for retry.', err);
      toast(flushErrorMessage(err), { label: 'Settings', run: () => navigate('settings') });
    });
  };
  attachFlushErrorHandler();
  session.onChange(() => {
    attachFlushErrorHandler();
    stopServerSync();
    if (session.status === 'local' || session.status === 'signed-in') void startServerSync();
  });
  // Flush pending writes when the page is hidden (e.g. app switched on iOS).
  // Failures are reported via onFlushError above; swallow the rejection so
  // these fire-and-forget paths never produce an unhandled rejection.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void col.flush().catch(() => {});
  });
  window.addEventListener('pagehide', () => void col.flush().catch(() => {}));
  // Persistent storage can reduce automatic eviction under storage
  // pressure. Safari's seven-day inactivity cleanup is a separate policy;
  // iPhone users should install and use the Home Screen web app.
  void refreshStorageStatus();
  if (session.status === 'local' || session.status === 'signed-in') void startServerSync();
}

void start();
