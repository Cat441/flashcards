import { useEffect, useMemo, useState } from 'preact/hooks';
import { col, navigate, toast, useCol, useRoute, downloadFile } from './state';
import { Icon, NavBar, actionSheet, choose, confirm, prompt } from './components';
import { type Card, CardState, FLAG_COLORS, FLAG_NAMES } from '../core/types';
import { SearchError } from '../core/search';
import { renderCard, stripHtml } from '../core/template';
import { exportNotesText } from '../importers/csv';
import { CardSheet, isPlainBasicNote } from './sheets';

// Redesign PR 4 — Browse (spec section 6, #115).
//
// The head, the plain-words search field and the five wrapping filter
// chips follow the approved mockup: no prefilled `deck:current`, the
// search applies live as you type, and the chips are single-select with
// aria-pressed. Rows live in one grouped card (front, back, status pill;
// the deck tag appears on desktop, where Browse becomes a table).
// Row tap opens the Edit-card sheet for plain Basic notes; anything else
// (other note types, formatted fields) opens the full editor, so the
// sheet never silently strips formatting.
//
// The power features stay behind the same controls as before: the sort
// menu (sort key, direction, cards/notes), the search-syntax help page,
// long-press multi-select with bulk actions, and the full Anki search
// syntax in the field itself. Only the chip row changed: the old
// quick-query chips (Suspended, Buried, Marked, Flagged, Leeches, Rated
// today, Added today, Again today, Current deck, Deck…, Tag…) are gone
// from the row — those queries still work when typed.

type SortKey = 'added' | 'due' | 'sortField' | 'ivl' | 'ease' | 'reps' | 'lapses' | 'modified';
const SORTS: { label: string; value: SortKey }[] = [
  { label: 'Date added', value: 'added' },
  { label: 'Due', value: 'due' },
  { label: 'Sort field', value: 'sortField' },
  { label: 'Interval', value: 'ivl' },
  { label: 'Ease / difficulty', value: 'ease' },
  { label: 'Reviews', value: 'reps' },
  { label: 'Lapses', value: 'lapses' },
  { label: 'Modified', value: 'modified' },
];

type Filter = 'all' | 'due' | 'new' | 'learning' | 'review';
const FILTERS: { id: Filter; label: string; term: string }[] = [
  { id: 'all', label: 'All', term: '' },
  { id: 'due', label: 'Due today', term: 'is:due' },
  { id: 'new', label: 'New', term: 'is:new' },
  { id: 'learning', label: 'Learning', term: 'is:learn' },
  { id: 'review', label: 'Review', term: 'is:review' },
];

const PAGE = 100;

/** Splits a stored or routed query into search text and a chip filter.
 * A bare chip query becomes the filter; anything else stays as text.
 * The old default `deck:current` is dropped — Browse no longer prefills
 * it (#115). */
function splitQuery(q: string | null): { text: string; filter: Filter } {
  if (q === null || q === 'deck:current') return { text: '', filter: 'all' };
  const chip = FILTERS.find((f) => f.term !== '' && f.term === q);
  if (chip) return { text: '', filter: chip.id };
  return { text: q, filter: 'all' };
}

