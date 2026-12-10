import { useCallback, useEffect, useState } from 'preact/hooks';
import { useRoute, useToast, applyTheme, col, navigate, toast, useAddCardSheet, useCol, useSession } from './state';
import { Icon } from './components';
import { AuthScreen } from './Auth';
import { DeckList } from './DeckList';
import { DeckDetail } from './DeckDetail';
import { deckColor } from './deckUtil';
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
import { CardSheet } from './sheets';

const TABS = [
  { path: '', icon: 'decks', label: 'Decks' },
  { path: 'browse', icon: 'browse', label: 'Browse' },
  { path: 'stats', icon: 'stats', label: 'Stats' },
  { path: 'settings', icon: 'settings', label: 'Settings' },
];

// Deck colours live in deckUtil now (shared with the deck tiles).

/** Total cards due today across all real decks (filtered decks excluded).
 * Roots aggregate their subdecks, so summing roots counts every card once:
 * summing every deck double-counted nested decks (a parent's counts
 * already include its children). */
function totalDue(): number {
  let n = 0;
  for (const node of col.deckTree()) {
    if (node.deck.dyn) continue;
    n += node.counts.new + node.counts.learn + node.counts.review;
  }
  return n;
}

/** Opens Browse and puts the cursor in its search field. */
function focusBrowseSearch() {
  navigate('browse');
  setTimeout(() => document.getElementById('browse-search')?.focus(), 60);
}

function Sidebar({ head, due }: { head: string | undefined; due: number }) {
  const roots = col.deckTree();
  // The search shortcut is Cmd+K on Mac, Ctrl+K everywhere else.
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '');
  return (
    <aside class="sidebar" aria-label="Sidebar">
      <div class="side-brand">
        <span class="brand-tile">
          <Icon name="decks" />
        </span>
        <b>Flashcards</b>
      </div>
      <button class="side-search" onClick={focusBrowseSearch}>
        <Icon name="browse" />
        Search cards
        <kbd>{isMac ? '⌘K' : 'Ctrl+K'}</kbd>
      </button>
      <nav class="side-nav" aria-label="Sections">
        {TABS.map((t) => (
          <a
            href={`#/${t.path}`}
            class="side-item"
            aria-current={(head ?? '') === t.path || (head === 'deck' && t.path === '') ? 'page' : undefined}
          >
            <Icon name={t.icon} />
            {t.label}
            {t.path === '' && due > 0 && <span class="side-badge">{due}</span>}
          </a>
        ))}
      </nav>
      {roots.length > 0 && (
        <>
          <div class="side-label">Your decks</div>
          <div class="side-nav">
            {roots.map((n) => {
              const d = n.counts.new + n.counts.learn + n.counts.review;
              return (
                <button class="side-deck" onClick={() => navigate(`deck/${n.deck.id}`)}>
                  <i style={`background:${deckColor(n.deck)}`} />
                  <span>{n.label}</span>
                  {d > 0 && <b>{d}</b>}
                </button>
              );
            })}
          </div>
        </>
      )}
      <div class="side-foot">
        <div class="sync-card">
          <Icon name="check" />
          <div>
            <b>On this device</b>
            {/* The mockup says "Backed up / Last backup today", but the app
                does not track a last-backup time, so the card states only
                what is true: cards live here, back up from Settings. */}
            <span>Your cards live on this device. Back up from Settings.</span>
          </div>
        </div>
      </div>
    </aside>
  );
}

export function App() {
  const route = useRoute();
  const snap = useSession();
  useCol();
  const [toastState, closeToast] = useToast();
  const [addCard, closeAddCard] = useAddCardSheet();
  const [head, a, b] = route.path;
  // While signed out (Firebase configured, no account) the app shows only
  // the sign-in screen: no deck UI, so the previous account's data can
  // never leak into view (issue #33).
  const inCollection = snap.status === 'local' || snap.status === 'signed-in';
  // Bumped to replay the guided tour from Settings; Study starts it when
  // it mounts (or is already showing the deck).
  const [tourNonce, setTourNonce] = useState(0);
  const consumeTour = useCallback(() => setTourNonce(0), []);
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        // Never hijack the shortcut while typing: Cmd/Ctrl+K in the editor
        // would navigate to Browse and abandon unsaved card text.
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
        e.preventDefault();
        focusBrowseSearch();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  let screen;
  switch (head ?? '') {
    case '':
      screen = <DeckList />;
      break;
    case 'deck':
      screen = <DeckDetail key={a} deckId={Number(a)} />;
      break;
    case 'study':
      screen = <Study key={a} deckId={Number(a)} tourNonce={tourNonce} onTourConsumed={consumeTour} />;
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

  const due = totalDue();
  const hideTabs = !inCollection || head === 'study' || head === 'add' || head === 'edit';
  return (
    <div class="app">
      {inCollection && <Sidebar head={head} due={due} />}
      <div class="main">
        {screen}
        {!hideTabs && (
          <nav class="tabbar" aria-label="Main">
            <div class="tabbar-inner">
              {TABS.map((t) => (
                <a
                  href={`#/${t.path}`}
                  class={(head ?? '') === t.path || (head === 'deck' && t.path === '') ? 'active' : ''}
                  onClick={(e) => {
                    const el = e.currentTarget;
                    el.classList.remove('pop');
                    void el.offsetWidth;
                    el.classList.add('pop');
                    el.addEventListener('animationend', () => el.classList.remove('pop'), { once: true });
                  }}
                >
                  <Icon name={t.icon} />
                  {t.label}
                  {t.path === '' && due > 0 && <span class="tab-badge">{due}</span>}
                </a>
              ))}
            </div>
          </nav>
        )}
        {toastState && (
          <div class="toast" role="status">
            {toastState.icon === 'check' && (
              <span class="toast-check">
                <Icon name="check" size={19} />
              </span>
            )}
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
        {addCard && <CardSheet deckId={addCard.deckId} onClose={closeAddCard} />}
      </div>
    </div>
  );
}
