import { useState } from 'preact/hooks';
import { back, col, downloadFile, navigate, toast, useCol } from './state';
import { Icon, NavBar, Sheet, confirm, prompt } from './components';
import type { Card } from '../core/types';
import { DEFAULT_DECK_ID } from '../core/collection';
import { renderCard, stripHtml } from '../core/template';
import { makeBackup } from '../importers/backup';
import { deckColor, dueOfCounts, findDeckNode, retentionForDeck } from './deckUtil';

// Redesign PR 2 — deck detail screen and deck menu sheet (spec sections 4,
// 9, 12). The hero, stat trio and actions follow the approved mockup; the
// retention and the "Up next" list come from real review data.
//
// The menu has exactly five actions (#113): Study, Browse cards, Rename,
// Export deck, and Delete deck in red, separated. The old 14-entry menu is
// gone. Two deliberate deviations from the spec are documented here and in
// the PR body:
//  - Delete keeps its confirm step and has no Undo toast. Deck deletion is
//    final by design (collection.deleteDeck runs undoable:false: card
//    deletion cannot be restored from the sync event log), so an Undo
//    button could not restore the deck — the old menu's Undo actually
//    undid whatever unrelated action was on top of the undo stack. The
//    confirm names the card count and the Default-deck consequence.
//  - The detail back button reads "‹ Decks" via the NavBar's left slot;
//    the navbar title is the deck name.
//  - Filtered decks get Edit and Empty controls on the detail view itself
//    (not in the menu, which stays at exactly five actions). Those two
//    actions only apply to filtered decks, and the old 14-entry menu was
//    their only entry point; without the row here they would be
//    unreachable. Hidden in Simple mode, as the old menu hid them.

const QUEUE_LABEL = { new: 'New', learn: 'Learning', review: 'Review' } as const;

