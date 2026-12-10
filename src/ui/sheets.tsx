import { useState } from 'preact/hooks';
import { col, navigate, toast, useCol } from './state';
import { Sheet } from './components';
import { DEFAULT_DECK_ID, DEFAULT_CONFIG_ID } from '../core/collection';
import { NT_BASIC } from '../core/notetypes';
import { stripHtml, textToHtml } from '../core/template';
import { DECK_COLORS } from './deckUtil';
import type { Deck } from '../core/types';

// Redesign PR 4 — sheets (spec section 9). Phone bottom sheets, desktop
// centred modals (see .sheet in styles.css). The Add/Edit card sheet and
// the New deck / rename prompt sheet share the same chrome: Cancel +
// centred title + 64px spacer, field labels, card-background text fields,
// a primary button disabled until the form is valid.
//
// The card sheet is the quick path for Basic notes (Front/Back plain
// text). Anything else — other note types, tags, cloze, formatting —
// lives in the full editor (routes 'add'/'edit'), linked from the sheet
// as "More options" so no feature is lost. A Basic note whose fields
// already contain HTML formatting is also routed to the full editor by
// the caller, so the sheet never silently strips formatting.

function SheetHead(props: { title: string; onClose: () => void }) {
  return (
    <div class="sheet-head">
      <button class="sheet-cancel" onClick={props.onClose}>
        Cancel
      </button>
      <h3>{props.title}</h3>
      <span class="sheet-spacer" />
    </div>
  );
}

/** True when a note's fields are plain text the sheet can edit losslessly. */
export function isPlainBasicNote(noteId: number): boolean {
  const note = col.notes.get(noteId);
  if (!note || note.notetypeId !== NT_BASIC) return false;
  return note.fields.every((f) => !/<[a-z][^>]*>/i.test(f));
}

export function CardSheet(props: { noteId?: number; deckId?: number; onClose: () => void }) {
  useCol();
  const existing = props.noteId ? col.notes.get(props.noteId) : undefined;
  const decks = col.sortedDecks().filter((d) => !d.dyn);
  const current = col.settings.currentDeckId;
  // Deck defaults to the current deck (#116): the deck the user is in,
  // or the current deck setting, never the last-used deck.
  const defaultDeck =
    props.deckId ??
    (current && col.decks.has(current) && !col.decks.get(current)!.dyn ? current : DEFAULT_DECK_ID);
  const [deckId, setDeckId] = useState(
    col.decks.has(defaultDeck) && !col.decks.get(defaultDeck)!.dyn ? defaultDeck : DEFAULT_DECK_ID,
  );
  const [front, setFront] = useState(existing ? stripHtml(existing.fields[0] ?? '') : '');
  const [back, setBack] = useState(existing ? stripHtml(existing.fields[1] ?? '') : '');
  const valid = front.trim() !== '' && back.trim() !== '';

  if (existing && existing.notetypeId !== NT_BASIC) return null;

  const save = () => {
    if (!valid) return;
    try {
      if (existing) {
        col.updateNote({ ...existing, fields: [textToHtml(front.trim()), textToHtml(back.trim())] });
        toast('Saved', undefined, { icon: 'check' });
      } else {
        col.addNote(NT_BASIC, [textToHtml(front.trim()), textToHtml(back.trim())], [], deckId);
        const name = col.decks.get(deckId)?.name ?? 'Default';
        toast(`Card added to ${name}`, undefined, { icon: 'check' });
      }
      props.onClose();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <Sheet onClose={props.onClose} label={existing ? 'Edit card' : 'New card'} class="card-sheet">
      <SheetHead title={existing ? 'Edit card' : 'New card'} onClose={props.onClose} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label class="sheet-field-label" for="sheet-front">
          Front
        </label>
        <textarea
          id="sheet-front"
          class="text-field"
          rows={2}
          placeholder="Word or question"
          value={front}
          onInput={(e) => setFront((e.target as HTMLTextAreaElement).value)}
        />
        <label class="sheet-field-label" for="sheet-back">
          Back
        </label>
        <textarea
          id="sheet-back"
          class="text-field"
          rows={2}
          placeholder="Answer"
          value={back}
          onInput={(e) => setBack((e.target as HTMLTextAreaElement).value)}
        />
        {!existing && (
          <>
            <label class="sheet-field-label" for="sheet-deck">
              Deck
            </label>
            <select
              id="sheet-deck"
              class="text-field deck-select"
              aria-label="Deck"
              value={String(deckId)}
              onChange={(e) => setDeckId(Number((e.target as HTMLSelectElement).value))}
            >
              {decks.map((d) => (
                <option value={String(d.id)}>{d.name}</option>
              ))}
            </select>
          </>
        )}
        <button type="submit" class="primary-btn" disabled={!valid}>
          {existing ? 'Save changes' : 'Add card'}
        </button>
      </form>
      <button
        class="sheet-more"
        onClick={() => {
          props.onClose();
          if (existing) navigate(`edit/${existing.id}`);
          else navigate(`add?deck=${deckId}`);
        }}
      >
        More options — note type, tags, formatting
      </button>
    </Sheet>
  );
}

export function DeckPromptSheet(props: { mode: 'new' | 'rename'; deckId?: number; onClose: () => void }) {
  useCol();
  const deck: Deck | undefined = props.deckId ? col.decks.get(props.deckId) : undefined;
  const [name, setName] = useState(deck?.name ?? '');
  // Green is the default swatch (spec section 9).
  const [color, setColor] = useState('#1e8a49');
  const valid = name.trim() !== '';

  const save = () => {
    if (!valid) return;
    const clean = name.trim();
    try {
      if (props.mode === 'rename') {
        if (!deck) return;
        col.renameDeck(deck.id, clean);
      } else {
        if (col.deckByName(clean)) {
          toast(`A deck named “${clean}” already exists`);
          return;
        }
        col.getOrCreateDeck(clean, DEFAULT_CONFIG_ID, color);
      }
      props.onClose();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <Sheet onClose={props.onClose} label={props.mode === 'new' ? 'New deck' : 'Rename deck'} class="prompt-sheet">
      <SheetHead title={props.mode === 'new' ? 'New deck' : 'Rename deck'} onClose={props.onClose} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label class="sheet-field-label" for="sheet-deck-name">
          Name
        </label>
        <input
          id="sheet-deck-name"
          class="text-field"
          type="text"
          placeholder="Deck name"
          autocomplete="off"
          value={name}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
        {props.mode === 'new' && (
          <>
            <p class="sheet-field-label">Color</p>
            <div class="color-choices" role="group" aria-label="Deck color">
              {DECK_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  class={`color-swatch${color === c ? ' selected' : ''}`}
                  style={{ background: c }}
                  aria-label={`Color ${c}`}
                  aria-pressed={color === c}
                  onClick={() => setColor(c)}
                />
              ))}
            </div>
          </>
        )}
        <button type="submit" class="primary-btn" disabled={!valid}>
          {props.mode === 'new' ? 'Create deck' : 'Save name'}
        </button>
      </form>
    </Sheet>
  );
}
