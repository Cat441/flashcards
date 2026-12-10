import { useState } from 'preact/hooks';
import { col, navigate, openAddCard, useCol } from './state';
import { useSyncStatus } from './sync';
import { Icon, NavBar } from './components';
import { DeckPromptSheet } from './sheets';
import type { DeckNode } from '../core/collection';
import { deckColor, deckProgress, dueOfCounts, goalPercent, studiedToday } from './deckUtil';

// Redesign PR 2 — Decks screen (spec sections 2, 10, 12).
//
// The summary, the grouped deck rows and the "+ New deck" button follow the
// approved mockup. Counts are labelled with coloured dots everywhere (#112:
// blue = new, orange = learning, green = review). Empty decks stay in the
// list with "No cards yet" and an "Add cards" pill (#114). The storage note
// stays a single in-flow line below the list (#107, #108); there is no
// banner. The old deck menu (14 entries) and the old Decks "+" create-deck
// menu are gone: the menu lives on the deck detail screen now, and creating
// a card is the navbar's nav-add from PR 1.

function DotCount({ n, kind, label }: { n: number; kind: 'new' | 'learn' | 'review'; label: string }) {
  return (
    <span class="dot-count">
      <i class={`dot-${kind}`} />
      {n} {label}
    </span>
  );
}

function RowCounts({ node }: { node: DeckNode }) {
  const c = node.counts;
  if (node.total === 0) return <span>No cards yet</span>;
  const parts = [];
  if (c.new > 0) parts.push(<DotCount n={c.new} kind="new" label="new" />);
  if (c.learn > 0) parts.push(<DotCount n={c.learn} kind="learn" label="learning" />);
  if (c.review > 0) parts.push(<DotCount n={c.review} kind="review" label="review" />);
  if (!parts.length) return <span>All caught up</span>;
  return <>{parts}</>;
}