function UpNextRow({ card, queue }: { card: Card; queue: 'new' | 'learn' | 'review' }) {
  const note = col.notes.get(card.noteId);
  const nt = note && col.notetypes.get(note.notetypeId);
  if (!note || !nt) return null;
  const q = stripHtml(renderCard(nt, note.fields, card.ord, { tags: note.tags, deck: '' }).question)
    .replace(/\s+/g, ' ')
    .trim();
  const a = stripHtml(note.fields[1] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
  return (
    <div class="up-next-row">
      <span class="texts">
        <span class="front">{q || '(empty)'}</span>
        {a && <span class="back">{a}</span>}
      </span>
      <span class={`status-pill ${queue}`}>{QUEUE_LABEL[queue]}</span>
    </div>
  );
}

function DeckMenuSheet({ deckId, total, due, onClose }: { deckId: number; total: number; due: number; onClose: () => void }) {
  const d = col.decks.get(deckId)!;
  const safeName = d.name.replace(/[^\w.-]+/g, '_');

  const run = (fn: () => void | Promise<void>) => {
    onClose();
    void fn();
  };

  return (
    <Sheet onClose={onClose} label={d.name} class="deck-sheet">
      <div class="grabber" />
      <div class="sheet-title-block">
        <h3>{d.name}</h3>
        <p>
          {total} card{total === 1 ? '' : 's'} · {due} due today
        </p>
      </div>
      <div class="action-group">
        <button class="action-row" onClick={() => run(() => navigate(`study/${d.id}`))}>
          <Icon name="play" />
          Study
        </button>
        <button
          class="action-row"
          onClick={() => run(() => navigate(`browse?q=${encodeURIComponent(`deck:"${d.name}"`)}`))}
        >
          <Icon name="list" />
          Browse cards
        </button>
        <button
          class="action-row"
          onClick={() =>
            run(async () => {
              const name = await prompt('Rename deck', d.name, {
                message: 'Use :: to nest decks, e.g. Parent::Child',
                ok: 'Rename',
              });
              if (!name) return;
              try {
                col.renameDeck(d.id, name);
              } catch (e) {
                toast((e as Error).message);
              }
            })
          }
        >
          <Icon name="edit" />
          Rename
        </button>
        <button
          class="action-row"
          onClick={() =>
            run(async () => {
              const ids = new Set(col.deckAndChildren(d.id).map((x) => x.id));
              const b = await makeBackup(col, { deckIds: ids });
              downloadFile(`${safeName}-deck.json`, JSON.stringify(b), 'application/json');
              toast(`${d.name} exported`);
            })
          }
        >
          <Icon name="share" />
          Export deck
        </button>
      </div>
      <div class="action-gap" />
      <div class="action-group">
        <button
          class="action-row danger"
          onClick={() =>
            run(async () => {
              const msg = d.dyn
                ? 'Cards will return to their original decks.'
                : d.id === DEFAULT_DECK_ID
                  ? `This clears this deck and its subdecks, including ${total} card${total === 1 ? '' : 's'}. The default deck will remain available as “Default”.`
                  : `This deletes the deck and its ${total} card${total === 1 ? '' : 's'}.`;
              if (await confirm(`Delete “${d.name}”?`, msg, 'Delete', true)) {
                col.deleteDeck(d.id);
                toast('Deck deleted');
                navigate('', true);
              }
            })
          }
        >
          <Icon name="trash" />
          Delete deck
        </button>
      </div>
      <div class="action-gap" />
      <button class="secondary-btn" onClick={onClose}>
        Cancel
      </button>
    </Sheet>
  );
}

export function DeckDetail({ deckId }: { deckId: number }) {
  useCol();
  const [menuOpen, setMenuOpen] = useState(false);
  const node = findDeckNode(col.deckTree(), deckId);
  const deck = col.decks.get(deckId);

  if (!node || !deck) {
    return (
      <div class="screen">
        <NavBar title="Deck" backTo="" add={false} />
        <div class="content">
          <div class="empty-state">Deck not found.</div>
        </div>
      </div>
    );
  }

  const due = dueOfCounts(node.counts);
  const retention = retentionForDeck(deckId);
  const upNext = col.upNext(deckId, 4);
  const sub =
    node.total === 0
      ? 'No cards yet. Add your first one.'
      : `${node.total} card${node.total === 1 ? '' : 's'}${retention === undefined ? '' : ` · ${retention}% retention`}`;

  return (
    <div class="screen push-in">
      <NavBar
        title={deck.name}
        add={false}
        left={
          <button class="text-btn" onClick={() => back('')} aria-label="Back to decks">
            ‹ Decks
          </button>
        }
      />
      <div class="content decks">
        <div class="detail-wrap">
          <div class="detail-hero">
            <div class="deck-tile" style={`background:${deckColor(deck.id)}`}>
              {deck.name.charAt(0)}
            </div>
            <h2>{deck.name}</h2>
            <p>{sub}</p>
          </div>
          <div class="stat-trio">
            <div class="stat-box">
              <b>{node.counts.new}</b>
              <span>
                <i class="dot-new" />
                New
              </span>
            </div>
            <div class="stat-box">
              <b>{node.counts.learn}</b>
              <span>
                <i class="dot-learn" />
                Learning
              </span>
            </div>
            <div class="stat-box">
              <b>{node.counts.review}</b>
              <span>
                <i class="dot-review" />
                Review
              </span>
            </div>
          </div>
          <div class="detail-actions">
            <div class="study-row-flex">
              <button
                class="primary-btn"
                disabled={due === 0}
                onClick={() => navigate(`study/${deck.id}`)}
              >
                <Icon name="play" />
                {due === 0 ? 'All caught up' : 'Study now'}
              </button>
              <button class="menu-btn" aria-label="Deck options" onClick={() => setMenuOpen(true)}>
                <Icon name="more" />
              </button>
            </div>
            <div class="detail-row-actions">
              <button
                class="secondary-btn"
                onClick={() => navigate(`browse?q=${encodeURIComponent(`deck:"${deck.name}"`)}`)}
              >
                Browse cards
              </button>
              {!deck.dyn && (
                <button class="secondary-btn" onClick={() => navigate(`add?deck=${deck.id}`)}>
                  Add card
                </button>
              )}
            </div>
            {deck.dyn && !col.settings.simpleMode && (
              <div class="detail-row-actions filtered-actions">
                <button class="secondary-btn" onClick={() => navigate(`filtered/${deck.id}`)}>
                  Edit filtered deck
                </button>
                <button
                  class="secondary-btn"
                  onClick={() => {
                    col.emptyFiltered(deck.id);
                    toast('Filtered deck emptied');
                  }}
                >
                  Empty
                </button>
              </div>
            )}
          </div>
          <div class="section-head">
            <h3>Up next</h3>
          </div>
          <div class="group">
            {upNext.length ? (
              upNext.map(({ card, queue }) => <UpNextRow key={card.id} card={card} queue={queue} />)
            ) : (
              <div class="up-next-empty">
                <Icon name="decks" />
                <h4>Nothing here yet</h4>
                <p>Add a card and it will show up here.</p>
              </div>
            )}
          </div>
        </div>
      </div>
      {menuOpen && <DeckMenuSheet deckId={deck.id} total={node.total} due={due} onClose={() => setMenuOpen(false)} />}
    </div>
  );
}