export function Browse() {
  useCol();
  const route = useRoute();
  const fromRoute = splitQuery(route.query.get('q'));
  const stored = splitQuery(localStorage.getItem('browse.q'));
  const initial = route.query.get('q') !== null ? fromRoute : stored;
  const [query, setQuery] = useState(initial.text);
  const [filter, setFilter] = useState<Filter>(initial.filter);
  const [sort, setSort] = useState<SortKey>((localStorage.getItem('browse.sort') as SortKey) ?? 'added');
  const [desc, setDesc] = useState(localStorage.getItem('browse.desc') === '1');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [notesMode, setNotesMode] = useState(localStorage.getItem('browse.notes') === '1');
  const [editing, setEditing] = useState<number | null>(null);

  // The search applies live as you type; the chip adds its term.
  const applied = useMemo(() => {
    const term = FILTERS.find((f) => f.id === filter)?.term ?? '';
    return [query.trim(), term].filter(Boolean).join(' ');
  }, [query, filter]);

  useEffect(() => {
    const q = route.query.get('q');
    if (q !== null) {
      const next = splitQuery(q);
      setQuery(next.text);
      setFilter(next.filter);
      setLimit(PAGE);
      setSelected(new Set());
    }
  }, [route.query.get('q')]);

  useEffect(() => {
    localStorage.setItem('browse.q', query);
    localStorage.setItem('browse.filter', filter);
    localStorage.setItem('browse.sort', sort);
    localStorage.setItem('browse.desc', desc ? '1' : '0');
    localStorage.setItem('browse.notes', notesMode ? '1' : '0');
  }, [query, filter, sort, desc, notesMode]);

  const { cards, error } = useMemo(() => {
    try {
      let list = col.search(applied);
      if (notesMode) {
        const seen = new Set<number>();
        list = list.filter((c) => (seen.has(c.noteId) ? false : (seen.add(c.noteId), true)));
      }
      return { cards: sortCards(list, sort, desc), error: '' };
    } catch (e) {
      return { cards: [] as Card[], error: e instanceof SearchError || e instanceof SyntaxError ? e.message : String(e) };
    }
  }, [applied, sort, desc, notesMode, col.version]);

  const toggle = (id: number) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  const ids = [...selected];
  const noteIds = () => [...new Set(ids.map((id) => col.cards.get(id)?.noteId).filter((x): x is number => !!x))];

  const openCard = (c: Card) => {
    // The sheet edits plain Basic notes; anything else opens the full
    // editor so no formatting or note-type detail is lost.
    if (isPlainBasicNote(c.noteId)) setEditing(c.noteId);
    else navigate(`edit/${c.noteId}`);
  };

  const bulk = async () => {
    await actionSheet(`${ids.length} selected`, [
      { label: 'Select all', run: () => setSelected(new Set(cards.map((c) => c.id))) },
      { label: 'Bury', run: () => col.bury(ids) },
      { label: 'Unbury', run: () => col.unbury(ids) },
      {
        label: 'Flag…',
        run: async () => {
          const f = await choose('Flag', FLAG_NAMES.map((label, value) => ({ label, value })));
          if (f !== null) col.setFlag(ids, f);
        },
      },
      {
        label: 'Change deck…',
        run: async () => {
          const d = await choose(
            'Move to deck',
            col.sortedDecks().filter((x) => !x.dyn).map((x) => ({ label: x.name, value: x.id })),
          );
          if (d) col.setDeck(ids, d);
        },
      },
      {
        label: 'Add tags…',
        run: async () => {
          const t = await prompt('Add tags', '', { placeholder: 'space separated' });
          if (t?.trim()) col.addTags(noteIds(), t.split(/\s+/));
        },
      },
      {
        label: 'Remove tags…',
        run: async () => {
          const t = await prompt('Remove tags', '', { placeholder: 'space separated' });
          if (t?.trim()) col.removeTags(noteIds(), t.split(/\s+/));
        },
      },
      { label: 'Toggle mark', run: () => noteIds().forEach((n) => col.toggleMark(n)) },
      {
        label: 'Set due date…',
        run: async () => {
          const v = await prompt('Set due date', '0', { message: 'Days from today. Use a range like 1-7 to spread.', ok: 'Set' });
          if (v === null) return;
          const m = /^(\d+)(?:-(\d+))?$/.exec(v.trim());
          if (!m) return toast('Enter a number or a range like 1-7');
          const lo = Number(m[1]);
          const hi = Number(m[2] ?? m[1]);
          const groups = new Map<number, number[]>();
          for (const id of ids) {
            const d = lo + Math.floor(Math.random() * (hi - lo + 1));
            groups.set(d, [...(groups.get(d) ?? []), id]);
          }
          col.transact('Set due date', () => groups.forEach((g, d) => col.setDueDate(g, d)));
        },
      },
      {
        label: 'Reposition new cards…',
        run: async () => {
          const v = await prompt('Start position', '1', { type: 'number', message: 'New cards are placed in order starting here, shifting others.' });
          if (v !== null) col.repositionNew(ids, Math.max(0, Number(v)), 1, true);
        },
      },
      { label: 'Reset to new (forget)', run: () => col.forget(ids) },
      {
        label: 'Create filtered deck from selection',
        run: () => {
          const d = col.createFiltered('Filtered Deck', {
            search: `cid:${ids.join(',')}`,
            limit: ids.length,
            order: 'due',
            reschedule: true,
          });
          navigate(`study/${d.id}`);
        },
      },
      {
        label: 'Export selected notes',
        run: () => downloadFile('notes.txt', exportNotesText(col, ids), 'text/plain'),
      },
      {
        label: `Delete ${noteIds().length} note(s)`,
        destructive: true,
        run: async () => {
          if (!(await confirm('Delete notes?', `${noteIds().length} note(s) and all their cards will be deleted.`, 'Delete', true))) return;
          col.deleteNotes(noteIds());
          setSelected(new Set());
          toast('Deleted', { label: 'Undo', run: () => col.undo() });
        },
      },
    ]);
  };

  const shown = cards.slice(0, limit);
  const filtering = filter !== 'all' || query.trim() !== '';
  const countText = filtering
    ? `${cards.length} card${cards.length === 1 ? '' : 's'} matching`
    : cards.length > shown.length
      ? `${shown.length} of ${cards.length} cards shown`
      : `${cards.length} card${cards.length === 1 ? '' : 's'} shown`;

  return (
    <div class="screen">
      <NavBar
        title={`Browse (${cards.length}${notesMode ? ' notes' : ''})`}
        left={
          <button class="text-btn" onClick={() => (setSelecting(!selecting), setSelected(new Set()))}>
            {selecting ? 'Done' : 'Select'}
          </button>
        }
        right={
          <>
            <button
              class="icon-btn"
              aria-label="Sort"
              onClick={async () => {
                const v = await choose<SortKey | 'dir' | 'mode'>('Sort by', [
                  ...SORTS.map((s) => ({ label: `${s.value === sort ? '✓ ' : ''}${s.label}`, value: s.value })),
                  { label: desc ? 'Ascending order' : 'Descending order', value: 'dir' },
                  { label: notesMode ? 'Show cards' : 'Show notes', value: 'mode' },
                ]);
                if (v === 'dir') setDesc(!desc);
                else if (v === 'mode') setNotesMode(!notesMode);
                else if (v) setSort(v);
              }}
            >
              <Icon name="sort" />
            </button>
            <button class="icon-btn" aria-label="Search help" onClick={() => navigate('help/search')}>
              <Icon name="info" />
            </button>
          </>
        }
      />
      <div class="content browse">
        <div class="large-head">
          <h2>Browse</h2>
          <p class="sub">Every card, searchable in plain words.</p>
        </div>
        <div class="browse-tools">
          <label class={`search-field${query ? ' has-text' : ''}`}>
            <Icon name="browse" />
            <input
              id="browse-search"
              type="search"
              value={query}
              placeholder="Search cards"
              aria-label="Search cards"
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              onInput={(e) => {
                setQuery((e.target as HTMLInputElement).value);
                setLimit(PAGE);
                setSelected(new Set());
              }}
            />
            {query && (
              <button
                class="clear-search"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('');
                  document.getElementById('browse-search')?.focus();
                }}
              >
                <Icon name="close" />
              </button>
            )}
          </label>
          <div class="chips" role="group" aria-label="Filter cards">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                class="chip"
                aria-pressed={filter === f.id}
                onClick={() => {
                  setFilter(f.id);
                  setLimit(PAGE);
                  setSelected(new Set());
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
        {error && <div class="search-error">{error}</div>}
        <div class="group browse-group">
          <div class="browse-head" aria-hidden="true">
            <span>Front</span>
            <span>Back</span>
            <span>Deck</span>
            <span>Status</span>
          </div>
          {shown.map((c) => (
            <CardRow
              card={c}
              selecting={selecting}
              selected={selected.has(c.id)}
              onClick={() => (selecting ? toggle(c.id) : openCard(c))}
              onLong={() => {
                setSelecting(true);
                toggle(c.id);
              }}
            />
          ))}
          {!cards.length && !error && (
            <div class="empty-state">
              <Icon name="browse" />
              <h4>No cards match</h4>
              <p>Try a shorter search, or clear the filter.</p>
            </div>
          )}
        </div>
        <p class="browse-count">{countText}</p>
        {cards.length > limit && (
          <div class="load-more">
            <button class="btn" onClick={() => setLimit(limit + PAGE * 3)}>
              Show more ({cards.length - limit} left)
            </button>
          </div>
        )}
      </div>
      {selecting && selected.size > 0 && (
        <div class="bulk-bar">
          <div class="inner">
            <button class="btn small" onClick={() => col.setSuspended(ids, !ids.every((id) => col.cards.get(id)?.suspended))}>
              Suspend
            </button>
            <button class="btn small" onClick={() => void bulk()}>
              Actions ({selected.size})
            </button>
            <button class="btn small" onClick={() => setSelected(new Set())}>
              Clear
            </button>
          </div>
        </div>
      )}
      {editing !== null && <CardSheet noteId={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

const PILL: Record<string, { cls: string; label: string }> = {
  new: { cls: 'new', label: 'New' },
  learn: { cls: 'learning', label: 'Learning' },
  review: { cls: 'review', label: 'Review' },
  suspended: { cls: 'suspended', label: 'Suspended' },
  buried: { cls: 'suspended', label: 'Buried' },
};

function CardRow(props: { card: Card; selecting: boolean; selected: boolean; onClick: () => void; onLong: () => void }) {
  const c = props.card;
  const note = col.notes.get(c.noteId);
  const nt = note && col.notetypes.get(note.notetypeId);
  if (!note || !nt) return null;
  const q = stripHtml(renderCard(nt, note.fields, c.ord, { tags: note.tags, deck: '' }).question)
    .replace(/\s+/g, ' ')
    .trim();
  const a = stripHtml(note.fields[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const deck = col.decks.get(c.deckId);
  const status = c.suspended ? 'suspended' : c.buried ? 'buried' : c.state === CardState.New ? 'new' : c.state === CardState.Review ? 'review' : 'learn';
  const pill = PILL[status];
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  return (
    <button
      class={`card-row ${props.selected ? 'selected' : ''} ${props.selecting ? 'selecting' : ''}`}
      onClick={props.onClick}
      onPointerDown={() => (pressTimer = setTimeout(props.onLong, 550))}
      onPointerUp={() => clearTimeout(pressTimer)}
      onPointerLeave={() => clearTimeout(pressTimer)}
      onContextMenu={(e) => {
        e.preventDefault();
        props.onLong();
      }}
    >
      {props.selecting && <span class={`select-box ${props.selected ? 'on' : ''}`}>{props.selected ? '✓' : ''}</span>}
      <span class="texts">
        <span class="front">
          {c.flag > 0 && <span class="flag-dot" style={{ background: FLAG_COLORS[c.flag] }} />}
          {q || '(empty)'}
        </span>
        {a && <span class="back">{a}</span>}
      </span>
      <span class="deck-tag">{deck?.name.split('::').pop()}</span>
      <span class={`status-pill ${pill.cls}`}>{pill.label}</span>
    </button>
  );
}

function sortCards(list: Card[], key: SortKey, desc: boolean): Card[] {
  const sortField = (c: Card) => {
    const n = col.notes.get(c.noteId);
    const nt = n && col.notetypes.get(n.notetypeId);
    return stripHtml(n?.fields[nt?.sortField ?? 0] ?? '').toLowerCase();
  };
  const dueKey = (c: Card) => (c.state === CardState.New ? 1e9 + c.due : (col.dueDay(c) ?? 0));
  const getters: Record<SortKey, (c: Card) => number | string> = {
    added: (c) => c.noteId * 100 + c.ord,
    due: dueKey,
    sortField,
    ivl: (c) => c.ivl,
    ease: (c) => (col.settings.scheduler === 'fsrs' ? c.difficulty ?? 0 : c.ease),
    reps: (c) => c.reps,
    lapses: (c) => c.lapses,
    modified: (c) => c.mod,
  };
  const g = getters[key];
  const decorated = list.map((c) => [g(c), c] as const);
  decorated.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (desc) decorated.reverse();
  return decorated.map((d) => d[1]);
}

export function SearchHelp() {
  const rows: [string, string][] = [
    ['dog cat', 'notes containing both words'],
    ['dog or cat', 'either word'],
    ['-cat', 'without “cat”'],
    ['"a phrase"', 'exact phrase'],
    ['d*g, d_g', 'wildcards (any text, one character)'],
    ['front:dog', 'field “Front” is exactly dog (use * for partial)'],
    ['deck:French', 'deck and its subdecks; deck:current, deck:filtered'],
    ['tag:verb', 'tag and child tags; tag:none'],
    ['is:due / is:new / is:learn / is:review', 'card state'],
    ['is:suspended / is:buried / is:marked / is:leech', ''],
    ['flag:1 … flag:7', 'red, orange, green, blue, pink, turquoise, purple; flag:0 = none'],
    ['rated:7, rated:7:1', 'answered in the last 7 days (with Again)'],
    ['introduced:3, added:3, edited:3', 'first studied / added / edited recently'],
    ['prop:ivl>=30', 'also due, reps, lapses, ease, pos, s, d, r'],
    ['prop:due=1', 'due tomorrow; prop:due<0 = overdue'],
    ['note:Basic, card:2', 'note type / card template'],
    ['nid:123, cid:1,2', 'by id'],
    ['re:^\\d+$, w:word', 'regex / whole word'],
  ];
  return (
    <div class="screen">
      <NavBar title="Search Syntax" backTo="browse" add={false} />
      <div class="content">
        <div class="detail-card">
          <table class="simple">
            <tbody>
              {rows.map(([k, v]) => (
                <tr>
                  <td style="text-align:left;white-space:nowrap">
                    <code>{k}</code>
                  </td>
                  <td style="text-align:left" class="muted">
                    {v}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p class="hint-text">Terms are combined with AND. Group with parentheses: <code>(dog or cat) -tag:pets</code></p>
      </div>
    </div>
  );
}
