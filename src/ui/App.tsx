import { useCallback, useEffect, useState } from 'preact/hooks';
import { useRoute, useToast, applyTheme, col, navigate, toast, useSession, useStorageStatus } from './state';
import { Icon } from './components';
import { AuthScreen } from './Auth';
import { DeckList } from './DeckList';
import { Study } from './Study';
import { Browse, SearchHelp } from './Browse';
import { AddScreen, EditScreen } from './Editor';
import { ImportScreen } from './Import';
import { SettingsScreen, ShortcutsHelp } from './Settings';
import { DeckOptions, Presets } from './DeckOptions';
import { CustomStudy, FilteredDeckEditor } from './Filtered';
import { NotetypeEditor, NotetypesScreen, TagsScreen } from './Manage';
import { CardInfo } from './CardInfo';
import { Stats } from './Stats';

const TABS = [
  { path: '', icon: 'decks', label: 'Decks' },
  { path: 'add', icon: 'add', label: 'Add' },
  { path: 'browse', icon: 'browse', label: 'Browse' },
  { path: 'stats', icon: 'stats', label: 'Stats' },
  { path: 'settings', icon: 'settings', label: 'Settings' },
];

export function App() {
  const route = useRoute();
  const snap = useSession();
  const [toastState, closeToast] = useToast();
  const { status: storageStatus, dismissed: storageDismissed, dismiss: dismissStorage } = useStorageStatus();
  const [head, a, b] = route.path;
  // While signed out (Firebase configured, no account) the app shows only
  // the sign-in screen: no deck UI, so the previous account's data can
  // never leak into view (issue #33).
  const inCollection = snap.status === 'local' || snap.status === 'signed-in';
  // Bumped to replay the guided tour from Settings; Study starts it when
  // it mounts (or is already showing the deck).
  const [tourNonce, setTourNonce] = useState(0);
  const consumeTour = useCallback(() => setTourNonce(0), []);
  const [tourActive, setTourActive] = useState(false);
  const replayTutorial = () => {
    const deck = col.sortedDecks().find((d) => {
      const c = col.counts(d.id);
      return c.new + c.learn + c.review > 0;
    });
    if (!deck) {
      toast('Add or import a deck first, then open it to take the tour.');
      return;
    }
    setTourNonce((n) => n + 1);
    navigate(`study/${deck.id}`);
  };

  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const on = () => applyTheme();
    mq.addEventListener('change', on);
    // Day rollover while the app stays open.
    const t = setInterval(() => col.checkDayRollover(), 60_000);
    return () => {
      mq.removeEventListener('change', on);
      clearInterval(t);
    };
  }, []);

  let screen;
  switch (head ?? '') {
    case '':
      screen = <DeckList />;
      break;
    case 'study':
      screen = <Study key={a} deckId={Number(a)} tourNonce={tourNonce} onTourConsumed={consumeTour} onTourActiveChange={setTourActive} />;
      break;
    case 'browse':
      screen = <Browse />;
      break;
    case 'add':
      screen = <AddScreen deckId={route.query.get('deck') ? Number(route.query.get('deck')) : undefined} />;
      break;
    case 'edit':
      screen = <EditScreen key={a} noteId={Number(a)} />;
      break;
    case 'info':
      screen = <CardInfo cardId={Number(a)} />;
      break;
    case 'stats':
      screen = <Stats />;
      break;
    case 'settings':
      screen = <SettingsScreen onShowTutorial={replayTutorial} />;
      break;
    case 'import':
      screen = <ImportScreen />;
      break;
    case 'options':
      screen = <DeckOptions key={a} deckId={Number(a)} />;
      break;
    case 'presets':
      screen = <Presets />;
      break;
    case 'filtered':
      screen = <FilteredDeckEditor key={a} deckId={a === 'new' ? undefined : Number(a)} />;
      break;
    case 'custom-study':
      screen = <CustomStudy deckId={Number(a)} />;
      break;
    case 'tags':
      screen = <TagsScreen />;
      break;
    case 'notetypes':
      screen = <NotetypesScreen />;
      break;
    case 'notetype':
      screen = <NotetypeEditor id={Number(a)} />;
      break;
    case 'help':
      screen = a === 'shortcuts' ? <ShortcutsHelp /> : <SearchHelp />;
      break;
    default:
      screen = <DeckList />;
  }
  void b;
  // The switch above builds (but does not mount) the deck UI vnode; the
  // session gate below replaces it before render when there is no open
  // collection, so no deck UI ever appears while signed out.
  if (snap.status === 'loading') {
    screen = (
      <div class="empty-state">
        <h2>Loading…</h2>
      </div>
    );
  } else if (!inCollection) {
    screen = <AuthScreen />;
  }

  const isIOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone =
    matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const showStorageWarning = inCollection && storageStatus && (!storageStatus.persisted || (isIOS && !isStandalone));
  // The banner sits above the fixed study screen and covers its navbar
  // (Done, counts, undo), which the guided tour points at; it waits while
  // the tour is running and returns when the tour ends.
  const showBanner = showStorageWarning && !(head === 'study' && tourActive);
  const hideTabs = !inCollection || head === 'study' || head === 'add' || head === 'edit';
  return (
    <>
      {storageStatus && showBanner && !storageDismissed && (
        <div class="storage-banner" role="alert">
          <span>
            {!storageStatus.persisted && <>This browser has not granted persistent storage, so it may evict local data under storage pressure. </>}
            {isIOS && !isStandalone && <>Safari can also remove website data after seven days without site interaction. Install the Home Screen app before importing cards; its storage is separate from Safari tabs, so export a backup before switching. </>}
            Export backups regularly.{' '}
            <a href="https://github.com/stevenfarless/flashcards/blob/main/docs/ios-storage.md" target="_blank" rel="noreferrer">iPhone storage guide</a>.
          </span>
          <button aria-label="Dismiss" onClick={dismissStorage}>
            ✕
          </button>
        </div>
      )}
      {screen}
      {!hideTabs && (
        <nav class="tabbar" aria-label="Main">
          <div class="tabbar-inner">
            {TABS.map((t) => (
              <a href={`#/${t.path}`} class={(head ?? '') === t.path ? 'active' : ''}>
                <Icon name={t.icon} />
                {t.label}
              </a>
            ))}
          </div>
        </nav>
      )}
      {toastState && (
        <div class="toast" role="status">
          <span>{toastState.msg}</span>
          {toastState.action && (
            <button
              onClick={() => {
                toastState.action!.run();
                closeToast();
              }}
            >
              {toastState.action.label}
            </button>
          )}
        </div>
      )}
    </>
  );
}