function DeckRows({ nodes, depth }: { nodes: DeckNode[]; depth: number }) {
  return (
    <>
      {nodes.map((n) => {
        const due = dueOfCounts(n.counts);
        const hasKids = n.children.length > 0;
        const collapsed = n.deck.collapsed;
        const empty = n.total === 0;
        const progress = deckProgress(n.deck.id, due);
        // Separator lines up with the start of the deck name: row padding +
        // tile + gap, plus the twisty and the nesting indent when present.
        const sep = 74 + depth * 18 + (hasKids ? 42 : 0);
        return (
          <>
            <div
              class={`deck-row${hasKids ? ' has-twisty' : ''}`}
              role="button"
              tabIndex={0}
              aria-label={`${n.label}, ${empty ? 'no cards yet' : `${due} due`}`}
              style={`--sep:${sep}px;--pad:${16 + depth * 18}px`}
              onClick={(e) => {
                // The twisty and the Study button are real buttons inside
                // the row; their own handlers run, the row does not navigate.
                if ((e.target as HTMLElement).closest('button')) return;
                navigate(`deck/${n.deck.id}`);
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  navigate(`deck/${n.deck.id}`);
                }
              }}
            >
              {hasKids && (
                <button
                  class={`twisty ${collapsed ? '' : 'open'}`}
                  aria-label={collapsed ? `Expand ${n.label}` : `Collapse ${n.label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    col.setDeckCollapsed(n.deck.id, !collapsed);
                  }}
                >
                  <Icon name="chevron" />
                </button>
              )}
              <span class="deck-tile" style={`background:${deckColor(n.deck)}`}>
                {n.label.charAt(0)}
              </span>
              <span class="deck-meta">
                <span class="deck-name">{n.label}</span>
                <span class="deck-sub">
                  <RowCounts node={n} />
                </span>
              </span>
              {empty ? (
                <span class="due-pill zero">{n.deck.dyn ? 'Empty' : 'Add cards'}</span>
              ) : (
                <span class={`due-pill${due === 0 ? ' zero' : ''}`}>{due} due</span>
              )}
              <span class="chev">
                <Icon name="chevron" />
              </span>
              <span class="deck-progress">
                <i style={`width:${progress}%;background:${deckColor(n.deck)}`} />
              </span>
              <button
                class="deck-study"
                disabled={empty ? !!n.deck.dyn : due === 0}
                onClick={(e) => {
                  e.stopPropagation();
                  if (empty) navigate(`add?deck=${n.deck.id}`);
                  else navigate(`study/${n.deck.id}`);
                }}
              >
                {empty ? (
                  n.deck.dyn ? (
                    'No cards'
                  ) : (
                    'Add cards'
                  )
                ) : (
                  <>
                    <Icon name="play" />
                    Study {due} due
                  </>
                )}
              </button>
            </div>
            {!collapsed && hasKids && <DeckRows nodes={n.children} depth={depth + 1} />}
          </>
        );
      })}
    </>
  );
}

export function DeckList() {
  useCol();
  const sync = useSyncStatus();
  const [deckPrompt, setDeckPrompt] = useState(false);
  const tree = col.deckTree();
  const empty = col.cards.size === 0;
  // Roots aggregate their subdecks, so summing roots counts every card
  // once. Filtered decks are excluded, as in the tab badge.
  let totalDue = 0;
  const sums = { new: 0, learn: 0, review: 0 };
  let best: DeckNode | undefined;
  let bestDue = -1;
  for (const n of tree) {
    if (n.deck.dyn) continue;
    const due = dueOfCounts(n.counts);
    totalDue += due;
    sums.new += n.counts.new;
    sums.learn += n.counts.learn;
    sums.review += n.counts.review;
    if (due > bestDue) {
      bestDue = due;
      best = n;
    }
  }
  const studied = studiedToday();
  const pct = goalPercent(studied, totalDue);
  const dateLine = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

  return (
    <div class="screen">
      <NavBar title="Decks" />
      <div class="content decks">
        <div class="large-head">
          <p class="date-line">{dateLine}</p>
          <h2>Decks</h2>
        </div>
        <div class="summary">
          <div class="summary-top">
            <div>
              <div class="due-num">{totalDue}</div>
              <div class="due-label">cards due today</div>
              <div class="due-break">
                <DotCount n={sums.new} kind="new" label="new" />
                <DotCount n={sums.learn} kind="learn" label="learning" />
                <DotCount n={sums.review} kind="review" label="review" />
              </div>
            </div>
            <div class="ring-wrap" role="img" aria-label={`Daily goal, ${pct} percent complete`}>
              <svg width="78" height="78" viewBox="0 0 84 84" aria-hidden="true">
                <circle class="ring-bg" cx="42" cy="42" r="36" fill="none" stroke-width="9" />
                <circle
                  class="ring-fg"
                  cx="42"
                  cy="42"
                  r="36"
                  fill="none"
                  stroke-width="9"
                  stroke-dasharray="226.2"
                  stroke-dashoffset={226.2 * (1 - pct / 100)}
                />
              </svg>
              <div class="ring-center">
                <b>{pct}%</b>
                <span>daily goal</span>
              </div>
            </div>
          </div>
          <button
            class="primary-btn"
            disabled={totalDue === 0}
            onClick={() => {
              if (best && bestDue > 0) navigate(`study/${best.deck.id}`);
            }}
          >
            <Icon name="play" />
            {totalDue === 0 ? 'All caught up' : 'Study now'}
          </button>
        </div>

        <div class="section-head">
          <h3>Your decks</h3>
          <button onClick={() => setDeckPrompt(true)}>
            <Icon name="add" />
            New deck
          </button>
        </div>
        <div class="group deck-list">
          <DeckRows nodes={tree} depth={0} />
        </div>

        {empty && (
          <div class="no-cards">
            <div class="row-actions" style="justify-content:center">
              <button class="btn primary" onClick={() => navigate('import')}>
                Import
              </button>
              <button class="btn" onClick={() => openAddCard()}>
                Add a note
              </button>
            </div>
            <p class="hint-text" style="text-align:center">
              Looking for a deck? <a href="#/import">Get a free Spanish starter deck</a>
            </p>
          </div>
        )}

        {/* Storage note, said once, in flow below the list. Never an overlay
            banner: the old banner covered the study navbar (#107), and the
            warning was repeated in three places (#108). */}
        <p class="storage-note">
          <Icon name="info" />
          <span>Your cards are stored on this device. Back up from Settings so a cleared browser can't take them.</span>
        </p>
        {/* Quota note, same in-flow pattern: the transport stops syncing
            on quota exhaustion (§13) and the Settings sync row shows the
            state, but a user on the deck list would otherwise never see
            it. Said once, here only. */}
        {sync.state === 'quota' && (
          <p class="storage-note">
            <Icon name="info" />
            <span>
              Sync is paused: the shared free quota is used up for today. Your reviews are saved on this device and
              will sync tomorrow.
            </span>
          </p>
        )}
      </div>
      {deckPrompt && <DeckPromptSheet mode="new" onClose={() => setDeckPrompt(false)} />}
    </div>
  );
}
