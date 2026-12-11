import {
  type Card,
  CardState,
  type Deck,
  type DeckConfig,
  type FilteredSpec,
  type Note,
  type Notetype,
  type Rating,
  type Revlog,
  type ReviewEvent,
  RevlogType,
  SCHEMA_VERSION,
  type Settings,
  type SyncConflict,
  newUuid,
} from './types';
import { mergeNoteFields, type NoteMergeBase } from './noteMerge';
import {
  defaultFirestoreSyncState,
  loadFirestoreSyncState,
  loadSyncConflicts,
  type FirestoreSyncState,
} from '../sync/firestoreState';
import { STORES, type Persistence, type StoreName } from './db';
import { dayOf, dayStart } from './time';
import { DEFAULT_CONFIG, nextStates, SCHED_VERSIONS, type Outcome, type SchedContext, elapsedDays, currentMemory } from './scheduler';
import { builtinNotetypes } from './notetypes';
import { cardOrdinals } from './template';
import { compileSearch, type SearchEnv } from './search';
import { difficultyShifted, normalizeWeights, retrievability } from './fsrs';
import { ReplayBaseConflictError, compensatedEventIds, replayReviewEvents, type ReplayResult } from './replay';
import { orderByDeviceStream, orderByLamport } from './event-order';

export const DEFAULT_DECK_ID = 1;
export const DEFAULT_CONFIG_ID = 1;

/** Undo window for a deck delete (ms): matches the toast action lifetime (5.2s, redesign spec section 9). */
export const DELETE_UNDO_MS = 5200;

/**
 * A deck delete waiting out its Undo window (#125). Phase 1 removes the
 * deck, its cards and orphaned notes from the live maps but records no
 * delete events and journals nothing, so an Undo restores the snapshot
 * with no sync side effects. Phase 2 (expiry, or the next load after the
 * app was closed mid-window) records the same manual 'delete' events and
 * journal entries an immediate delete would have. Persisted in meta
 * `pendingDeckDeletes` so a kill during the window cannot lose the
 * delete — or resurrect the deck.
 */
export interface PendingDeckDelete {
  deckId: number;
  /** clock() at confirm time; the delete events carry this as occurredAt. */
  deletedAt: number;
  /** Deck subtree snapshot (target plus descendants), pre-delete state. */
  decks: Deck[];
  /** Subtree cards, pre-delete state (before a filtered deck's cards return home). */
  cards: Card[];
  /** Notes of the subtree cards, pre-delete state. */
  notes: Note[];
  /**
   * Cards owned by the subtree but claimed by a filtered deck outside it
   * (odid in the subtree, deckId outside, #135). They stay live in that
   * deck during the window — only the snapshot is taken at begin — and are
   * deleted at finalize unless the user re-homed them meanwhile, or
   * restored to the filtered deck at cancel.
   */
  claimedCards: Card[];
  /** Cards actually deleted (those in non-dyn decks); the rest returned home. */
  deletedCardIds: number[];
  /** Notes orphaned by the delete. */
  orphanedNoteIds: number[];
}


export const DEFAULT_SETTINGS: Settings = {
  scheduler: 'fsrs',
  rolloverHour: 4,
  // Learn ahead is OFF by default (redesign PR 4, #110): with nothing due,
  // study ends in the "Done for now" state with the next review time
  // instead of silently re-showing a just-graded learning card. Users who
  // explicitly set a value keep it — settings are stored as a partial over
  // these defaults, so only the unset default changes.
  learnAheadMins: 0,
  theme: 'system',
  fontScale: 1,
  showIntervals: true,
  showRemaining: true,
  fuzz: true,
  tapQuestion: { left: 'showAnswer', center: 'showAnswer', right: 'showAnswer' },
  tapAnswer: { left: 'none', center: 'none', right: 'none' },
  swipe: { left: 'again', right: 'good', up: 'easy', down: 'hard' },
  newIgnoresReviewLimit: false,
  tutorialSeen: false,
  simpleMode: true,
  autoplayAudio: false,
};

export interface Counts {
  new: number;
  learn: number;
  review: number;
}

export interface DeckNode {
  deck: Deck;
  /** Last component of the name. */
  label: string;
  depth: number;
  children: DeckNode[];
  counts: Counts;
  total: number;
}

export interface StudySession {
  deckId: number;
  answered: number;
  /** Graded Good or Easy: recalled, for the finished-state stats. */
  recalled: number;
  sinceNew: number;
  lastCardId?: number;
  /** Preview-mode (non-rescheduling filtered deck) cards held back until the timestamp. */
  previewHold: Map<number, number>;
  startedAt: number;
}

export type NextCard =
  | { kind: 'card'; card: Card; queue: 'new' | 'learn' | 'review' }
  | { kind: 'wait'; until: number }
  | { kind: 'done' };

interface Gathered {
  news: Card[];
  reviews: Card[];
  learn: Card[];
}

interface UndoEntry {
  label: string;
  /** store -> key -> previous value (undefined = did not exist). */
  before: Map<StoreName, Map<IDBValidKey, unknown>>;
  /** Card answered, so the study screen can show it again. */
  cardId?: number;
  /** In-flight answer intent key; undoing the answer frees the tap to be re-answered. */
  intentKey?: string;
}

type Listener = () => void;

const CLONE = <T>(v: T): T => structuredClone(v);

export class Collection {
  cards = new Map<number, Card>();
  notes = new Map<number, Note>();
  notetypes = new Map<number, Notetype>();
  decks = new Map<number, Deck>();
  configs = new Map<number, DeckConfig>();
  revlog = new Map<number, Revlog>();
  /** Immutable local review log; pending events are also the future sync outbox. */
  events = new Map<string, ReviewEvent>();
  settings: Settings = CLONE(DEFAULT_SETTINGS);
  mediaNames = new Set<string>();

  private revlogByCard = new Map<number, Revlog[]>();
  private cardsByNote = new Map<number, number[]>();
  private cardsByDeck: Map<number, Card[]> | null = null;
  private puts = new Map<StoreName, Map<IDBValidKey, unknown>>();
  private dels = new Map<StoreName, Set<IDBValidKey>>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  /** Last flush failure, if any; cleared by the next successful flush. The UI reads this to explain a failed save. */
  lastFlushError: Error | null = null;
  private flushErrorListeners = new Set<(err: Error) => void>();
  private listeners = new Set<Listener>();
  private op: UndoEntry | null = null;
  undoStack: UndoEntry[] = [];
  private lastId = 0;
  /** Persistent per-device UUID (IndexedDB meta `device`); survives sign-out. */
  deviceId = '';
  /** Per-device monotonic event counter (IndexedDB meta `deviceSequence`). */
  deviceSequence = 0;
  /**
   * Lamport clock (IndexedDB meta `lamport`, per account). Ticked on every
   * local event, advanced past every pulled event (design §6.0). Survives
   * restart and sign-out; it is never reset while events exist.
   */
  lamport = 0;
  /** Answered tap intents (`${cardId}:${intentId}`) -> eventId; a re-fired tap reuses its event. */
  private answeredIntents = new Map<string, string>();
  version = 0;
  /** Local changes not yet pushed to the sync server: `${store}:${id}` -> change time. */
  syncJournal = new Map<string, number>();
  syncState: { clientId: string; cursor: number } = { clientId: '', cursor: 0 };
  /**
   * Firestore sync state (issue #34, design §9): per-collection pull
   * cursors, the per-device completeness vector, tombstones, note merge
   * bases, and quarantined ops. Persisted in meta `firestoreSyncState`.
   */
  firestoreSyncState: FirestoreSyncState = defaultFirestoreSyncState();
  /** Open same-field conflicts recorded by the Firestore pull (§11). */
  syncConflicts: SyncConflict[] = [];
  /**
   * Per-field merge bases for notes (§11): the last snapshot both sides
   * are known to share. Persisted in meta `noteBases`. The base is
   * captured at edit time (see put): the pre-edit snapshot is the common
   * ancestor of the local edit and any concurrent remote edit, which no
   * push/pull-time snapshot can recover for a note that was never synced.
   * It advances only on a wholesale pull or when a merged snapshot is
   * acked on push (FirestoreSyncClient).
   */
  noteBases = new Map<string, NoteMergeBase>();
  /**
   * Uids of locally deleted rows (`${store}:${numericId}` -> uid), stashed
   * at deletion time so the sync engine can address the server doc and its
   * tombstone after the row is gone. Persisted in meta `deletedUids`.
   */
  private deletedUids = new Map<string, string>();
  /**
   * Deck deletes inside their Undo window (#125): deck id -> snapshot.
   * Persisted in meta `pendingDeckDeletes`; timers live only in memory and
   * are re-armed by finalizing on load instead.
   */
  private pendingDeckDeletes = new Map<number, PendingDeckDelete>();
  private pendingDeckDeleteTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** Card UIDs whose replay is frozen by an event with an unsupported scheduler version (local-only, re-derived whenever the card's events replay). */
  schedVersionBlockedCards = new Set<string>();
  /** Local-only key/value data (not synced), e.g. the loaded content version. */
  localMeta: Record<string, unknown> = {};
  private applyingRemote = false;
  /** When set, journal entries get this timestamp instead of the current time. */
  private journalAt: number | undefined;
  /** Overridable clock for tests. */
  clock: () => number = () => Date.now();

  constructor(private persistence: Persistence) {}

  // ---------- lifecycle ----------

  async load() {
    const all = await this.persistence.loadAll();
    this.cards.clear();
    this.notes.clear();
    this.notetypes.clear();
    this.decks.clear();
    this.configs.clear();
    this.revlog.clear();
    this.events.clear();
    for (const c of all.cards as Card[]) this.cards.set(c.id, c);
    for (const n of all.notes as Note[]) this.notes.set(n.id, n);
    for (const n of all.notetypes as Notetype[]) this.notetypes.set(n.id, n);
    for (const d of all.decks as Deck[]) this.decks.set(d.id, d);
    for (const c of all.configs as DeckConfig[]) this.configs.set(c.id, c);
    for (const r of all.revlog as Revlog[]) this.revlog.set(r.id, r);
    for (const rawEvent of all.events as ReviewEvent[]) {
      const event = this.migrateReviewEvent(rawEvent);
      this.events.set(event.eventId, event);
      if (JSON.stringify(event) !== JSON.stringify(rawEvent)) this.queuePut('events', event.eventId, event);
    }
    this.reseedLastId();
    this.migrateIdentity();
    const meta = all.meta as { key: string; value: unknown }[];
    const s = meta.find((m) => m.key === 'settings');
    this.settings = { ...CLONE(DEFAULT_SETTINGS), ...((s?.value as Partial<Settings>) ?? {}) };
    // One-time migration (#110 follow-up to redesign PR 4): Learn ahead's
    // default changed from 20 to 0, but profiles that ever saved settings
    // have the old default 20 baked into storage (saveSettings persists the
    // full object), and the stored value overrides the new code default on
    // load — so existing profiles still showed the switch ON. A stored
    // exactly-20 is overwhelmingly the inherited old default, so reset it
    // to 0 once, keyed by a flag so the migration runs once per profile.
    // Any other stored value (e.g. 45) is a deliberate choice and survives
    // untouched, and a 20 set deliberately after the migration also survives
    // because the flag is already set. Re-enabling is one tap on the switch,
    // which restores the last non-zero value (20).
    if (!meta.find((m) => m.key === 'learnAheadDefaultMigrated')) {
      if (this.settings.learnAheadMins === 20) {
        this.settings = { ...this.settings, learnAheadMins: 0 };
        this.queuePut('meta', 'settings', { key: 'settings', value: this.settings });
      }
      this.queuePut('meta', 'learnAheadDefaultMigrated', { key: 'learnAheadDefaultMigrated', value: 1 });
    }
    const journal = meta.find((m) => m.key === 'syncJournal')?.value as [string, number][] | undefined;
    this.syncJournal = new Map(journal ?? []);
    const st = meta.find((m) => m.key === 'syncState')?.value as Collection['syncState'] | undefined;
    this.syncState = st?.clientId ? st : { clientId: randomGuid().replace(/[^a-zA-Z0-9]/g, 'x'), cursor: 0 };
    this.firestoreSyncState = loadFirestoreSyncState(meta.find((m) => m.key === 'firestoreSyncState')?.value);
    this.syncConflicts = loadSyncConflicts(meta.find((m) => m.key === 'syncConflicts')?.value);
    const bases = meta.find((m) => m.key === 'noteBases')?.value as [string, NoteMergeBase][] | undefined;
    this.noteBases = new Map(bases ?? []);
    const deleted = meta.find((m) => m.key === 'deletedUids')?.value as [string, string][] | undefined;
    this.deletedUids = new Map(deleted ?? []);
    const dev = meta.find((m) => m.key === 'device')?.value as { deviceId?: string } | undefined;
    this.deviceId = dev?.deviceId ?? newUuid();
    // Existing deviceSequence values were also consumed by preview-only reviews,
    // which are deliberately excluded from the new event log. Rotate the event
    // identity once so new event sequences begin at 1 with no false gaps.
    const eventLogVersion = meta.find((m) => m.key === 'reviewEventLogVersion')?.value;
    if (eventLogVersion !== 1) {
      this.deviceId = newUuid();
      this.deviceSequence = 0;
      this.queuePut('meta', 'device', { key: 'device', value: { deviceId: this.deviceId } });
      this.queuePut('meta', 'deviceSequence', { key: 'deviceSequence', value: 0 });
      this.queuePut('meta', 'reviewEventLogVersion', { key: 'reviewEventLogVersion', value: 1 });
    } else {
      const seq = meta.find((m) => m.key === 'deviceSequence')?.value;
      this.deviceSequence = typeof seq === 'number' ? seq : 0;
      for (const event of this.events.values()) {
        if (event.deviceId === this.deviceId) this.deviceSequence = Math.max(this.deviceSequence, event.deviceSequence);
      }
    }
    // The Lamport clock resumes past every stored event, so a restart (or a
    // sign-out and back in) can never re-issue a timestamp already in the log.
    const lam = meta.find((m) => m.key === 'lamport')?.value;
    this.lamport = typeof lam === 'number' ? lam : 0;
    for (const event of this.events.values()) {
      this.lamport = Math.max(this.lamport, event.lamport);
    }
    this.localMeta = (meta.find((m) => m.key === 'local')?.value as Record<string, unknown>) ?? {};
    const mediaNames = (this.persistence as { mediaNames?: () => Promise<string[]> }).mediaNames;
    if (mediaNames) this.mediaNames = new Set(await mediaNames.call(this.persistence));
    this.reindex();
    this.ensureDefaults();
    // Finish deck deletes whose Undo window ended while the app was closed
    // (#125): the deck is already gone locally, so the delete events and
    // sync journal entries must still be recorded, or the delete would be
    // lost and a later sync could resurrect the deck.
    const pendingDeletes = meta.find((m) => m.key === 'pendingDeckDeletes')?.value as PendingDeckDelete[] | undefined;
    for (const p of pendingDeletes ?? []) {
      this.pendingDeckDeletes.set(p.deckId, p);
      this.finalizeDeckDelete(p.deckId);
    }
    this.checkDayRollover();
    this.emit();
  }

  private ensureDefaults() {
    this.journalAt = 1;
    try {
      this.ensureDefaultsInner();
    } finally {
      this.journalAt = undefined;
    }
  }

  private ensureDefaultsInner() {
    const now = this.clock();
    for (const nt of builtinNotetypes(now)) if (!this.notetypes.has(nt.id)) this.put('notetypes', nt);
    if (!this.configs.has(DEFAULT_CONFIG_ID)) {
      this.put('configs', { ...CLONE(DEFAULT_CONFIG), id: DEFAULT_CONFIG_ID, uid: newUuid(), name: 'Default', mod: now });
    }
    if (!this.decks.has(DEFAULT_DECK_ID)) {
      this.put('decks', { id: DEFAULT_DECK_ID, uid: newUuid(), name: 'Default', configId: DEFAULT_CONFIG_ID, mod: now });
    }
  }

  private reindex() {
    this.revlogByCard.clear();
    for (const r of orderByDeviceStream([...this.revlog.values()])) {
      const list = this.revlogByCard.get(r.cardId);
      if (list) list.push(r);
      else this.revlogByCard.set(r.cardId, [r]);
    }
    this.cardsByNote.clear();
    for (const c of this.cards.values()) {
      const list = this.cardsByNote.get(c.noteId);
      if (list) list.push(c.id);
      else this.cardsByNote.set(c.noteId, [c.id]);
    }
    this.cardsByDeck = null;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    this.version++;
    for (const l of this.listeners) l();
  }

  newId(): number {
    const id = Math.max(this.clock(), this.lastId + 1);
    this.lastId = id;
    return id;
  }

  /**
   * Reseeds newId() from the max existing numeric id, so ids never go
   * backwards or collide with existing rows after a reload. Previously
   * lastId started at 0 on every load: a clock set backwards (or a reload
   * within the same millisecond as an old row) could reuse an id and the
   * revlog put would silently overwrite the earlier entry.
   */
  private reseedLastId() {
    let max = 0;
    for (const m of [this.cards, this.notes, this.notetypes, this.decks, this.configs, this.revlog]) {
      for (const id of m.keys()) if (id > max) max = id;
    }
    this.lastId = Math.max(this.lastId, max);
  }

  /**
   * One-time backfill for records stored before UUID identity existed: every
   * entity gains a uid (rev 1, v SCHEMA_VERSION); every revlog row gains an
   * eventId (`legacy-<id>`). Built-in notetypes (fixed ids 1-5) get a stable
   * deterministic uid so all devices agree on their identity. Backfilled
   * records are queued for persistence. Idempotent: a second load finds the
   * fields present and writes nothing.
   */
  private migrateIdentity() {
    const stampEntity = (store: StoreName, rec: { id: number; uid?: string; rev?: number; v?: number }) => {
      let dirty = false;
      if (!rec.uid) {
        rec.uid = store === 'notetypes' && rec.id >= 1 && rec.id <= 5 ? `builtin-notetype-${rec.id}` : newUuid();
        dirty = true;
      }
      if (rec.rev === undefined) {
        rec.rev = 1;
        dirty = true;
      }
      if (rec.v === undefined) {
        rec.v = SCHEMA_VERSION;
        dirty = true;
      }
      if (dirty) this.queuePut(store, rec.id, rec);
    };
    for (const c of this.cards.values()) stampEntity('cards', c);
    for (const n of this.notes.values()) stampEntity('notes', n);
    for (const n of this.notetypes.values()) stampEntity('notetypes', n);
    for (const d of this.decks.values()) stampEntity('decks', d);
    for (const c of this.configs.values()) stampEntity('configs', c);
    for (const r of this.revlog.values()) {
      let dirty = false;
      if (!r.eventId) {
        r.eventId = `legacy-${r.id}`;
        dirty = true;
      }
      if (r.v === undefined) {
        r.v = SCHEMA_VERSION;
        dirty = true;
      }
      if (dirty) this.queuePut('revlog', r.id, r);
    }
  }

  // ---------- persistence + undo ----------

  private mapFor(store: StoreName): Map<IDBValidKey, unknown> {
    switch (store) {
      case 'cards':
        return this.cards as unknown as Map<IDBValidKey, unknown>;
      case 'notes':
        return this.notes as unknown as Map<IDBValidKey, unknown>;
      case 'notetypes':
        return this.notetypes as unknown as Map<IDBValidKey, unknown>;
      case 'decks':
        return this.decks as unknown as Map<IDBValidKey, unknown>;
      case 'configs':
        return this.configs as unknown as Map<IDBValidKey, unknown>;
      case 'revlog':
        return this.revlog as unknown as Map<IDBValidKey, unknown>;
      case 'events':
        return this.events as unknown as Map<IDBValidKey, unknown>;
      default:
        throw new Error(`no map for ${store}`);
    }
  }

  private record(store: StoreName, id: IDBValidKey) {
    if (!this.op) return;
    let m = this.op.before.get(store);
    if (!m) this.op.before.set(store, (m = new Map()));
    if (!m.has(id)) {
      const prev = this.mapFor(store).get(id);
      m.set(id, prev === undefined ? undefined : CLONE(prev));
    }
  }

  private put<T extends { id: number }>(store: StoreName, value: T, opts: { preserveRev?: boolean } = {}) {
    // First local edit of a note with no established merge base: capture
    // the pre-edit snapshot as the base (§11). The base is the common
    // ancestor of this edit and any concurrent remote edit; it must be
    // taken here, because by push time only the new state survives, and a
    // push-time snapshot would make the next merge discard the local edit.
    // Skipped for remote applies (applyingRemote), for undo restores (no
    // open transaction), and once a base exists (the base is the snapshot
    // before the first edit since it was established). The sync journal
    // is deliberately NOT consulted: a note created locally journals its
    // creation, and that entry must not block capturing the base for its
    // first edit.
    if (store === 'notes' && !this.applyingRemote && this.op) {
      const old = this.mapFor('notes').get(value.id) as Note | undefined;
      const next = value as unknown as Note;
      if (
        old &&
        !this.noteBases.has(next.uid) &&
        JSON.stringify({ fields: old.fields, tags: old.tags, notetypeId: old.notetypeId }) !==
          JSON.stringify({ fields: next.fields, tags: next.tags, notetypeId: next.notetypeId })
      ) {
        this.setNoteBase(next.uid, { fields: [...old.fields], tags: [...old.tags], rev: old.rev });
      }
    }
    // Record the prior row before stampIdentity can mutate a passed-in object.
    this.record(store, value.id);
    this.stampIdentity(store, value, opts.preserveRev);
    const map = this.mapFor(store) as Map<number, T>;
    const prev = map.get(value.id);
    map.set(value.id, value);
    if (store === 'cards') this.onCardChanged(prev as Card | undefined, value as unknown as Card);
    if (store === 'revlog') this.onRevlogChanged(prev as Revlog | undefined, value as unknown as Revlog);
    this.queuePut(store, value.id, value);
    this.journal(store, value.id);
  }

  /**
   * Guarantees every stored record carries its sync identity, however it was
   * created (app code, .apkg import, backup restore, remote apply): a uid on
   * entities, an eventId on revlog rows, rev 1 / SCHEMA_VERSION when absent.
   * rev advances by 1 when the caller spreads the stored record without
   * bumping it (a fresh local mutation); a caller restoring an older snapshot
   * (undo) or applying a remote record keeps the rev it carries.
   */
  private migrateReviewEvent(event: ReviewEvent): ReviewEvent {
    let current = event;
    if (current.v === 1) {
      if (current.kind === 'review' && current.sched) {
        const { revlogs = [], ...sched } = current.sched;
        const baseMemoryState =
          sched.scheduler === 'fsrs' && current.baseState.state !== CardState.New
            ? currentMemory(
                current.baseState,
                normalizeWeights(sched.conf.fsrsParams),
                sched.conf.historicalRetention ?? 0.9,
                revlogs,
                sched,
              )
            : null;
        current = { ...current, v: 2, sched: { ...sched, baseMemoryState } };
      } else {
        current = { ...current, v: 2 };
      }
    }
    if (current.v === 2) {
      // v3 adds the Lamport timestamp. Events written before it never left
      // this device (no transport exists yet), so the per-device sequence —
      // which already preserves each device's causal order — is a sound
      // Lamport value for them. Fall through: the pin-fill below must also
      // run for v1/v2 events, which were written before pinning.
      const lamport = (current as unknown as { lamport?: number }).lamport ?? current.deviceSequence;
      current = { ...current, v: 3, lamport };
    }
    if (current.v !== 3) throw new Error(`Unsupported review event schema version: ${event.v}`);
    // Fill pinned scheduler inputs on review events written before pinning
    // (§6.4). They are reconstructed exactly: the version from the
    // scheduler kind, elapsed days from the stored base state and day, and
    // the fuzz-seed reps from the stored base state's reps.
    if (current.kind === 'review' && current.sched) {
      const sched = current.sched;
      if (sched.schedVersion === undefined || sched.elapsedDays === undefined || sched.seedReps === undefined) {
        current = {
          ...current,
          sched: {
            ...sched,
            schedVersion: sched.schedVersion ?? SCHED_VERSIONS[sched.scheduler],
            elapsedDays:
              sched.elapsedDays ??
              elapsedDays(current.baseState, { today: sched.today, rolloverHour: sched.rolloverHour }),
            seedReps: sched.seedReps ?? current.baseState.reps,
          },
        };
      }
    }
    return current;
  }

  private putEvent(rawEvent: ReviewEvent) {
    const event = this.migrateReviewEvent(rawEvent);
    this.record('events', event.eventId);
    this.events.set(event.eventId, event);
    this.queuePut('events', event.eventId, event);
    if (event.deviceId === this.deviceId && event.deviceSequence > this.deviceSequence) {
      this.deviceSequence = event.deviceSequence;
      this.queuePut('meta', 'deviceSequence', { key: 'deviceSequence', value: this.deviceSequence });
    }
    this.observeLamport(event.lamport);
  }

  /**
   * Lamport tick: every local event carries a timestamp strictly greater
   * than every event this device has seen. Persisted in meta in the same
   * flush batch as the event.
   */
  private tickLamport(): number {
    this.lamport += 1;
    this.queuePut('meta', 'lamport', { key: 'lamport', value: this.lamport });
    return this.lamport;
  }

  /** Lamport observe: a pulled event advances the clock past its timestamp. */
  private observeLamport(remoteLamport: number): void {
    if (remoteLamport > this.lamport) {
      this.lamport = remoteLamport;
      this.queuePut('meta', 'lamport', { key: 'lamport', value: this.lamport });
    }
  }

  private stampIdentity(store: StoreName, value: { id: number }, preserveRev = false) {
    const v = value as unknown as Record<string, unknown>;
    if (store === 'revlog') {
      if (typeof v.eventId !== 'string' || !v.eventId) v.eventId = `legacy-${value.id}`;
      if (v.v === undefined) v.v = SCHEMA_VERSION;
      return;
    }
    if (typeof v.uid !== 'string' || !v.uid) v.uid = newUuid();
    if (v.v === undefined) v.v = SCHEMA_VERSION;
    if (v.rev === undefined) {
      v.rev = 1;
    } else if (!preserveRev) {
      const prev = this.mapFor(store).get(value.id) as { rev?: number } | undefined;
      if (prev !== undefined && prev.rev !== undefined && prev.rev === v.rev) v.rev = prev.rev + 1;
    }
  }

  private journal(store: string, id: number | string) {
    if (this.applyingRemote) return;
    const key = `${store}:${id}`;
    if (this.journalAt !== undefined) {
      // Low-priority write (defaults, shared content): any server copy wins.
      if (!this.syncJournal.has(key)) this.syncJournal.set(key, this.journalAt);
    } else {
      this.syncJournal.set(key, Math.max(this.clock(), (this.syncJournal.get(key) ?? 0) + 1));
    }
    this.journalDirty = true;
  }
  private journalDirty = false;

  /**
   * Removes a row from a live map and queues the storage delete. With
   * `journal: false` the removal is local-only: no sync journal entry and
   * no deleted-uid tombstone. Deck delete-undo (#125) uses that for the
   * first phase of a delete — the deck leaves the live maps immediately,
   * but nothing syncs until the Undo window expires and the delete is
   * finalized, so an Undo has nothing to un-sync.
   */
  private remove(store: StoreName, id: IDBValidKey, opts: { journal?: boolean } = {}) {
    this.record(store, id);
    const map = this.mapFor(store);
    const prev = map.get(id);
    if (prev === undefined) return;
    if (opts.journal !== false && !this.applyingRemote) {
      const uid = (prev as { uid?: string }).uid;
      if (typeof uid === 'string' && uid) {
        this.deletedUids.set(`${store}:${id}`, uid);
        this.queuePut('meta', 'deletedUids', { key: 'deletedUids', value: [...this.deletedUids] });
      }
    }
    map.delete(id);
    if (store === 'cards') this.onCardChanged(prev as Card, undefined);
    if (store === 'revlog') this.onRevlogChanged(prev as Revlog, undefined);
    this.puts.get(store)?.delete(id);
    if (!this.dels.has(store)) this.dels.set(store, new Set());
    this.dels.get(store)!.add(id);
    this.scheduleFlush();
    if (opts.journal !== false && store !== 'events') this.journal(store, id as number);
  }

  /**
   * Records the sync side of a removal whose row is already gone from the
   * live maps: the deleted-uid tombstone and the journal entry. The second
   * phase of a deck delete (#125) calls this for each snapshotted record
   * once the Undo window expires.
   */
  private journalRemoval(store: StoreName, id: number, uid: string) {
    if (!this.applyingRemote) {
      this.deletedUids.set(`${store}:${id}`, uid);
      this.queuePut('meta', 'deletedUids', { key: 'deletedUids', value: [...this.deletedUids] });
    }
    this.journal(store, id);
  }

  private queuePut(store: StoreName, key: IDBValidKey, value: unknown) {
    if (!this.puts.has(store)) this.puts.set(store, new Map());
    this.puts.get(store)!.set(key, value);
    this.dels.get(store)?.delete(key);
    this.scheduleFlush();
  }

  private onCardChanged(prev: Card | undefined, next: Card | undefined) {
    this.cardsByDeck = null;
    if (prev && (!next || prev.noteId !== next.noteId)) {
      const list = this.cardsByNote.get(prev.noteId);
      if (list) {
        const i = list.indexOf(prev.id);
        if (i >= 0) list.splice(i, 1);
      }
    }
    if (next && (!prev || prev.noteId !== next.noteId)) {
      const list = this.cardsByNote.get(next.noteId);
      if (list) list.push(next.id);
      else this.cardsByNote.set(next.noteId, [next.id]);
    }
  }

  private onRevlogChanged(prev: Revlog | undefined, next: Revlog | undefined) {
    if (prev) {
      const list = this.revlogByCard.get(prev.cardId);
      if (list) {
        const i = list.findIndex((r) => r.id === prev.id);
        if (i >= 0) list.splice(i, 1);
      }
    }
    if (next) {
      const list = this.revlogByCard.get(next.cardId);
      if (!list) this.revlogByCard.set(next.cardId, [next]);
      else {
        list.push(next);
        list.splice(0, list.length, ...orderByDeviceStream(list));
      }
    }
  }

  private scheduleFlush() {
    if (this.flushTimer) return;
    // A failure here is already recorded (lastFlushError) and reported to
    // onFlushError listeners; swallow the rejection so the timer path never
    // produces an unhandled rejection.
    this.flushTimer = setTimeout(() => void this.flush().catch(() => {}), 150);
  }

  /** Subscribes to flush failures (quota, I/O errors). Returns an unsubscribe function. */
  onFlushError(fn: (err: Error) => void): () => void {
    this.flushErrorListeners.add(fn);
    return () => this.flushErrorListeners.delete(fn);
  }

  private notifyFlushError(err: Error) {
    for (const l of this.flushErrorListeners) l(err);
  }

  /**
   * Writes pending changes to storage.
   *
   * A rejected write never poisons the chain: the next flush still runs,
   * and the failed batch is re-queued (without overwriting newer values
   * queued since) so no write is silently dropped. The rejection still
   * propagates to this call's awaiter so the UI can explain it.
   */
  async flush(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.journalDirty) {
      this.journalDirty = false;
      this.queuePut('meta', 'syncJournal', { key: 'syncJournal', value: [...this.syncJournal] });
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const puts = this.puts;
    const dels = this.dels;
    this.puts = new Map();
    this.dels = new Map();
    const run = async () => {
      try {
        await this.persistence.write(puts, dels);
        this.lastFlushError = null;
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        this.requeue(puts, dels);
        this.lastFlushError = err;
        this.notifyFlushError(err);
        throw err;
      }
    };
    // Recover the chain on rejection: .then(run, run) runs the write even
    // when the previous flush failed, so one bad write cannot block later ones.
    this.flushing = this.flushing.then(run, run);
    return this.flushing;
  }

  /**
   * Merges a failed batch back into the pending queue for retry on the next
   * flush. Newer values queued since the batch was taken win; a newer
   * delete wins over an older put and vice versa.
   */
  private requeue(puts: Map<StoreName, Map<IDBValidKey, unknown>>, dels: Map<StoreName, Set<IDBValidKey>>) {
    for (const [store, map] of puts) {
      let target = this.puts.get(store);
      if (!target) this.puts.set(store, (target = new Map()));
      const storeDels = this.dels.get(store);
      for (const [k, v] of map) {
        if (target.has(k) || storeDels?.has(k)) continue;
        target.set(k, v);
      }
    }
    for (const [store, keys] of dels) {
      let target = this.dels.get(store);
      if (!target) this.dels.set(store, (target = new Set()));
      const storePuts = this.puts.get(store);
      for (const k of keys) {
        if (storePuts?.has(k)) continue;
        target.add(k);
      }
    }
  }

  /** Runs `fn` as one undoable operation. */
  transact<T>(
    label: string,
    fn: () => T,
    opts: { undoable?: boolean; cardId?: number; intentKey?: string } = {},
  ): T {
    const outer = this.op;
    if (outer) return fn();
    const op: UndoEntry = { label, before: new Map(), cardId: opts.cardId, intentKey: opts.intentKey };
    // A transaction may touch many records before an unexpected exception.
    // Preserve the pending write set too, so rollback neither drops older
    // unsaved work nor leaves failed transaction writes queued for persistence.
    const putsBefore = new Map<StoreName, Map<IDBValidKey, unknown>>();
    for (const [store, values] of this.puts) {
      putsBefore.set(store, new Map([...values].map(([key, value]) => [key, CLONE(value)])));
    }
    const delsBefore = new Map<StoreName, Set<IDBValidKey>>();
    for (const [store, keys] of this.dels) delsBefore.set(store, new Set(keys));
    const syncJournalBefore = new Map(this.syncJournal);
    const answeredIntentsBefore = new Map(this.answeredIntents);
    const journalDirtyBefore = this.journalDirty;
    const lastIdBefore = this.lastId;
    const deviceSequenceBefore = this.deviceSequence;
    const lamportBefore = this.lamport;
    this.op = op;
    try {
      const result = fn();
      if (opts.undoable !== false && op.before.size) {
        this.undoStack.push(op);
        if (this.undoStack.length > 30) this.undoStack.shift();
      }
      return result;
    } catch (error) {
      for (const [store, records] of op.before) {
        const map = this.mapFor(store);
        for (const [id, previous] of records) {
          if (previous === undefined) map.delete(id);
          else map.set(id, previous);
        }
      }
      this.puts = putsBefore;
      this.dels = delsBefore;
      this.syncJournal = syncJournalBefore;
      this.answeredIntents = answeredIntentsBefore;
      this.journalDirty = journalDirtyBefore;
      this.lastId = lastIdBefore;
      this.deviceSequence = deviceSequenceBefore;
      this.lamport = lamportBefore;
      this.reindex();
      throw error;
    } finally {
      this.op = null;
      this.emit();
    }
  }

  get undoLabel(): string | undefined {
    return this.undoStack[this.undoStack.length - 1]?.label;
  }

  undo(): UndoEntry | undefined {
    const entry = this.undoStack.pop();
    if (!entry) return undefined;
    if (entry.intentKey) this.answeredIntents.delete(entry.intentKey);

    const createdEvents = [...(entry.before.get('events') ?? [])]
      .filter(([, previous]) => previous === undefined)
      .map(([id]) => this.events.get(String(id)))
      .filter((event): event is ReviewEvent => !!event);
    const createdEventIds = new Set(createdEvents.map((event) => event.eventId));

    // A card with a delete event in the log stays deleted: undoing an
    // earlier op must not resurrect it (the next replay would delete it
    // again). Its orphaned note stays deleted too.
    const deletedCardUids = new Set<string>();
    const deletedNoteIds = new Set<number>();
    for (const [, previous] of entry.before.get('cards') ?? []) {
      if (previous === undefined) continue;
      const card = previous as Card;
      const hasDelete = [...this.events.values()].some(
        (event) => event.cardUid === card.uid && event.manual?.action === 'delete',
      );
      if (hasDelete) {
        deletedCardUids.add(card.uid);
        deletedNoteIds.add(card.noteId);
      }
    }

    // Same rule for a deck delete inside its Undo window (#125): the
    // deck, its cards and their notes are already out of the live maps,
    // so undoing an earlier op (e.g. a review graded just before the
    // delete) must not resurrect any of them before the window expires.
    // The pending delete's own Undo toast is the only way those records
    // come back.
    const pendingCardUids = new Set<string>();
    const pendingNoteIds = new Set<number>();
    const pendingDeckIds = new Set<number>();
    for (const pending of this.pendingDeckDeletes.values()) {
      for (const card of pending.cards) pendingCardUids.add(card.uid);
      for (const note of pending.notes) pendingNoteIds.add(note.id);
      for (const deck of pending.decks) pendingDeckIds.add(deck.id);
    }

    for (const [store, records] of entry.before) {
      for (const [id, previous] of records) {
        const currentRevlog = store === 'revlog' ? this.revlog.get(id as number) : undefined;
        // Review history is append-only. Undo is represented by a compensating
        // manual event; it never removes the original event or its revlog row.
        if (store === 'events' && previous === undefined && createdEventIds.has(String(id))) continue;
        if (
          store === 'revlog' &&
          previous === undefined &&
          currentRevlog &&
          createdEventIds.has(currentRevlog.eventId)
        ) continue;
        // Never roll back the per-device event sequence after an event has been
        // written. The compensation receives the next sequence number.
        if (store === 'meta' && id === 'deviceSequence' && createdEvents.length) continue;
        if (store === 'cards' && previous !== undefined && deletedCardUids.has((previous as Card).uid)) continue;
        if (store === 'notes' && previous !== undefined && deletedNoteIds.has(id as number)) continue;
        if (store === 'cards' && previous !== undefined && pendingCardUids.has((previous as Card).uid)) continue;
        if (store === 'notes' && previous !== undefined && pendingNoteIds.has(id as number)) continue;
        if (store === 'decks' && previous !== undefined && pendingDeckIds.has(id as number)) continue;
        if (previous === undefined) this.remove(store, id);
        else if (store === 'events') this.putEvent(CLONE(previous) as ReviewEvent);
        else this.put(store, CLONE(previous) as { id: number });
      }
    }

    const patchFields = [
      'state', 'due', 'ivl', 'ease', 'reps', 'lapses', 'step', 'stability',
      'difficulty', 'lastReview', 'suspended', 'buried', 'buriedDay', 'flag',
    ] as const;
    const latestByCard = new Map<string, ReviewEvent>();
    for (const event of createdEvents) {
      const prior = latestByCard.get(event.cardUid);
      if (!prior || event.deviceSequence > prior.deviceSequence) latestByCard.set(event.cardUid, event);
    }
    for (const event of latestByCard.values()) {
      const restored = this.cards.get(event.baseState.id);
      if (!restored) continue;
      const now = this.clock();
      const compensated: Card = {
        ...restored,
        rev: event.result.card.rev + 1,
        mod: now,
      };
      this.put('cards', compensated);
      const patch: Extract<NonNullable<ReviewEvent['manual']>, { action: 'patch' }>['patch'] = {};
      for (const field of patchFields) {
        if (event.result.card[field] !== compensated[field]) {
          (patch as Record<string, unknown>)[field] = compensated[field] === undefined ? null : compensated[field];
        }
      }
      this.recordManualEvent(event.result.card, this.cards.get(compensated.id)!, { action: 'patch', patch, undoOfEventId: event.eventId }, now);
      const compensatedCard = this.cards.get(compensated.id);
      if (compensatedCard) this.reconcileLeechTagForCard(compensatedCard);
    }

    this.emit();
    return entry;
  }

  saveSettings(patch: Partial<Settings>) {
    this.settings = { ...this.settings, ...patch };
    this.queuePut('meta', 'settings', { key: 'settings', value: this.settings });
    this.journal('settings', 'settings');
    this.emit();
  }

  saveSyncState(patch: Partial<Collection['syncState']>) {
    this.syncState = { ...this.syncState, ...patch };
    this.queuePut('meta', 'syncState', { key: 'syncState', value: this.syncState });
  }

  saveLocalMeta(patch: Record<string, unknown>) {
    this.localMeta = { ...this.localMeta, ...patch };
    this.queuePut('meta', 'local', { key: 'local', value: this.localMeta });
  }

  /** Records for the pending journal entries, oldest first. */
  pendingChanges(limit: number): { key: string; store: string; id: string; changedAt: number; data: unknown | null }[] {
    const out = [];
    const entries = [...this.syncJournal].sort((a, b) => a[1] - b[1]).slice(0, limit);
    for (const [key, changedAt] of entries) {
      const i = key.indexOf(':');
      const store = key.slice(0, i);
      const id = key.slice(i + 1);
      let data: unknown | null;
      if (store === 'settings') data = this.settings;
      else data = this.mapFor(store as StoreName).get(Number(id)) ?? null;
      out.push({ key, store, id, changedAt, data });
    }
    return out;
  }

  /** Drops journal entries that were pushed, unless they changed again since. */
  markPushed(sent: { key: string; changedAt: number }[]) {
    for (const s of sent) if (this.syncJournal.get(s.key) === s.changedAt) this.syncJournal.delete(s.key);
    this.journalDirty = true;
    this.scheduleFlush();
  }

  // ---------- Firestore sync (issue #34) ----------

  saveFirestoreSyncState(state: FirestoreSyncState) {
    this.firestoreSyncState = state;
    this.queuePut('meta', 'firestoreSyncState', { key: 'firestoreSyncState', value: state });
  }

  getSyncConflicts(): SyncConflict[] {
    return [...this.syncConflicts];
  }

  /** The per-field merge base for a note, or null when never established. */
  getNoteBase(uid: string): NoteMergeBase | null {
    return this.noteBases.get(uid) ?? null;
  }

  setNoteBase(uid: string, base: NoteMergeBase) {
    this.noteBases.set(uid, base);
    this.queuePut('meta', 'noteBases', { key: 'noteBases', value: [...this.noteBases.entries()] });
  }

  recordSyncConflict(conflict: SyncConflict) {
    // One open conflict per (store, uid, field): a re-pull re-merges the
    // same remote doc and would otherwise record the same conflict again
    // under a fresh id on every sync. A later edit refreshes the recorded
    // values by replacing the open entry.
    this.syncConflicts = [
      ...this.syncConflicts.filter(
        (c) => c.id === conflict.id || !(c.status === 'open' && c.store === conflict.store && c.uid === conflict.uid && c.field === conflict.field),
      ),
      conflict,
    ];
    this.queuePut('meta', 'syncConflicts', { key: 'syncConflicts', value: this.syncConflicts });
    this.scheduleFlush();
  }

  /**
   * Reads the uid stashed when a row was deleted, without consuming it.
   * The tombstone push peeks during batch assembly and consumes the stash
   * (dropDeletedUid) only after the tombstone write lands: a failed write
   * must leave the stash intact for the retry, or the deletion is
   * silently lost (§7).
   */
  peekDeletedUid(store: string, id: string | number): string | undefined {
    return this.deletedUids.get(`${store}:${id}`);
  }

  dropDeletedUid(store: string, id: string | number) {
    const key = `${store}:${id}`;
    if (this.deletedUids.delete(key)) {
      this.queuePut('meta', 'deletedUids', { key: 'deletedUids', value: [...this.deletedUids] });
    }
  }

  /** Drops a journal entry without applying anything (tombstone / snapshot guard). */
  dropJournalEntry(store: string, id: string | number) {
    if (this.syncJournal.delete(`${store}:${id}`)) this.journalDirty = true;
  }

  /** True when anything is waiting to be pushed: journal entries or pending events. */
  hasPendingSync(): boolean {
    return this.pendingSyncCount() > 0;
  }

  /** Journal entries plus pending review events (the Firestore outbox). */
  pendingSyncCount(): number {
    let pending = this.syncJournal.size;
    for (const event of this.events.values()) if (event.delivery === 'pending') pending++;
    return pending;
  }

  /** Pending review events, oldest first by per-device sequence (§10). */
  pendingEvents(limit: number): ReviewEvent[] {
    return [...this.events.values()]
      .filter((event) => event.delivery === 'pending')
      .sort(
        (a, b) =>
          a.deviceSequence - b.deviceSequence ||
          a.lamport - b.lamport ||
          a.eventId.localeCompare(b.eventId),
      )
      .slice(0, limit);
  }

  /**
   * Marks events acked by the server (§4). Only acked events leave the
   * outbox; the caller passes exactly the acked ids, never the sent list.
   * A revlog row carried by an acked event is no longer pushed separately:
   * its journal entry is dropped here, since the event is the revlog
   * transport and the row will arrive on other devices through replay.
   */
  markEventsAcked(eventIds: string[]) {
    for (const eventId of eventIds) {
      const event = this.events.get(eventId);
      if (!event || event.delivery === 'acked') continue;
      this.putEvent({ ...event, delivery: 'acked' });
      const revlogId = event.result.revlog?.id;
      if (revlogId !== undefined) {
        if (this.syncJournal.delete(`revlog:${revlogId}`)) this.journalDirty = true;
      }
      this.dropJournalEntry('events', eventId);
    }
    this.scheduleFlush();
  }

  /** Lets the sync engine bracket a pull page as a remote apply (no journaling). */
  beginRemoteApply() {
    this.applyingRemote = true;
  }

  endRemoteApply() {
    this.applyingRemote = false;
  }

  /**
   * Applies one pulled Firestore record doc (design §11-lite for v1).
   * Ordering is by (rev, updatedBy), never by wall clock: a doc is applied
   * when no local row exists, when its rev is newer, or on an equal rev
   * when its writer sorts after the local row's last writer. A local row with an unpushed
   * journal entry is never overwritten — the local edit wins until pushed.
   * A deck doc for a deck inside its delete-Undo window is never applied:
   * the row is gone from the live maps but the delete is not final yet,
   * so the remote doc would resurrect it (#64).
   * Cards are special: the event log is authoritative for live cards, so a
   * card doc only materialises a missing row (fresh device) and is skipped
   * when the row exists or a delete event is in the log. Deck docs never
   * carry `today`: counters are derived from the event log locally (§13.1).
   * Returns true when the doc changed local state.
   */
  applyFirestoreRecord(store: string, data: Record<string, unknown>): boolean {
    if (!['cards', 'notes', 'notetypes', 'decks', 'configs'].includes(store)) return false;
    const uid = data.uid as string | undefined;
    if (typeof uid !== 'string' || !uid) return false;
    // A deck inside its delete-Undo window (#64): the row is gone from the
    // live maps but the delete is not real until finalize, and the remote
    // doc still exists (it was pushed before the delete). Applying it here
    // would resurrect the deck mid-window, and finalize would never
    // notice. After finalize the tombstone cleans up a late pull instead,
    // so the guard only needs the pending snapshots.
    if (store === 'decks') {
      for (const pending of this.pendingDeckDeletes.values()) {
        if (pending.decks.some((d) => d.uid === uid)) return false;
      }
    }
    if (store === 'cards') {
      const local = [...this.cards.values()].find((c) => c.uid === uid);
      if (local) return false;
      if ([...this.events.values()].some((e) => e.cardUid === uid && e.manual?.action === 'delete')) return false;
      const card = data as unknown as Card;
      if (typeof card.id !== 'number') return false;
      this.put('cards', structuredClone(card));
      return true;
    }
    const map = this.mapFor(store as StoreName);
    const local = [...map.values()].find((r) => (r as { uid?: string }).uid === uid) as
      | { id: number; rev: number; uid: string }
      | undefined;
    if (local && this.syncJournal.has(`${store}:${local.id}`)) return false;
    const incomingRev = typeof data.rev === 'number' ? data.rev : 0;
    if (local) {
      const incomingBy = typeof data.updatedBy === 'string' ? data.updatedBy : '';
      if (incomingRev < local.rev) return false;
      // Equal rev: the writer ids decide, against the local row's last
      // writer — not this device. Two devices holding different content
      // at the same rev must make the same apply/reject decision, or they
      // stay diverged permanently.
      const localBy = (local as { updatedBy?: string }).updatedBy ?? this.deviceId;
      if (incomingRev === local.rev && incomingBy <= localBy) return false;
    }
    const row = structuredClone(data) as unknown as { id: number };
    if (typeof row.id !== 'number') return false;
    if (store === 'decks' && local) {
      (row as unknown as Deck).today = (local as unknown as Deck).today;
    }
    this.put(store as StoreName, row);
    return true;
  }

  /**
   * Applies one pulled note doc with the per-field merge (§11). When the
   * note has no unpushed local edit and the remote revision is strictly
   * newer, the remote note applies wholesale (the merge against a base
   * equal to local would produce the same result). Otherwise the fields
   * merge against the base; same-field conflicts are recorded with both
   * values and the local value is kept. A merged note that takes remote
   * values is journaled only when the server does not already hold it
   * (see below). Returns whether local state changed and whether the apply
   * was wholesale: only a wholesale apply advances the merge base (the
   * last version both sides have seen); a merge keeps the old base until
   * its push is acked (see FirestoreSyncState.noteBasesPendingAdvance).
   */
  applyNoteDoc(
    remote: Note,
    base: NoteMergeBase | null,
  ): { applied: boolean; note: Note; conflicts: SyncConflict[]; wholesale: boolean } {
    const local = [...this.notes.values()].find((n) => n.uid === remote.uid);
    if (!local) {
      this.put('notes', structuredClone(remote));
      return { applied: true, note: remote, conflicts: [], wholesale: true };
    }
    const hadPending = this.syncJournal.has(`notes:${local.id}`);
    if (!hadPending && remote.rev > local.rev) {
      this.put('notes', structuredClone(remote));
      return { applied: true, note: remote, conflicts: [], wholesale: true };
    }
    if (!hadPending && remote.rev < local.rev) return { applied: false, note: local, conflicts: [], wholesale: false };
    const remoteDevice = (remote as unknown as { updatedBy?: string }).updatedBy ?? '';
    const merged = mergeNoteFields(local, remote, base, {
      localDevice: this.deviceId,
      remoteDevice,
      now: this.clock(),
    });
    for (const conflict of merged.conflicts) {
      this.recordSyncConflict(conflict);
    }
    const changed =
      JSON.stringify({ fields: merged.note.fields, tags: merged.note.tags }) !==
      JSON.stringify({ fields: local.fields, tags: local.tags });
    if (!changed) return { applied: false, note: local, conflicts: merged.conflicts, wholesale: false };
    // The merged note is journaled (pushed) exactly when the server does
    // not already hold it: a merge that only takes remote values equals the
    // remote doc, so there is nothing to push; a merge that keeps any local
    // value is new state the other device has never seen. Without this, a
    // disjoint merge (A edits field 0, B edits field 1, B's push overwrites
    // the server doc) would converge locally on A and never reach B.
    const differsFromRemote =
      JSON.stringify({ fields: merged.note.fields, tags: merged.note.tags }) !==
      JSON.stringify({ fields: remote.fields, tags: remote.tags });
    if (differsFromRemote) {
      const wasApplying = this.applyingRemote;
      this.applyingRemote = false;
      try {
        this.put('notes', merged.note);
      } finally {
        this.applyingRemote = wasApplying;
      }
    } else {
      this.put('notes', merged.note);
    }
    return { applied: true, note: merged.note, conflicts: merged.conflicts, wholesale: false };
  }

  /**
   * Applies a pulled tombstone (§7): the entity leaves the live set
   * locally and its journal entry is dropped, so a stale local copy is
   * never re-pushed. The delete event in the log remains the history;
   * when it arrives later, replay materialises the revlog rows.
   */
  applyTombstone(tombstone: { store: string; uid: string; deletedAt: number }): boolean {
    const store = tombstone.store as StoreName;
    if (!['cards', 'notes', 'notetypes', 'decks', 'configs'].includes(store)) return false;
    const map = this.mapFor(store);
    const local = [...map.values()].find((r) => (r as { uid?: string }).uid === tombstone.uid) as
      | { id: number }
      | undefined;
    if (!local) return false;
    this.remove(store, local.id);
    this.dropJournalEntry(store, local.id);
    this.dropDeletedUid(store, local.id);
    if (store === 'notes') {
      for (const cardId of this.cardsByNote.get(local.id) ?? []) {
        const card = this.cards.get(cardId);
        if (card) {
          this.remove('cards', card.id);
          this.dropJournalEntry('cards', card.id);
          this.dropDeletedUid('cards', card.id);
        }
      }
    }
    return true;
  }

  /**
   * Full snapshot guard (§7): after a >90-day offline stretch, any local
   * entity absent from the live snapshot and absent from the tombstone set
   * is treated as deleted. Removed locally, never re-pushed.
   */
  applySnapshotGuard(live: Map<string, Set<string>>, tombstoned: Set<string>): number {
    let removed = 0;
    for (const store of ['cards', 'notes', 'notetypes', 'decks', 'configs'] as const) {
      const liveUids = live.get(store);
      if (!liveUids) continue;
      const map = this.mapFor(store);
      for (const row of [...map.values()]) {
        const uid = (row as { uid?: string }).uid;
        if (typeof uid !== 'string' || liveUids.has(uid) || tombstoned.has(uid)) continue;
        const id = (row as { id: number }).id;
        this.remove(store, id);
        this.dropJournalEntry(store, id);
        this.dropDeletedUid(store, id);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Today's counter totals from the local event log (§13.1), for the
   * `counters/{day}` doc: absolute values, counted once per review by home
   * deck, with the last counted event in canonical order as the
   * counted-through marker. The day label is rollover-aware.
   */
  deriveTodayCounters(): {
    day: string;
    newDone: number;
    revDone: number;
    countedThrough: { lamport: number; deviceId: string; eventId: string } | null;
  } {
    const { totals, countedThrough } = this.countTodayReviewEvents();
    const start = dayStart(this.today, this.settings.rolloverHour);
    const d = new Date(start);
    const pad = (n: number) => String(n).padStart(2, '0');
    return {
      day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      newDone: totals.newDone,
      revDone: totals.revDone,
      countedThrough,
    };
  }

  /** Applies records from the sync server. Local changes that are newer win. */
  applyRemote(rows: { store: string; id: string; changedAt: number; data: unknown | null }[]): number {
    let applied = 0;
    this.applyingRemote = true;
    try {
      for (const r of rows) {
        const local = this.syncJournal.get(`${r.store}:${r.id}`);
        if (local !== undefined && local > r.changedAt) continue;
        if (local !== undefined) this.syncJournal.delete(`${r.store}:${r.id}`);
        if (r.store === 'settings') {
          if (r.data) {
            this.settings = { ...CLONE(DEFAULT_SETTINGS), ...(r.data as Partial<Settings>) };
            this.queuePut('meta', 'settings', { key: 'settings', value: this.settings });
          }
        } else if (r.data === null) {
          this.remove(r.store as StoreName, Number(r.id));
        } else {
          this.put(r.store as StoreName, r.data as { id: number });
        }
        applied++;
      }
    } finally {
      this.applyingRemote = false;
    }
    if (applied) {
      this.undoStack = [];
      this.emit();
    }
    return applied;
  }

  /**
   * Applies server-delivered review events idempotently, then rebuilds each
   * affected card from its complete local event history. The event store is
   * also the outbox; a pulled event is marked acknowledged in the same local
   * transaction as its derived card and revlog rows.
   */
  async applyReviewEvents(remoteEvents: readonly ReviewEvent[]): Promise<number> {
    const unique = new Map<string, ReviewEvent>();
    const payload = (event: ReviewEvent) => {
      const { delivery: _delivery, ...body } = event;
      return JSON.stringify(body);
    };
    for (const rawEvent of remoteEvents) {
      const event = this.migrateReviewEvent(rawEvent);
      if (
        event.v !== 3 ||
        !event.eventId ||
        (event.kind !== 'review' && event.kind !== 'manual') ||
        !event.cardUid ||
        event.baseState.uid !== event.cardUid ||
        event.result.card.uid !== event.cardUid ||
        !event.deckUid ||
        !event.deviceId ||
        !Number.isSafeInteger(event.deviceSequence) ||
        event.deviceSequence < 1 ||
        !Number.isSafeInteger(event.lamport) ||
        event.lamport < 1 ||
        !Number.isFinite(event.occurredAt) ||
        !Number.isSafeInteger(event.baseRev) ||
        event.baseRev < 0
      ) {
        throw new Error('A pulled review event has an invalid identity, sequence, timestamp, or schema version.');
      }
      if (
        (event.kind === 'review' &&
          (!event.sched || !Object.prototype.hasOwnProperty.call(event.sched, 'baseMemoryState') || event.rating < 1 || event.rating > 4 || !event.result.revlog)) ||
        (event.kind === 'review' &&
          (!event.sched!.schedVersion || !Number.isFinite(event.sched!.elapsedDays) || !Number.isSafeInteger(event.sched!.seedReps))) ||
        (event.kind === 'manual' && (!event.manual || event.rating !== 0 || event.sched !== null)) ||
        (event.kind === 'manual' && !['forget', 'setDueDate', 'patch', 'delete'].includes(event.manual!.action)) ||
        (event.kind === 'review' && !['fsrs', 'sm2'].includes(event.sched!.scheduler)) ||
        (event.result.revlog && (event.result.revlog.eventId !== event.eventId || event.result.revlog.deviceId !== event.deviceId || event.result.revlog.deviceSequence !== event.deviceSequence))
      ) {
        throw new Error(`Review event ${event.eventId} has an invalid operation or result envelope.`);
      }
      const duplicate = unique.get(event.eventId);
      if (duplicate && payload(duplicate) !== payload(event)) {
        throw new Error(`Conflicting payloads share review event ID ${event.eventId}.`);
      }
      if (!duplicate) unique.set(event.eventId, event);
    }
    if (!unique.size) return 0;

    let added = 0;
    this.applyingRemote = true;
    try {
      this.transact(
        'Apply review events',
        () => {
          for (const event of unique.values()) {
            const existing = this.events.get(event.eventId);
            if (existing && payload(existing) !== payload(event)) {
              throw new Error(`Conflicting payloads share review event ID ${event.eventId}.`);
            }
            if (!existing) added++;
            if (!existing || existing.delivery !== 'acked') {
              this.putEvent({ ...(existing ?? event), delivery: 'acked' });
            }
          }
          this.replayStoredEventsFor(new Set([...unique.values()].map((event) => event.cardUid)));
        },
        { undoable: false },
      );
    } finally {
      this.applyingRemote = false;
    }
    await this.flush();
    return added;
  }

  /** Replays already-stored events after cards or decks arrive in a later pull page. */
  async replayStoredEvents(): Promise<number> {
    let updated = 0;
    this.applyingRemote = true;
    try {
      this.transact(
        'Replay stored review events',
        () => {
          updated = this.replayStoredEventsFor(new Set([...this.events.values()].map((event) => event.cardUid)));
        },
        { undoable: false },
      );
    } finally {
      this.applyingRemote = false;
    }
    await this.flush();
    return updated;
  }

  private replayStoredEventsFor(cardUids: Set<string>): number {
    let updated = 0;
    const deckIdsByUid = new Map([...this.decks.values()].map((deck) => [deck.uid, deck.id]));
    for (const uid of cardUids) {
      const events = [...this.events.values()].filter((event) => event.cardUid === uid);
      if (!events.length || events.some((event) => !deckIdsByUid.has(event.deckUid))) continue;
      const card = [...this.cards.values()].find((candidate) => candidate.uid === uid);
      if (!card) {
        if (this.materializeRevlogForDeletedCard(events)) updated++;
        continue;
      }
      const replay = replayReviewEvents(card, events, (event) => deckIdsByUid.get(event.deckUid)!);
      if (replay.schedVersionBlocked) this.schedVersionBlockedCards.add(uid);
      else this.schedVersionBlockedCards.delete(uid);
      if (replay.deleted) {
        this.remove('cards', card.id);
        if (!(this.cardsByNote.get(card.noteId)?.length)) this.remove('notes', card.noteId);
        updated++;
      } else if (JSON.stringify(replay.card) !== JSON.stringify(card)) {
        // The replay rev is deterministic from the event log; a re-pull
        // that replays the same log must not bump it. Without preserveRev,
        // stampIdentity would bump on every re-pull (incoming rev == stored
        // rev) and the rev would oscillate instead of converging.
        this.put('cards', replay.card, { preserveRev: true });
        updated++;
      }
      const existingByEventId = new Map([...this.revlog.values()].map((row) => [row.eventId, row]));
      for (const replayed of replay.revlogs) {
        const existing = existingByEventId.get(replayed.eventId);
        const row: Revlog = {
          ...replayed,
          id: existing?.id ?? this.newId(),
          cardId: card.id,
        };
        if (!existing || JSON.stringify(existing) !== JSON.stringify(row)) {
          this.put('revlog', row);
          existingByEventId.set(row.eventId, row);
        }
      }
      this.reconcileLeechTag(card, replay);
    }
    this.reconcileTodayCounters();
    return updated;
  }

  /**
   * Adds or removes the leech tag on a note from a card's replayed events.
   * A tag is removed only when a leech event for this card was compensated
   * by undo and no sibling card of the note still has an uncompensated
   * leech review; a manually-added tag survives when no leech event exists
   * for this card at all.
   */
  private reconcileLeechTag(card: Card, replay: ReplayResult) {
    const note = this.notes.get(card.noteId);
    if (!note) return;
    if (replay.leechEventIds.length) {
      if (!note.tags.some((tag) => tag.toLowerCase() === 'leech')) {
        const latestLeech = replay.leechEventIds
          .map((eventId) => this.events.get(eventId))
          .filter((event): event is ReviewEvent => !!event)
          .reduce((latest, event) => Math.max(latest, event.occurredAt), 0);
        this.put('notes', { ...note, tags: [...note.tags, 'leech'], mod: latestLeech || note.mod });
      }
      return;
    }
    if (!replay.compensatedLeechEventIds.length) return;
    if (!note.tags.some((tag) => tag.toLowerCase() === 'leech')) return;
    const compensated = compensatedEventIds([...this.events.values()]);
    const siblingHasLeech = [...this.events.values()].some((event) => {
      if (event.kind !== 'review' || !event.result.leech || compensated.has(event.eventId)) return false;
      const sibling = [...this.cards.values()].find((c) => c.uid === event.cardUid);
      return !!sibling && sibling.noteId === card.noteId && sibling.uid !== card.uid;
    });
    if (siblingHasLeech) return;
    const latestCompensated = replay.compensatedLeechEventIds
      .map((eventId) => this.events.get(eventId))
      .filter((event): event is ReviewEvent => !!event)
      .reduce((latest, event) => Math.max(latest, event.occurredAt), 0);
    this.put('notes', {
      ...note,
      tags: note.tags.filter((tag) => tag.toLowerCase() !== 'leech'),
      mod: latestCompensated || note.mod,
    });
  }

  /**
   * Replays one card's stored events and reconciles its leech tag. Used
   * after undo appends a compensation event; a divergent base state leaves
   * the tag for the next successful replay instead of failing the undo.
   */
  private reconcileLeechTagForCard(card: Card) {
    const deckIdsByUid = new Map([...this.decks.values()].map((deck) => [deck.uid, deck.id]));
    const events = [...this.events.values()].filter((event) => event.cardUid === card.uid);
    if (!events.length || events.some((event) => !deckIdsByUid.has(event.deckUid))) return;
    try {
      const replay = replayReviewEvents(card, events, (event) => deckIdsByUid.get(event.deckUid)!);
      this.reconcileLeechTag(card, replay);
    } catch (error) {
      if (!(error instanceof ReplayBaseConflictError)) throw error;
    }
  }

  /**
   * Reconciles today's deck counters from the review event log (SYNC_TEST_PLAN
   * §3.2): a remote review increments the home deck's counters exactly as a
   * local answer would, so two devices that applied the same events agree on
   * today's counts. Derived only from today's review events (by occurredAt
   * day); New counts as newDone, Review as revDone, Learning/Relearning as
   * neither, matching answer(). Custom-study extras are preserved, and a deck
   * with no counted events today is reset to zero, which also repairs a
   * corrupted counter (§3.3).
   *
   * A review undone by a patch compensation (undoOfEventId) is excluded:
   * the review event stays in the append-only log, but the card is back in
   * its pre-review state and the undo already restored the deck counter, so
   * counting it again on replay would resurrect a count for an answer that
   * no longer stands. The compensated set is computed once per call from the
   * full log, reusing the same compensatedEventIds() replay.ts uses for
   * compensated leech reviews.
   *
   * Undo is one-way: undo() runs outside transact and pushes nothing onto
   * the undo stack, so there is no undo-of-undo operation and a compensated
   * review never counts again. To "redo" an undone answer, answer the card
   * again: that creates a fresh review event with a new eventId, which
   * counts normally while the original stays excluded.
   */
  /**
   * Counts today's review events once each: per deck (home deck plus
   * parents, as the deck screen shows) and as global totals (by home deck
   * only, so a review is never counted twice). The counted-through marker
   * is the last counted event in canonical Lamport order. Shared by
   * reconcileTodayCounters (local deck counters) and deriveTodayCounters
   * (the Firestore `counters/{day}` doc, §13.1).
   */
  private countTodayReviewEvents(): {
    counts: Map<number, { newDone: number; revDone: number }>;
    totals: { newDone: number; revDone: number };
    countedThrough: { lamport: number; deviceId: string; eventId: string } | null;
  } {
    const today = this.today;
    const rolloverHour = this.settings.rolloverHour;
    const deckIdsByUid = new Map([...this.decks.values()].map((deck) => [deck.uid, deck.id]));
    const compensated = compensatedEventIds([...this.events.values()]);
    const counts = new Map<number, { newDone: number; revDone: number }>();
    const totals = { newDone: 0, revDone: 0 };
    let countedThrough: { lamport: number; deviceId: string; eventId: string } | null = null;
    const counted = orderByLamport(
      [...this.events.values()].filter((event) => {
        if (event.kind !== 'review') return false;
        if (compensated.has(event.eventId)) return false;
        if (dayOf(event.occurredAt, rolloverHour) !== today) return false;
        if (event.baseState.state !== CardState.New && event.baseState.state !== CardState.Review) return false;
        return deckIdsByUid.has(event.deckUid) && this.decks.has(deckIdsByUid.get(event.deckUid)!);
      }),
    );
    for (const event of counted) {
      const deck = this.decks.get(deckIdsByUid.get(event.deckUid)!);
      if (!deck) continue;
      if (event.baseState.state === CardState.New) totals.newDone++;
      else totals.revDone++;
      for (const d of [deck, ...this.parentDecks(deck)]) {
        const c = counts.get(d.id) ?? { newDone: 0, revDone: 0 };
        if (event.baseState.state === CardState.New) c.newDone++;
        else c.revDone++;
        counts.set(d.id, c);
      }
      countedThrough = { lamport: event.lamport, deviceId: event.deviceId, eventId: event.eventId };
    }
    return { counts, totals, countedThrough };
  }

  private reconcileTodayCounters() {
    const { counts } = this.countTodayReviewEvents();
    for (const deck of this.decks.values()) {
      const t = this.deckToday(deck);
      const c = counts.get(deck.id) ?? { newDone: 0, revDone: 0 };
      if (t.newDone !== c.newDone || t.revDone !== c.revDone) {
        this.put('decks', { ...deck, today: { ...t, newDone: c.newDone, revDone: c.revDone } });
      }
    }
  }

  /**
   * Materializes revlog rows for a card whose row is gone (deleted locally
   * or by a synced delete). A review that arrived after the delete still
   * gets its revlog row: the event is stored in the log AND in the revlog
   * (history preserved) but is not applied to any live card, and the card
   * stays deleted (design §6.3.6, SYNC_TEST_PLAN §6.6). Rows are keyed by
   * eventId, so re-delivery adds nothing. Returns true when at least one
   * row was added or changed.
   *
   * The row needs a local numeric cardId. Prefer one already materialized
   * for this card; otherwise use the delete event's result.card.id — the
   * deleter's snapshot of the card, which is the local id when the delete
   * was made on this device. Never the review event's own card id: the
   * originator's numeric id is meaningless on this device.
   */
  private materializeRevlogForDeletedCard(events: ReviewEvent[]): boolean {
    const deleteEvent = events.find((event) => event.manual?.action === 'delete');
    if (!deleteEvent) return false;
    const existingByEventId = new Map([...this.revlog.values()].map((row) => [row.eventId, row]));
    const localCardId =
      events.map((event) => existingByEventId.get(event.eventId)).find((row): row is Revlog => !!row)?.cardId
      ?? deleteEvent.result.card.id;
    let materialized = false;
    for (const event of events) {
      const template = event.result.revlog;
      if (!template) continue;
      const existing = existingByEventId.get(event.eventId);
      const row: Revlog = {
        ...template,
        id: existing?.id ?? this.newId(),
        cardId: localCardId,
        occurredAt: event.occurredAt,
        eventId: event.eventId,
        deviceId: event.deviceId,
        deviceSequence: event.deviceSequence,
        v: template.v,
      };
      if (!existing || JSON.stringify(existing) !== JSON.stringify(row)) {
        this.put('revlog', row);
        existingByEventId.set(row.eventId, row);
        materialized = true;
      }
    }
    return materialized;
  }

  // ---------- time ----------

  get today(): number {
    return dayOf(this.clock(), this.settings.rolloverHour);
  }

  dayStart(day: number) {
    return dayStart(day, this.settings.rolloverHour);
  }

  /** Unburies cards buried on a previous day. */
  checkDayRollover() {
    const today = this.today;
    const toUnbury = [...this.cards.values()].filter((c) => c.buried && (c.buriedDay ?? 0) < today);
    if (!toUnbury.length) return;
    this.transact(
      'Unbury',
      () => {
        for (const c of toUnbury) {
          const baseState = CLONE(c);
          const now = this.clock();
          this.put('cards', { ...c, buried: 0, buriedDay: undefined, mod: now });
          this.recordManualEvent(
            baseState,
            this.cards.get(c.id)!,
            { action: 'patch', patch: { buried: 0, buriedDay: null } },
            now,
          );
        }
      },
      { undoable: false },
    );
  }

  // ---------- decks ----------

  deckByName(name: string): Deck | undefined {
    const lower = name.toLowerCase();
    for (const d of this.decks.values()) if (d.name.toLowerCase() === lower) return d;
    return undefined;
  }

  sortedDecks(): Deck[] {
    return [...this.decks.values()].sort((a, b) => compareDeckNames(a.name, b.name));
  }

  childDecks(deck: Deck): Deck[] {
    const prefix = deck.name + '::';
    return this.sortedDecks().filter(
      (d) => d.name.startsWith(prefix) && !d.name.slice(prefix.length).includes('::'),
    );
  }

  /** The deck and all its descendants. */
  deckAndChildren(deckId: number): Deck[] {
    const deck = this.decks.get(deckId);
    if (!deck) return [];
    const prefix = deck.name + '::';
    return this.sortedDecks().filter((d) => d.id === deckId || d.name.startsWith(prefix));
  }

  parentDecks(deck: Deck): Deck[] {
    const parts = deck.name.split('::');
    const out: Deck[] = [];
    for (let i = parts.length - 1; i > 0; i--) {
      const p = this.deckByName(parts.slice(0, i).join('::'));
      if (p) out.push(p);
    }
    return out;
  }

  /** Finds or creates a deck by full name, creating missing parents. A
   * colour, when given, is stored on the leaf deck only; parents keep the
   * colour derived from their id. */
  getOrCreateDeck(name: string, configId = DEFAULT_CONFIG_ID, color?: string): Deck {
    const clean = name
      .split('::')
      .map((p) => p.trim())
      .filter(Boolean)
      .join('::');
    const existing = this.deckByName(clean);
    if (existing) return existing;
    return this.transact('Add deck', () => {
      const parts = clean.split('::');
      let deck: Deck | undefined;
      for (let i = 1; i <= parts.length; i++) {
        const n = parts.slice(0, i).join('::');
        deck = this.deckByName(n);
        if (!deck) {
          deck = {
            id: this.newId(),
            uid: newUuid(),
            rev: 1,
            v: SCHEMA_VERSION,
            name: n,
            configId,
            ...(i === parts.length && color ? { color } : {}),
            mod: this.clock(),
          };
          this.put('decks', deck);
        }
      }
      return deck!;
    });
  }

  renameDeck(deckId: number, newName: string) {
    const deck = this.decks.get(deckId);
    if (!deck) return;
    const clean = newName
      .split('::')
      .map((p) => p.trim())
      .filter(Boolean)
      .join('::');
    if (!clean || clean === deck.name) return;
    if (this.deckByName(clean)) throw new Error('A deck with that name already exists');
    this.transact('Rename deck', () => {
      const old = deck.name;
      for (const d of this.deckAndChildren(deckId)) {
        this.put('decks', { ...d, name: clean + d.name.slice(old.length), mod: this.clock() });
      }
      // Make sure parents exist.
      const parts = clean.split('::');
      for (let i = 1; i < parts.length; i++) this.getOrCreateDeck(parts.slice(0, i).join('::'));
    });
  }

  deleteDeck(deckId: number) {
    // Card deletion is final (see deleteCardsAndOrphanNotes), so the whole
    // deck delete is not undoable either: undo could not restore the cards.
    const subtree = this.deckAndChildren(deckId);
    const subtreeIds = new Set(subtree.map((d) => d.id));
    this.transact(
      'Delete deck',
      () => {
      // Empty filtered decks first, for the same reason as
      // beginDeckDelete: a home deck sorting after its filtered deck
      // would otherwise be deleted before the filtered deck empties into
      // it, stranding cards with a deckId pointing at a deleted deck.
      for (const d of subtree) if (d.dyn) this.emptyFiltered(d.id);
      // Cards owned by the subtree but claimed by a filtered deck outside
      // it would otherwise be left with a dead odid (#135): they belong
      // to the deleted deck, so they are deleted with it.
      const claimed = [...this.cards.values()].filter(
        (c) => c.odid !== undefined && subtreeIds.has(c.odid) && !subtreeIds.has(c.deckId),
      );
      this.deleteCardsAndOrphanNotes(claimed.map((c) => c.id));
      for (const d of [...subtree].reverse()) {
        const cards = [...this.cards.values()].filter((c) => c.deckId === d.id);
        this.deleteCardsAndOrphanNotes(cards.map((c) => c.id));
        if (d.id === DEFAULT_DECK_ID) {
          // The default deck is required by the collection, but it may have
          // been renamed by the user. Deleting it clears its cards and
          // descendants, then restores its canonical name so it does not
          // survive as an apparently deleted empty deck in pickers.
          if (d.name !== 'Default') {
            this.put('decks', { ...d, name: 'Default', mod: this.clock() });
          }
          continue;
        }
        this.remove('decks', d.id);
      }
      },
      { undoable: false },
    );
  }

  /**
   * Deck delete with Undo (#125): phase 1 of a two-phase delete. The deck
   * subtree leaves the live maps immediately, so every screen (Decks,
   * Browse, Stats, study) stops showing it at once, but no delete events
   * are recorded and nothing is journaled for sync yet — the delete is
   * not real until the Undo window expires. Returns false when the deck
   * does not exist or already has a pending delete.
   *
   * This is deliberately not the generic undo stack: the toast's Undo must
   * restore exactly this deck, never whatever unrelated action happens to
   * sit on top of the stack (the old menu's bug, #113).
   */
  beginDeckDelete(deckId: number): boolean {
    const subtree = this.deckAndChildren(deckId);
    if (!subtree.length || this.pendingDeckDeletes.has(deckId)) return false;
    const subtreeIds = new Set(subtree.map((d) => d.id));
    const cards = [...this.cards.values()].filter((c) => subtreeIds.has(c.deckId));
    // Cards owned by the subtree but claimed by a filtered deck outside
    // it: their deckId is the outside deck, so the filter above misses
    // them, and deleting without them would leave a dead odid (#135).
    // They stay live in that deck during the window and are resolved at
    // finalize (deleted with the deck) or cancel (restored to the deck).
    const claimedCards = [...this.cards.values()].filter(
      (c) => c.odid !== undefined && subtreeIds.has(c.odid) && !subtreeIds.has(c.deckId),
    );
    const noteIds = new Set([...cards, ...claimedCards].map((c) => c.noteId));
    const notes = [...noteIds].map((id) => this.notes.get(id)).filter((n): n is Note => !!n);
    const deletedCardIds: number[] = [];
    const orphanedNoteIds: number[] = [];
    const pending: PendingDeckDelete = {
      deckId,
      deletedAt: this.clock(),
      decks: subtree.map((d) => CLONE(d)),
      cards: cards.map((c) => CLONE(c)),
      notes: notes.map((n) => CLONE(n)),
      claimedCards: claimedCards.map((c) => CLONE(c)),
      deletedCardIds,
      orphanedNoteIds,
    };
    this.transact(
      'Delete deck',
      () => {
        // Empty every filtered deck in the subtree first. A filtered
        // deck's cards return home unconditionally, and a home deck that
        // sorts after the filtered deck would be deleted before it in the
        // reverse loop below; emptying first guarantees the returned cards
        // land in a live deck and are then deleted with it, instead of
        // being stranded with a deckId pointing at a deleted deck (#134
        // review: nested filtered deck inside a deleted parent).
        for (const d of subtree) if (d.dyn) this.emptyFiltered(d.id);
        for (const d of [...subtree].reverse()) {
          // Cards still in the deck after emptyFiltered are the ones this
          // delete destroys; a filtered deck's cards returned home instead.
          for (const c of [...this.cards.values()].filter((c) => c.deckId === d.id)) {
            // A card claimed by this deck whose home deck has its own
            // pending delete belongs to that delete, not this one (#135
            // review): the owning delete resolves it at finalize (deleted
            // with the deck) or cancel (restored home / to this deck).
            // Sweeping it here would remove it from the live maps while
            // the owning delete's finalize looks it up by a deck uid this
            // pending does not hold, so the card would vanish with no
            // delete event and no journal removal. Deleting a filtered
            // deck never deletes cards, so leaving it claimed is the
            // correct no-op for this delete.
            if (c.odid !== undefined && this.pendingDeckDeletes.has(c.odid)) continue;
            deletedCardIds.push(c.id);
            this.remove('cards', c.id, { journal: false });
          }
          if (d.id === DEFAULT_DECK_ID) {
            if (d.name !== 'Default') {
              this.put('decks', { ...d, name: 'Default', mod: this.clock() });
            }
            continue;
          }
          this.remove('decks', d.id, { journal: false });
        }
        for (const nid of noteIds) {
          if (!(this.cardsByNote.get(nid)?.length)) {
            orphanedNoteIds.push(nid);
            this.remove('notes', nid, { journal: false });
          }
        }
      },
      { undoable: false },
    );
    this.pendingDeckDeletes.set(deckId, pending);
    this.persistPendingDeckDeletes();
    this.pendingDeckDeleteTimers.set(deckId, setTimeout(() => this.finalizeDeckDelete(deckId), DELETE_UNDO_MS));
    return true;
  }

  /**
   * Cancels a pending deck delete (#125): restores the deck, its cards
   * (with scheduling state intact) and its notes from the snapshot. Only
   * records that are missing or differ from the snapshot are written back,
   * so a note shared with a surviving card is left alone. Returns false
   * when nothing was pending for this deck.
   */
  cancelDeckDelete(deckId: number): boolean {
    const pending = this.pendingDeckDeletes.get(deckId);
    if (!pending) return false;
    const timer = this.pendingDeckDeleteTimers.get(deckId);
    if (timer !== undefined) clearTimeout(timer);
    this.pendingDeckDeleteTimers.delete(deckId);
    this.pendingDeckDeletes.delete(deckId);
    this.persistPendingDeckDeletes();
    this.transact(
      'Restore deck',
      () => {
        for (const deck of pending.decks) this.restoreRecord('decks', deck);
        // A card this delete never removed that is missing live was deleted
        // outright during the window (or by another delete that finalized
        // first — #135 review: overlapping deletes, finalize-home then
        // cancel-filtered). Deletion is final; restoring it would
        // resurrect a card that already has a delete event.
        for (const card of pending.cards) {
          if (!this.cards.has(card.id) && this.hasManualDeleteEvent(card.uid)) continue;
          this.restoreRecord('cards', card);
        }
        // Claimed cards (#135) stayed live during the window, so unlike
        // the subtree cards they may have been acted on: re-homed, emptied
        // out of their filtered deck, or deleted outright.
        // - Deleted during the window: deletion is final; restoring it
        //   would resurrect a card that already has a delete event.
        // - Re-homed to a surviving deck: it belongs there now; leave it.
        // - Still owned by this subtree: put it back where the snapshot
        //   had it — the filtered deck it was claimed by — unless that
        //   deck was itself deleted during the window, in which case it
        //   returns home (the home deck was just restored above).
        //   A card already sitting in that placement is left alone, so a
        //   review answered during the window keeps its scheduling.
        const subtreeIds = new Set(pending.decks.map((d) => d.id));
        for (const snap of pending.claimedCards ?? []) {
          const live = this.cards.get(snap.id);
          if (!live) continue;
          const homeId = live.odid ?? live.deckId;
          if (homeId === undefined || !subtreeIds.has(homeId)) continue;
          const target = this.decks.has(snap.deckId) ? CLONE(snap) : this.returnHome(CLONE(snap));
          // Displacement is a deckId/odid change (emptied, or re-claimed
          // by another deck); odue alone is not compared, so a review
          // answered during the window keeps its scheduling.
          if (live.deckId !== target.deckId || live.odid !== target.odid) {
            this.put('cards', target);
          }
        }
        // A note that still exists live was never removed: a surviving
        // card references it. It needs no restoring, and restoring it
        // would clobber an edit made through that card during the window.
        // A note with no live card left referencing it was orphaned by a
        // delete that finalized first; restoring it would bring back a
        // note with no cards.
        for (const note of pending.notes) {
          if (!this.notes.has(note.id) && this.cardsByNote.get(note.id)?.length) this.restoreRecord('notes', note);
        }
      },
      { undoable: false },
    );
    return true;
  }

  private restoreRecord<T extends { id: number }>(store: StoreName, snapshot: T) {
    const live = this.mapFor(store).get(snapshot.id) as T | undefined;
    if (!live || JSON.stringify(live) !== JSON.stringify(snapshot)) {
      this.put(store, CLONE(snapshot));
    }
  }

  /** True when a manual 'delete' event already exists for this card uid: the card was deleted outright (or by another finalized deck delete) and a cancel must not resurrect it. */
  private hasManualDeleteEvent(cardUid: string): boolean {
    for (const event of this.events.values()) {
      if (event.cardUid === cardUid && event.manual?.action === 'delete') return true;
    }
    return false;
  }

  private persistPendingDeckDeletes() {
    this.queuePut('meta', 'pendingDeckDeletes', { key: 'pendingDeckDeletes', value: [...this.pendingDeckDeletes.values()] });
  }

  /**
   * Phase 2 of a deck delete (#125): makes a pending delete final. Records
   * exactly the manual 'delete' events and sync journal entries an
   * immediate delete would have recorded — same event shape, same
   * occurredAt (the confirm time) — so replay and the sync transport see
   * nothing different from a delete performed at confirm time. Returns
   * false when nothing was pending for this deck.
   */
  finalizeDeckDelete(deckId: number): boolean {
    const pending = this.pendingDeckDeletes.get(deckId);
    if (!pending) return false;
    const timer = this.pendingDeckDeleteTimers.get(deckId);
    if (timer !== undefined) clearTimeout(timer);
    this.pendingDeckDeleteTimers.delete(deckId);
    this.pendingDeckDeletes.delete(deckId);
    this.persistPendingDeckDeletes();
    const deckUidById = new Map(pending.decks.map((d) => [d.id, d.uid]));
    const deletedCards = pending.cards
      .filter((c) => pending.deletedCardIds.includes(c.id))
      .sort((a, b) => a.uid.localeCompare(b.uid));
    this.transact(
      'Delete deck',
      () => {
        for (const c of deletedCards) {
          const deckUid = deckUidById.get(c.odid ?? c.deckId);
          if (!deckUid) continue;
          const revlog = this.addRevlog({
            cardId: c.id,
            occurredAt: pending.deletedAt,
            ease: 0,
            ivl: 0,
            lastIvl: c.ivl,
            factor: 0,
            time: 0,
            type: RevlogType.Manual,
          });
          this.recordManualEvent(CLONE(c), CLONE(c), { action: 'delete' }, pending.deletedAt, revlog, deckUid);
          this.journalRemoval('cards', c.id, c.uid);
        }
        // Claimed cards (#135): owned by the deleted subtree but still live
        // in a filtered deck outside it. Each one that still belongs to
        // the subtree is deleted exactly like a subtree card — same manual
        // delete event shape, same occurredAt, same journal removal — so
        // replay and the sync transport see nothing different from a
        // delete performed at confirm time. A card the user re-homed during
        // the window (its odid now points at a surviving deck) survives,
        // and one emptied into its dead home deck during the window is
        // deleted too: it has no home left.
        const subtreeIds = new Set(pending.decks.map((d) => d.id));
        const claimedNoteIds = new Set<number>();
        for (const snap of (pending.claimedCards ?? []).slice().sort((a, b) => a.uid.localeCompare(b.uid))) {
          const live = this.cards.get(snap.id);
          if (!live) continue;
          const homeId = live.odid ?? live.deckId;
          if (homeId === undefined || !subtreeIds.has(homeId)) continue;
          const deckUid = deckUidById.get(snap.odid ?? snap.deckId);
          if (!deckUid) continue;
          claimedNoteIds.add(live.noteId);
          const revlog = this.addRevlog({
            cardId: snap.id,
            occurredAt: pending.deletedAt,
            ease: 0,
            ivl: 0,
            lastIvl: snap.ivl,
            factor: 0,
            time: 0,
            type: RevlogType.Manual,
          });
          this.recordManualEvent(CLONE(snap), CLONE(snap), { action: 'delete' }, pending.deletedAt, revlog, deckUid);
          this.remove('cards', live.id, { journal: false });
          this.journalRemoval('cards', live.id, live.uid);
        }
        for (const nid of claimedNoteIds) {
          if (this.cardsByNote.get(nid)?.length) continue;
          const note = pending.notes.find((n) => n.id === nid) ?? this.notes.get(nid);
          if (!note) continue;
          this.remove('notes', nid, { journal: false });
          this.journalRemoval('notes', nid, note.uid);
        }
        for (const nid of pending.orphanedNoteIds) {
          const note = pending.notes.find((n) => n.id === nid);
          if (note) this.journalRemoval('notes', nid, note.uid);
        }
        for (const d of pending.decks) {
          if (d.id !== DEFAULT_DECK_ID) this.journalRemoval('decks', d.id, d.uid);
        }
        // A sync pull inside the Undo window can resurrect rows this delete
        // already removed (#64): the remote docs still exist (pushed before
        // the delete), and a pulled record cannot tell a deleted row from a
        // missing one. The sync side is already recorded above, so remove
        // any resurrected row again, local-only, and the next push sees the
        // deletion instead of an upsert. Only cards this delete actually
        // destroyed (deletedCardIds) are re-removed: a card another pending
        // delete owns, or one re-homed to a surviving deck during the
        // window, is left alone.
        for (const d of pending.decks) {
          if (d.id === DEFAULT_DECK_ID) continue;
          if (this.decks.has(d.id)) this.remove('decks', d.id, { journal: false });
        }
        for (const cid of pending.deletedCardIds) {
          const live = this.cards.get(cid);
          if (!live) continue;
          const homeId = live.odid ?? live.deckId;
          if (homeId === undefined || !subtreeIds.has(homeId)) continue;
          this.remove('cards', cid, { journal: false });
        }
      },
      { undoable: false },
    );
    return true;
  }

  setDeckCollapsed(deckId: number, collapsed: boolean) {
    const d = this.decks.get(deckId);
    if (d) this.transact('Collapse', () => this.put('decks', { ...d, collapsed }), { undoable: false });
  }

  configFor(deckId: number): DeckConfig {
    const deck = this.decks.get(deckId);
    return this.configs.get(deck?.configId ?? DEFAULT_CONFIG_ID) ?? this.configs.get(DEFAULT_CONFIG_ID)!;
  }

  configForCard(card: Card): DeckConfig {
    return this.configFor(card.odid ?? card.deckId);
  }

  saveConfig(conf: DeckConfig) {
    this.transact('Deck options', () => this.put('configs', { ...conf, mod: this.clock() }));
  }

  addConfig(name: string, base?: DeckConfig): DeckConfig {
    const conf: DeckConfig = {
      ...CLONE(base ?? { ...DEFAULT_CONFIG, id: 0, uid: newUuid(), rev: 1, v: SCHEMA_VERSION, name: '', mod: 0 }),
      id: this.newId(),
      // A cloned preset is a new entity: fresh uid and a fresh revision history.
      uid: newUuid(),
      rev: 1,
      name,
      mod: this.clock(),
    };
    this.transact('Add preset', () => this.put('configs', conf));
    return conf;
  }

  removeConfig(configId: number) {
    if (configId === DEFAULT_CONFIG_ID) return;
    this.transact('Remove preset', () => {
      for (const d of this.decks.values()) {
        if (d.configId === configId) this.put('decks', { ...d, configId: DEFAULT_CONFIG_ID });
      }
      this.remove('configs', configId);
    });
  }

  setDeckConfig(deckId: number, configId: number, includeChildren = false) {
    this.transact('Set preset', () => {
      const targets = includeChildren ? this.deckAndChildren(deckId) : [this.decks.get(deckId)!];
      for (const d of targets) if (!d.dyn) this.put('decks', { ...d, configId });
    });
  }

  saveDeck(deck: Deck) {
    this.transact('Edit deck', () => this.put('decks', { ...deck, mod: this.clock() }));
  }

  private deckToday(deck: Deck) {
    const today = this.today;
    if (deck.today?.day === today) return deck.today;
    return { day: today, newDone: 0, revDone: 0, newExtra: 0, revExtra: 0 };
  }

  /** Custom study: extend today's limits for a deck. */
  extendLimits(deckId: number, extraNew: number, extraRev: number) {
    const deck = this.decks.get(deckId);
    if (!deck) return;
    this.transact('Custom study', () => {
      const t = this.deckToday(deck);
      this.put('decks', {
        ...deck,
        today: { ...t, newExtra: t.newExtra + extraNew, revExtra: t.revExtra + extraRev },
      });
    });
  }

  // ---------- queues & counts ----------

  private deckCardIndex(): Map<number, Card[]> {
    if (this.cardsByDeck) return this.cardsByDeck;
    const m = new Map<number, Card[]>();
    for (const c of this.cards.values()) {
      const list = m.get(c.deckId);
      if (list) list.push(c);
      else m.set(c.deckId, [c]);
    }
    this.cardsByDeck = m;
    return m;
  }

  private gather(deck: Deck, memo: Map<number, Gathered>, session?: StudySession): Gathered {
    const cached = memo.get(deck.id);
    if (cached) return cached;
    const today = this.today;
    const now = this.clock();
    const dayEnd = this.dayStart(today + 1);
    const conf = this.configFor(deck.id);
    const own = this.deckCardIndex().get(deck.id) ?? [];
    let news: Card[] = [];
    let reviews: Card[] = [];
    let learn: Card[] = [];

    if (deck.dyn && !deck.dyn.reschedule) {
      // Preview deck: every card is shown once; "again" holds it back briefly.
      for (const c of own) {
        if (c.suspended || c.buried) continue;
        const hold = session?.previewHold.get(c.id);
        if (hold !== undefined) learn.push({ ...c, due: hold });
        else if (c.state === CardState.New) news.push(c);
        else reviews.push(c);
      }
      learn.sort((a, b) => a.due - b.due);
      const r = { news, reviews, learn };
      memo.set(deck.id, r);
      return r;
    }

    for (const c of own) {
      if (c.suspended || c.buried) continue;
      if (c.state === CardState.New) news.push(c);
      else if (c.state === CardState.Review) {
        if (c.due <= today || (deck.dyn && c.odid !== undefined)) reviews.push(c);
      } else if (c.due < dayEnd) learn.push(c);
    }
    const hash = (id: number) => ((Math.imul(id | 0, 2654435761) ^ today) >>> 0) % 1000003;
    if (conf.newOrder === 'random' && !deck.dyn) news.sort((a, b) => hash(a.id) - hash(b.id));
    else if (!deck.dyn) news.sort((a, b) => a.due - b.due || a.ord - b.ord);

    for (const child of this.childDecks(deck)) {
      const g = this.gather(child, memo, session);
      news = news.concat(g.news);
      reviews = reviews.concat(g.reviews);
      learn = learn.concat(g.learn);
    }
    if (!deck.dyn) {
      // Shuffles are keyed by card id and day, so the order is stable within a day.
      if (conf.newGather === 'random') news.sort((a, b) => hash(a.id) - hash(b.id));
      if (conf.reviewSort === 'random') reviews.sort((a, b) => hash(a.id) - hash(b.id));
      else reviews.sort((a, b) => a.due - b.due || hash(a.id) - hash(b.id));
    }
    learn.sort((a, b) => a.due - b.due);

    if (!deck.dyn) {
      const t = this.deckToday(deck);
      const revLeft = Math.max(0, conf.revPerDay - t.revDone + t.revExtra);
      reviews = reviews.slice(0, revLeft);
      let newLeft = Math.max(0, conf.newPerDay - t.newDone + t.newExtra);
      if (!this.settings.newIgnoresReviewLimit) newLeft = Math.min(newLeft, Math.max(0, revLeft - reviews.length));
      news = news.slice(0, newLeft);
    }
    void now;
    const r = { news, reviews, learn };
    memo.set(deck.id, r);
    return r;
  }

  counts(deckId: number, session?: StudySession): Counts {
    const deck = this.decks.get(deckId);
    if (!deck) return { new: 0, learn: 0, review: 0 };
    const g = this.gather(deck, new Map(), session);
    return { new: g.news.length, learn: g.learn.length, review: g.reviews.length };
  }

  deckTree(): DeckNode[] {
    const memo = new Map<number, Gathered>();
    const totals = new Map<number, number>();
    for (const c of this.cards.values()) totals.set(c.deckId, (totals.get(c.deckId) ?? 0) + 1);
    const build = (deck: Deck, depth: number): DeckNode => {
      const g = this.gather(deck, memo);
      const children = this.childDecks(deck).map((d) => build(d, depth + 1));
      return {
        deck,
        label: deck.name.split('::').pop()!,
        depth,
        children,
        counts: { new: g.news.length, learn: g.learn.length, review: g.reviews.length },
        total: (totals.get(deck.id) ?? 0) + children.reduce((s, c) => s + c.total, 0),
      };
    };
    const roots = this.sortedDecks().filter((d) => !d.name.includes('::'));
    const tree = roots.map((d) => build(d, 0));
    // Hide the empty Default deck once other decks exist, as Anki does.
    return tree.filter((n) => !(n.deck.id === DEFAULT_DECK_ID && n.total === 0 && tree.length > 1));
  }

  startSession(deckId: number): StudySession {
    this.checkDayRollover();
    this.saveSettings({ currentDeckId: deckId });
    return { deckId, answered: 0, recalled: 0, sinceNew: 0, previewHold: new Map(), startedAt: this.clock() };
  }

  nextCard(session: StudySession): NextCard {
    const deck = this.decks.get(session.deckId);
    if (!deck) return { kind: 'done' };
    const now = this.clock();
    const { news, reviews, learn } = this.gather(deck, new Map(), session);
    const notLast = (list: Card[]) =>
      list.length > 1 && list[0].id === session.lastCardId ? list[1] : list[0];

    const dueLearn = learn.filter((c) => c.due <= now);
    if (dueLearn.length) return { kind: 'card', card: this.cards.get(notLast(dueLearn).id)!, queue: 'learn' };

    const conf = this.configFor(deck.id);
    if (news.length || reviews.length) {
      let pickNew: boolean;
      if (!reviews.length) pickNew = true;
      else if (!news.length) pickNew = false;
      else if (conf.newMix === 'before') pickNew = true;
      else if (conf.newMix === 'after') pickNew = false;
      else {
        const every = (reviews.length + news.length) / news.length;
        pickNew = session.sinceNew + 1 >= every;
      }
      const card = pickNew ? news[0] : reviews[0];
      return { kind: 'card', card: this.cards.get(card.id)!, queue: pickNew ? 'new' : 'review' };
    }

    const ahead = learn.filter((c) => c.due <= now + this.settings.learnAheadMins * 60_000);
    if (ahead.length) return { kind: 'card', card: this.cards.get(notLast(ahead).id)!, queue: 'learn' };
    if (learn.length) return { kind: 'wait', until: learn[0].due };
    return { kind: 'done' };
  }

  schedContext(card: Card): SchedContext {
    return {
      now: this.clock(),
      today: this.today,
      rolloverHour: this.settings.rolloverHour,
      conf: this.configForCard(card),
      scheduler: this.settings.scheduler,
      fuzz: this.settings.fuzz,
      fuzzSeed: card.uid,
    };
  }

  /**
   * First `limit` cards in the order the study session would serve them,
   * for the deck detail "Up next" list. Replays nextCard's pick order over
   * copies of the gathered queues (due learning first, then new/review by
   * the deck's new-mix setting, then learn-ahead), without starting a
   * session or answering anything, so the preview never disturbs the
   * real queue.
   */
  upNext(deckId: number, limit: number): { card: Card; queue: 'new' | 'learn' | 'review' }[] {
    const deck = this.decks.get(deckId);
    if (!deck) return [];
    const now = this.clock();
    const { news, reviews, learn } = this.gather(deck, new Map());
    const newQ = [...news];
    const revQ = [...reviews];
    const learnQ = learn.filter((c) => c.due <= now);
    const aheadQ = learn.filter((c) => c.due > now && c.due <= now + this.settings.learnAheadMins * 60_000);
    const conf = this.configFor(deck.id);
    const out: { card: Card; queue: 'new' | 'learn' | 'review' }[] = [];
    let sinceNew = 0;
    while (out.length < limit) {
      if (learnQ.length) {
        out.push({ card: learnQ.shift()!, queue: 'learn' });
        continue;
      }
      if (newQ.length || revQ.length) {
        let pickNew: boolean;
        if (!revQ.length) pickNew = true;
        else if (!newQ.length) pickNew = false;
        else if (conf.newMix === 'before') pickNew = true;
        else if (conf.newMix === 'after') pickNew = false;
        else {
          const every = (revQ.length + newQ.length) / newQ.length;
          pickNew = sinceNew + 1 >= every;
        }
        if (pickNew) {
          sinceNew = 0;
          out.push({ card: newQ.shift()!, queue: 'new' });
        } else {
          sinceNew++;
          out.push({ card: revQ.shift()!, queue: 'review' });
        }
        continue;
      }
      if (aheadQ.length) {
        out.push({ card: aheadQ.shift()!, queue: 'learn' });
        continue;
      }
      break;
    }
    return out;
  }

  isPreviewCard(card: Card): boolean {
    const d = this.decks.get(card.deckId);
    return !!d?.dyn && !d.dyn.reschedule;
  }

  /** What each rating would do; null for preview-mode cards. */
  previews(card: Card): Record<Rating, Outcome> | null {
    if (this.isPreviewCard(card)) return null;
    return nextStates(card, this.schedContext(card), this.revlogByCard.get(card.id) ?? []);
  }

  /**
   * Answers a card. `intentId` identifies the user tap (one id per card
   * showing, supplied by the study screen); a re-fired answer for the same
   * tap - double-tap, double keypress before the re-render - returns the
   * already-created event instead of writing a second revlog row. A genuine
   * second rating of the same card gets a new intent id and counts twice.
   * The review event's id is generated before the local mutation is applied.
   *
   * Durability: the mutation applies synchronously in memory, then this
   * awaits flush(), so the returned promise resolves only after the card,
   * revlog row, deck counters, and deviceSequence have committed to
   * IndexedDB in one write. The study screen advances without awaiting this
   * promise, so a slow disk never blocks the next card; the write itself is
   * issued here, with no 150 ms debounce window left behind.
   */
  async answer(cardId: number, rating: Rating, timeMs: number, session?: StudySession, intentId?: string): Promise<void> {
    const card = this.cards.get(cardId);
    if (!card) return;
    const intentKey = intentId === undefined ? undefined : `${cardId}:${intentId}`;
    if (intentKey !== undefined && this.answeredIntents.has(intentKey)) return;
    const eventId = newUuid();
    this.transact(
      'Answer',
      () => {
        const now = this.clock();
        const today = this.today;
        const deck = this.decks.get(card.deckId);
        if (session) {
          session.answered++;
          if (rating >= 3) session.recalled++;
          session.sinceNew = card.state === CardState.New ? 0 : session.sinceNew + 1;
          session.lastCardId = card.id;
        }
        if (deck?.dyn && !deck.dyn.reschedule) {
          this.addRevlog(
            {
              cardId,
              occurredAt: now,
              ease: rating,
              ivl: 0,
              lastIvl: card.ivl,
              factor: this.revlogFactor(card.difficulty, card.ease),
              time: timeMs,
              type: RevlogType.Filtered,
            },
            eventId,
            false,
          );
          if (rating === 1) session?.previewHold.set(card.id, now + 60_000);
          else {
            session?.previewHold.delete(card.id);
            this.put('cards', this.returnHome({ ...card, mod: now }));
          }
          return;
        }

        const sched = this.schedContext(card);
        sched.now = now;
        sched.today = today;
        // Pin the scheduler inputs this computation actually uses, so a
        // later replay reproduces it exactly even under concurrency or a
        // config change (§6.4).
        sched.elapsedDays = elapsedDays(card, { today, rolloverHour: sched.rolloverHour });
        sched.seedReps = card.reps;
        const priorRevlogs = CLONE(this.revlogByCard.get(card.id) ?? []);
        const baseState = CLONE(card);
        const baseMemoryState =
          sched.scheduler === 'fsrs' && card.state !== CardState.New
            ? currentMemory(
                card,
                normalizeWeights(sched.conf.fsrsParams),
                sched.conf.historicalRetention ?? 0.9,
                priorRevlogs,
                sched,
              )
            : null;
        const outcome = nextStates(card, sched, priorRevlogs)[rating];
        let next = outcome.card;
        if (next.odid !== undefined) {
          next.odue = undefined;
          if (next.state === CardState.Review) next = this.returnHome(next);
        }
        const early =
          card.state === CardState.Review && card.due > today && !!deck?.dyn;
        const revlog = this.addRevlog(
          {
            cardId,
            occurredAt: now,
            ease: rating,
            ivl: outcome.revlogIvl,
            lastIvl: outcome.lastIvl,
            factor: this.revlogFactor(next.difficulty, next.ease),
            time: timeMs,
            type: early ? RevlogType.Filtered : outcome.revlogType,
            stability: next.stability,
            difficulty: next.difficulty,
          },
          eventId,
        );
        if (outcome.leech) {
          const note = this.notes.get(card.noteId);
          if (note && !note.tags.some((t) => t.toLowerCase() === 'leech')) {
            this.put('notes', { ...note, tags: [...note.tags, 'leech'], mod: now });
          }
          if (this.configForCard(card).leechAction === 'suspend') next.suspended = true;
        }
        this.put('cards', next);

        // Daily counters on the deck and its parents.
        const counted = this.decks.get(card.odid ?? card.deckId);
        if (counted && (card.state === CardState.New || card.state === CardState.Review)) {
          for (const d of [counted, ...this.parentDecks(counted)]) {
            const t = this.deckToday(d);
            const nt = { ...t };
            if (card.state === CardState.New) nt.newDone++;
            else nt.revDone++;
            this.put('decks', { ...d, today: nt });
          }
        }
        this.burySiblings(card);
        const finalCard = this.cards.get(card.id)!;
        const homeDeck = this.decks.get(card.odid ?? card.deckId) ?? deck;
        if (!homeDeck?.uid || revlog.deviceSequence === undefined) {
          throw new Error('Review event is missing stable deck or device identity');
        }
        this.putEvent({
          v: 3,
          eventId,
          kind: 'review',
          cardUid: card.uid,
          deckUid: homeDeck.uid,
          deviceId: this.deviceId,
          deviceSequence: revlog.deviceSequence,
          lamport: this.tickLamport(),
          occurredAt: now,
          baseRev: card.rev,
          baseState,
          rating,
          timeMs,
          sched: {
            now,
            today,
            rolloverHour: sched.rolloverHour,
            conf: CLONE(sched.conf),
            scheduler: sched.scheduler,
            fuzz: sched.fuzz,
            fuzzSeed: sched.fuzzSeed ?? card.uid,
            baseMemoryState: baseMemoryState ? CLONE(baseMemoryState) : null,
            schedVersion: SCHED_VERSIONS[sched.scheduler],
            elapsedDays: sched.elapsedDays,
            seedReps: sched.seedReps,
          },
          result: { card: CLONE(finalCard), revlog: CLONE(revlog), leech: outcome.leech, schedVersion: SCHED_VERSIONS[sched.scheduler] },
          delivery: 'pending',
        });
      },
      { cardId, intentKey },
    );
    if (intentKey !== undefined) this.answeredIntents.set(intentKey, eventId);
    await this.flush();
  }

  private burySiblings(card: Card) {
    const conf = this.configForCard(card);
    if (!conf.buryNew && !conf.buryReview && !conf.buryInterday) return;
    const today = this.today;
    const dayEnd = this.dayStart(today + 1);
    for (const sid of this.cardsByNote.get(card.noteId) ?? []) {
      if (sid === card.id) continue;
      const s = this.cards.get(sid)!;
      if (s.suspended || s.buried) continue;
      const bury =
        (s.state === CardState.New && conf.buryNew) ||
        (s.state === CardState.Review && s.due <= today && conf.buryReview) ||
        ((s.state === CardState.Learning || s.state === CardState.Relearning) &&
          s.due >= this.dayStart(today) &&
          s.due < dayEnd &&
          s.due === this.dayStart(dayOf(s.due, this.settings.rolloverHour)) &&
          conf.buryInterday);
      if (bury) {
        const baseState = CLONE(s);
        const next = { ...s, buried: 1 as const, buriedDay: today, mod: this.clock() };
        this.put('cards', next);
        this.recordManualEvent(baseState, this.cards.get(s.id)!, { action: 'patch', patch: { buried: 1, buriedDay: today } }, next.mod);
      }
    }
  }

  private returnHome(c: Card): Card {
    if (c.odid === undefined) return c;
    // The home deck is gone from the live maps (a pending delete removed
    // it and the delete has not finalized or been cancelled yet): leaving
    // the card in the filtered deck beats stranding it in a deck that does
    // not exist (#135). The pending delete resolves the card at
    // finalize (deleted with the deck) or cancel (restored to the deck).
    if (!this.decks.has(c.odid)) return c;
    const next = { ...c, deckId: c.odid };
    if (c.odue !== undefined) next.due = c.odue;
    delete next.odid;
    delete next.odue;
    return next;
  }

  /**
   * Revlog `factor` for an answer: Anki stores the shifted FSRS difficulty
   * ((D-1)/9 + 0.1) x 1000 when an FSRS memory state exists for the reviewed
   * card, else the ease factor x 1000. The SM-2 scheduler always takes the
   * ease branch, as before. `difficulty` is the post-answer difficulty on the
   * answer path, and the card's stored difficulty on the preview path (a
   * preview answer computes no new state).
   */
  private revlogFactor(difficulty: number | undefined, ease: number): number {
    if (this.settings.scheduler === 'fsrs' && difficulty !== undefined) {
      return Math.round(difficultyShifted(difficulty) * 1000);
    }
    return Math.round((ease || 0) * 1000);
  }

  /**
   * Records a review event. The eventId is generated before the local
   * mutation is applied (answer() passes its own); manual revlog rows get a
   * fresh one here. deviceSequence is incremented and persisted in meta in
   * the same flush batch as the revlog row, so the counter and the event land
   * in one IndexedDB transaction.
   */
  private addRevlog(
    r: Omit<Revlog, 'id' | 'eventId' | 'deviceId' | 'deviceSequence' | 'v'>,
    eventId = newUuid(),
    trackEvent = true,
  ): Revlog {
    let deviceSequence: number | undefined;
    if (trackEvent) {
      this.deviceSequence += 1;
      deviceSequence = this.deviceSequence;
      this.queuePut('meta', 'deviceSequence', { key: 'deviceSequence', value: this.deviceSequence });
    }
    const row: Revlog = {
      ...r,
      id: this.newId(),
      occurredAt: r.occurredAt ?? this.clock(),
      eventId,
      deviceId: this.deviceId,
      ...(deviceSequence === undefined ? {} : { deviceSequence }),
      v: SCHEMA_VERSION,
    };
    this.put('revlog', row);
    return row;
  }

  private recordManualEvent(
    baseState: Card,
    resultCard: Card,
    manual: NonNullable<ReviewEvent['manual']>,
    occurredAt: number,
    revlog?: Revlog,
    // Deck uid for the event. Defaults to the card's home deck in the live
    // maps; deck-delete finalization (#125) passes it from the snapshot
    // instead, because the deck record is already gone by then.
    deckUid?: string,
  ) {
    const homeDeckUid = deckUid ?? this.decks.get(resultCard.odid ?? resultCard.deckId)?.uid;
    if (!homeDeckUid) throw new Error('Manual event is missing stable deck identity');
    const eventId = revlog?.eventId ?? newUuid();
    let deviceSequence = revlog?.deviceSequence;
    if (deviceSequence === undefined) {
      this.deviceSequence += 1;
      deviceSequence = this.deviceSequence;
      this.queuePut('meta', 'deviceSequence', { key: 'deviceSequence', value: this.deviceSequence });
    }
    this.putEvent({
      v: 3,
      eventId,
      kind: 'manual',
      cardUid: baseState.uid,
      deckUid: homeDeckUid,
      deviceId: this.deviceId,
      deviceSequence,
      lamport: this.tickLamport(),
      occurredAt,
      baseRev: baseState.rev,
      baseState: CLONE(baseState),
      rating: 0,
      timeMs: 0,
      sched: null,
      manual,
      result: { card: CLONE(resultCard), ...(revlog ? { revlog: CLONE(revlog) } : {}) },
      delivery: 'pending',
    });
  }

  // ---------- card actions ----------

  private cardOp(label: string, ids: number[], fn: (c: Card) => Card | null) {
    this.transact(label, () => {
      for (const id of ids) {
        const c = this.cards.get(id);
        if (!c) continue;
        const baseState = CLONE(c);
        const next = fn({ ...c });
        if (!next) continue;
        const now = this.clock();
        this.put('cards', { ...next, mod: now });
        const resultCard = this.cards.get(id)!;
        const patch: Extract<NonNullable<ReviewEvent['manual']>, { action: 'patch' }>['patch'] = {};
        for (const field of [
          'state', 'due', 'ivl', 'ease', 'reps', 'lapses', 'step', 'stability',
          'difficulty', 'lastReview', 'suspended', 'buried', 'buriedDay', 'flag',
        ] as const) {
          if (baseState[field] !== resultCard[field]) {
            (patch as Record<string, unknown>)[field] = resultCard[field] === undefined ? null : resultCard[field];
          }
        }
        const oldDeckUid = this.decks.get(baseState.odid ?? baseState.deckId)?.uid;
        const newDeckUid = this.decks.get(resultCard.odid ?? resultCard.deckId)?.uid;
        if (Object.keys(patch).length || oldDeckUid !== newDeckUid) {
          this.recordManualEvent(baseState, resultCard, { action: 'patch', patch }, now);
        }
      }
    });
  }

  siblings(cardId: number): number[] {
    const c = this.cards.get(cardId);
    return c ? [...(this.cardsByNote.get(c.noteId) ?? [])] : [];
  }

  cardsOfNote(noteId: number): Card[] {
    return (this.cardsByNote.get(noteId) ?? []).map((id) => this.cards.get(id)!).filter(Boolean);
  }

  bury(ids: number[]) {
    const today = this.today;
    this.cardOp('Bury', ids, (c) => ({ ...c, buried: 2, buriedDay: today }));
  }

  unbury(ids: number[]) {
    this.cardOp('Unbury', ids, (c) => ({ ...c, buried: 0, buriedDay: undefined }));
  }

  unburyDeck(deckId: number) {
    const deckIds = new Set(this.deckAndChildren(deckId).map((d) => d.id));
    this.unbury([...this.cards.values()].filter((c) => c.buried && deckIds.has(c.deckId)).map((c) => c.id));
  }

  setSuspended(ids: number[], suspended: boolean) {
    this.cardOp(suspended ? 'Suspend' : 'Unsuspend', ids, (c) => ({ ...c, suspended }));
  }

  setFlag(ids: number[], flag: number) {
    this.cardOp('Flag', ids, (c) => ({ ...c, flag }));
  }

  setDeck(ids: number[], deckId: number) {
    this.cardOp('Change deck', ids, (c) => (c.odid !== undefined ? { ...c, odid: deckId } : { ...c, deckId }));
  }

  /** Resets cards to new, placed at the end of the new queue. */
  forget(ids: number[], resetCounts = true) {
    this.transact('Forget', () => {
      let pos = this.nextNewPosition();
      for (const id of ids) {
        const c = this.cards.get(id);
        if (!c) continue;
        const baseState = CLONE(c);
        const newPosition = pos++;
        const now = this.clock();
        const next = {
          ...this.returnHome(c),
          state: CardState.New,
          due: newPosition,
          ivl: 0,
          ease: 0,
          step: 0,
          stability: undefined,
          difficulty: undefined,
          lastReview: undefined,
          reps: resetCounts ? 0 : c.reps,
          lapses: resetCounts ? 0 : c.lapses,
          mod: now,
        };
        this.put('cards', next);
        const revlog = this.addRevlog({
          cardId: id,
          occurredAt: now,
          ease: 0,
          ivl: 0,
          lastIvl: c.ivl,
          factor: 0,
          time: 0,
          type: RevlogType.Manual,
        });
        this.recordManualEvent(baseState, this.cards.get(id)!, { action: 'forget', resetCounts, newPosition }, now, revlog);
      }
    });
  }

  /** Sets the due date to `days` from today (review cards keep/adjust their interval). */
  setDueDate(ids: number[], days: number, changeIvl = false) {
    const today = this.today;
    this.transact('Set due date', () => {
      for (const id of ids) {
        const c = this.cards.get(id);
        if (!c) continue;
        const baseState = CLONE(c);
        const ivl = changeIvl || c.state !== CardState.Review ? Math.max(1, days) : c.ivl;
        const dueDay = today + days;
        const ease = c.ease || this.configForCard(c).startingEase;
        const now = this.clock();
        const next = {
          ...this.returnHome(c),
          state: CardState.Review,
          due: dueDay,
          ivl,
          ease,
          step: 0,
          mod: now,
        };
        this.put('cards', next);
        const revlog = this.addRevlog({
          cardId: id,
          occurredAt: now,
          ease: 0,
          ivl,
          lastIvl: c.ivl,
          factor: Math.round((c.ease || 2.5) * 1000),
          time: 0,
          type: RevlogType.Manual,
        });
        this.recordManualEvent(baseState, this.cards.get(id)!, { action: 'setDueDate', dueDay, interval: ivl, ease }, now, revlog);
      }
    });
  }

  repositionNew(ids: number[], start: number, step = 1, shift = false) {
    this.transact('Reposition', () => {
      const uniqueIds = [...new Set(ids)];
      const cards = uniqueIds.map((id) => this.cards.get(id)!).filter((c) => c && c.state === CardState.New);
      const updateDue = (card: Card, due: number) => {
        if (card.due === due) return;
        const baseState = CLONE(card);
        const now = this.clock();
        this.put('cards', { ...card, due, mod: now });
        this.recordManualEvent(baseState, this.cards.get(card.id)!, { action: 'patch', patch: { due } }, now);
      };
      if (shift) {
        const span = cards.length * step;
        for (const c of this.cards.values()) {
          if (c.state === CardState.New && c.due >= start && !uniqueIds.includes(c.id)) {
            updateDue(c, c.due + span);
          }
        }
      }
      cards.sort((a, b) => a.due - b.due).forEach((c, i) => updateDue(c, start + i * step));
    });
  }

  nextNewPosition(): number {
    let max = 0;
    for (const c of this.cards.values()) if (c.state === CardState.New && c.due > max) max = c.due;
    return max + 1;
  }

  deleteCardsAndOrphanNotes(cardIds: number[]) {
    // Deletion is final (design §6.3.6): there is no un-delete op. Each card
    // records one manual 'delete' event, in card-UID order, so the delete
    // syncs to other devices and no later review resurrects the card. The
    // card's review events and revlog rows are preserved as history.
    // Duplicate ids are removed first, so one card never records two
    // delete events (and two Manual revlog rows) for the same card.
    // Note and content edits are record changes outside the event log: they
    // do not affect replay, and a delete never carries note content.
    const cards = [...new Set(cardIds)]
      .map((id) => this.cards.get(id))
      .filter((c): c is Card => !!c)
      .sort((a, b) => a.uid.localeCompare(b.uid));
    if (!cards.length) return;
    this.transact(
      'Delete',
      () => {
        const notes = new Set<number>();
        const now = this.clock();
        for (const c of cards) {
          notes.add(c.noteId);
          const baseState = CLONE(c);
          const revlog = this.addRevlog({
            cardId: c.id,
            occurredAt: now,
            ease: 0,
            ivl: 0,
            lastIvl: c.ivl,
            factor: 0,
            time: 0,
            type: RevlogType.Manual,
          });
          this.recordManualEvent(baseState, baseState, { action: 'delete' }, now, revlog);
          this.remove('cards', c.id);
        }
        for (const nid of notes) if (!(this.cardsByNote.get(nid)?.length)) this.remove('notes', nid);
      },
      { undoable: false },
    );
  }

  deleteNotes(noteIds: number[]) {
    this.transact(
      'Delete notes',
      () => {
        const cardIds = noteIds.flatMap((n) => this.cardsByNote.get(n) ?? []);
        this.deleteCardsAndOrphanNotes(cardIds);
        for (const n of noteIds) this.remove('notes', n);
      },
      { undoable: false },
    );
  }

  // ---------- notes ----------

  hasTag(noteId: number, tag: string) {
    return !!this.notes.get(noteId)?.tags.some((t) => t.toLowerCase() === tag.toLowerCase());
  }

  toggleMark(noteId: number) {
    const note = this.notes.get(noteId);
    if (!note) return;
    const marked = this.hasTag(noteId, 'marked');
    const tags = marked ? note.tags.filter((t) => t.toLowerCase() !== 'marked') : [...note.tags, 'marked'];
    this.transact(marked ? 'Unmark' : 'Mark', () => this.put('notes', { ...note, tags, mod: this.clock() }));
  }

  addNote(notetypeId: number, fields: string[], tags: string[], deckId: number, guid?: string): Note {
    const nt = this.notetypes.get(notetypeId);
    if (!nt) throw new Error('Unknown note type');
    const ords = cardOrdinals(nt, fields);
    if (!ords.length) {
      throw new Error(
        nt.kind === 'cloze'
          ? 'Cloze notes need at least one deletion like {{c1::text}}'
          : 'The first field is empty, so no cards would be generated',
      );
    }
    return this.transact('Add note', () => {
      const now = this.clock();
      const note: Note = {
        id: this.newId(),
        uid: newUuid(),
        rev: 1,
        v: SCHEMA_VERSION,
        guid: guid ?? randomGuid(),
        notetypeId,
        fields: [...fields],
        tags: normalizeTags(tags),
        mod: now,
      };
      this.put('notes', note);
      const pos = this.nextNewPosition();
      for (const ord of ords) this.put('cards', this.newCard(note.id, deckId, ord, pos));
      return note;
    });
  }

  newCard(noteId: number, deckId: number, ord: number, pos: number): Card {
    return {
      id: this.newId(),
      uid: newUuid(),
      rev: 1,
      v: SCHEMA_VERSION,
      noteId,
      deckId,
      ord,
      state: CardState.New,
      due: pos,
      ivl: 0,
      ease: 0,
      reps: 0,
      lapses: 0,
      step: 0,
      suspended: false,
      buried: 0,
      flag: 0,
      mod: this.clock(),
    };
  }

  /** Saves edited fields/tags and generates any newly required cards. */
  updateNote(note: Note, deckIdForNewCards?: number) {
    this.transact('Edit note', () => {
      const clean = { ...note, tags: normalizeTags(note.tags), mod: this.clock() };
      this.put('notes', clean);
      this.generateMissingCards(clean, deckIdForNewCards);
    });
  }

  private generateMissingCards(note: Note, deckId?: number) {
    const nt = this.notetypes.get(note.notetypeId);
    if (!nt) return;
    const existing = this.cardsOfNote(note.id);
    const have = new Set(existing.map((c) => c.ord));
    const target = deckId ?? existing[0]?.odid ?? existing[0]?.deckId ?? DEFAULT_DECK_ID;
    let pos = 0;
    for (const ord of cardOrdinals(nt, note.fields)) {
      if (have.has(ord)) continue;
      if (!pos) pos = this.nextNewPosition();
      this.put('cards', this.newCard(note.id, target, ord, pos));
    }
  }

  /** Changes a note's type, mapping fields by index map (new field i <- old field map[i]). */
  changeNotetype(noteIds: number[], newNtId: number, fieldMap: (number | null)[]) {
    this.transact('Change note type', () => {
      for (const nid of noteIds) {
        const note = this.notes.get(nid);
        if (!note) continue;
        const fields = fieldMap.map((src) => (src === null ? '' : note.fields[src] ?? ''));
        this.put('notes', { ...note, notetypeId: newNtId, fields, mod: this.clock() });
        const nt = this.notetypes.get(newNtId)!;
        const valid = new Set(cardOrdinals(nt, fields));
        for (const c of this.cardsOfNote(nid)) if (!valid.has(c.ord)) this.remove('cards', c.id);
        this.generateMissingCards(this.notes.get(nid)!);
      }
    });
  }

  saveNotetype(nt: Notetype) {
    this.transact('Edit note type', () => this.put('notetypes', { ...nt, mod: this.clock() }));
  }

  putNotetype(nt: Notetype) {
    this.put('notetypes', nt);
  }

  // ---------- tags ----------

  allTags(): Map<string, number> {
    const counts = new Map<string, number>();
    const canon = new Map<string, string>();
    for (const n of this.notes.values()) {
      for (const t of n.tags) {
        const k = t.toLowerCase();
        if (!canon.has(k)) canon.set(k, t);
        const name = canon.get(k)!;
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    return new Map([...counts].sort((a, b) => a[0].localeCompare(b[0])));
  }

  addTags(noteIds: number[], tags: string[]) {
    this.transact('Add tags', () => {
      for (const id of noteIds) {
        const n = this.notes.get(id);
        if (n) this.put('notes', { ...n, tags: normalizeTags([...n.tags, ...tags]), mod: this.clock() });
      }
    });
  }

  removeTags(noteIds: number[], tags: string[]) {
    const drop = new Set(tags.map((t) => t.toLowerCase()));
    this.transact('Remove tags', () => {
      for (const id of noteIds) {
        const n = this.notes.get(id);
        if (n) this.put('notes', { ...n, tags: n.tags.filter((t) => !drop.has(t.toLowerCase())), mod: this.clock() });
      }
    });
  }

  /** Renames a tag and its children (`old::*`). */
  renameTag(oldName: string, newName: string) {
    const o = oldName.toLowerCase();
    const clean = newName.trim().replace(/\s+/g, '_');
    this.transact('Rename tag', () => {
      for (const n of this.notes.values()) {
        let changed = false;
        const tags = n.tags.map((t) => {
          const l = t.toLowerCase();
          if (l === o) return (changed = true), clean;
          if (l.startsWith(o + '::')) return (changed = true), clean + t.slice(oldName.length);
          return t;
        });
        if (changed) this.put('notes', { ...n, tags: normalizeTags(tags), mod: this.clock() });
      }
    });
  }

  deleteTag(name: string) {
    const o = name.toLowerCase();
    this.transact('Delete tag', () => {
      for (const n of this.notes.values()) {
        const tags = n.tags.filter((t) => {
          const l = t.toLowerCase();
          return l !== o && !l.startsWith(o + '::');
        });
        if (tags.length !== n.tags.length) this.put('notes', { ...n, tags, mod: this.clock() });
      }
    });
  }

  // ---------- search ----------

  searchEnv(): SearchEnv {
    const rollover = this.settings.rolloverHour;
    return {
      now: this.clock(),
      today: this.today,
      rolloverHour: rollover,
      decks: [...this.decks.values()],
      currentDeckId: this.settings.currentDeckId,
      note: (id) => this.notes.get(id),
      notetype: (id) => this.notetypes.get(id),
      revlog: (id) => this.revlogByCard.get(id) ?? [],
      retrievability: (c) => this.retrievability(c),
      dueDay: (c) => this.dueDay(c),
    };
  }

  search(query: string): Card[] {
    const q = query.trim();
    if (!q) return [...this.cards.values()];
    const pred = compileSearch(q, this.searchEnv());
    return [...this.cards.values()].filter(pred);
  }

  revlogFor(cardId: number): Revlog[] {
    return this.revlogByCard.get(cardId) ?? [];
  }

  dueDay(c: Card): number | undefined {
    if (c.state === CardState.New) return undefined;
    if (c.state === CardState.Review) return c.due;
    return dayOf(c.due, this.settings.rolloverHour);
  }

  retrievability(c: Card): number | undefined {
    if (c.state === CardState.New) return undefined;
    const conf = this.configForCard(c);
    const w = normalizeWeights(conf.fsrsParams);
    // Same historical-retention rule as nextStates: the SM-2 fallback derives state with
    // historical retention (default 0.9), not desired retention.
    const mem = currentMemory(
      c,
      w,
      conf.historicalRetention ?? 0.9,
      this.revlogByCard.get(c.id) ?? [],
      { today: this.today, rolloverHour: this.settings.rolloverHour },
    );
    if (!mem) return undefined;
    const elapsed = elapsedDays(c, { today: this.today, rolloverHour: this.settings.rolloverHour });
    return retrievability(w, elapsed, mem.stability);
  }

  // ---------- filtered decks ----------

  createFiltered(name: string, spec: FilteredSpec): Deck {
    let finalName = name;
    for (let i = 2; this.deckByName(finalName); i++) finalName = `${name} ${i}`;
    const deck: Deck = { id: this.newId(), uid: newUuid(), rev: 1, v: SCHEMA_VERSION, name: finalName, configId: DEFAULT_CONFIG_ID, dyn: spec, mod: this.clock() };
    this.transact('Create filtered deck', () => {
      this.put('decks', deck);
      this.rebuildFiltered(deck.id);
    });
    return this.decks.get(deck.id)!;
  }

  rebuildFiltered(deckId: number): number {
    const deck = this.decks.get(deckId);
    if (!deck?.dyn) return 0;
    const spec = deck.dyn;
    return this.transact('Rebuild filtered deck', () => {
      this.emptyFiltered(deckId);
      const pred = spec.search.trim() ? compileSearch(spec.search, this.searchEnv()) : () => true;
      let cards = [...this.cards.values()].filter(
        (c) => !c.suspended && !c.buried && c.odid === undefined && !this.decks.get(c.deckId)?.dyn && pred(c),
      );
      cards = this.sortForFiltered(cards, spec.order).slice(0, spec.limit);
      for (const c of cards) this.put('cards', { ...c, odid: c.deckId, odue: c.due, deckId });
      return cards.length;
    });
  }

  private sortForFiltered(cards: Card[], order: FilteredSpec['order']): Card[] {
    const key: Record<FilteredSpec['order'], (c: Card) => number> = {
      random: () => Math.random(),
      due: (c) => (c.state === CardState.New ? 1e12 + c.due : (this.dueDay(c) ?? 0)),
      added: (c) => c.noteId,
      ivlAsc: (c) => c.ivl,
      ivlDesc: (c) => -c.ivl,
      lapses: (c) => -c.lapses,
      retrievability: (c) => this.retrievability(c) ?? 2,
    };
    const k = key[order];
    const decorated = cards.map((c) => [k(c), c] as const);
    decorated.sort((a, b) => a[0] - b[0]);
    return decorated.map((d) => d[1]);
  }

  emptyFiltered(deckId: number) {
    this.transact('Empty filtered deck', () => {
      for (const c of [...this.cards.values()]) if (c.deckId === deckId) this.put('cards', this.returnHome(c));
    });
  }

  // ---------- bulk import ----------

  /** Runs a bulk mutation without recording undo history. */
  bulk<T>(label: string, fn: (api: BulkApi) => T, opts: { lowPriority?: boolean } = {}): T {
    const api: BulkApi = {
      putCard: (c) => this.put('cards', c),
      putNote: (n) => this.put('notes', n),
      putNotetype: (n) => this.put('notetypes', n),
      putDeck: (d) => this.put('decks', d),
      putConfig: (c) => this.put('configs', c),
      putRevlog: (r) => this.put('revlog', r),
      putEvent: (e) => this.putEvent(e),
      removeCard: (id) => this.remove('cards', id),
      newId: () => this.newId(),
    };
    if (opts.lowPriority) this.journalAt = 1;
    try {
      const result = this.transact(label, () => fn(api), { undoable: false });
      this.undoStack = [];
      return result;
    } finally {
      this.journalAt = undefined;
    }
  }

  noteByGuid(guid: string): Note | undefined {
    for (const n of this.notes.values()) if (n.guid === guid) return n;
    return undefined;
  }

  async putMedia(name: string, data: Blob) {
    const p = this.persistence as unknown as { putMedia?: (n: string, d: Blob) => Promise<void> };
    this.mediaNames.add(name);
    this.queuePut('media', name, { name, data });
    void p;
  }

  async getMedia(name: string): Promise<Blob | undefined> {
    const p = this.persistence as unknown as { getMedia?: (n: string) => Promise<Blob | undefined> };
    await this.flush();
    return p.getMedia?.(name);
  }

  /**
   * Atomically replaces this collection with a fully prepared collection.
   * The source must be staged and flushed before this is called. The live
   * in-memory state is reloaded only after the persistence transaction commits.
   */
  async replaceWith(source: Collection) {
    if (source === this) throw new Error('Cannot replace a collection with itself');
    await this.flush();
    await source.flush();

    const all = await source.persistence.loadAll();
    const puts = new Map<StoreName, Map<IDBValidKey, unknown>>();
    for (const store of STORES) {
      const rows = new Map<IDBValidKey, unknown>();
      for (const value of all[store] ?? []) {
        const record = value as Record<string, unknown>;
        const key = store === 'meta' ? record.key : store === 'media' ? record.name : store === 'events' ? record.eventId : record.id;
        if (typeof key !== 'string' && typeof key !== 'number') {
          throw new Error(`Staged collection contains a row without a valid ${store} key`);
        }
        rows.set(key, value);
      }
      puts.set(store, rows);
    }

    // Persist all collection metadata even when a fresh staging collection
    // has not needed to queue a particular meta row yet.
    const meta = puts.get('meta')!;
    meta.set('settings', { key: 'settings', value: source.settings });
    meta.set('syncJournal', { key: 'syncJournal', value: [...source.syncJournal] });
    meta.set('syncState', { key: 'syncState', value: source.syncState });
    meta.set('device', { key: 'device', value: { deviceId: source.deviceId } });
    meta.set('deviceSequence', { key: 'deviceSequence', value: source.deviceSequence });
    meta.set('local', { key: 'local', value: source.localMeta });

    // Some persistence implementations load media lazily. The staging
    // collection used for backup restore is in-memory, but keep this method
    // correct if its source exposes media names separately.
    const mediaRows = puts.get('media')!;
    for (const name of source.mediaNames) {
      if (mediaRows.has(name)) continue;
      const blob = await source.getMedia(name);
      if (!blob) throw new Error(`Staged media "${name}" could not be read`);
      mediaRows.set(name, { name, data: blob });
    }

    await this.persistence.replaceAll(puts);
    this.undoStack = [];
    this.answeredIntents.clear();
    this.lastFlushError = null;
    await this.load();
  }

  /**
   * Drops every in-memory row, index, listener, and pending flush so a
   * signed-out account's data can never appear in another account's UI
   * (issue #33). The database is untouched; use close() to also release
   * the connection. The caller must flush first: dispose() does not save.
   */
  dispose() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    // A pending deck delete must not finalize into a disposed collection;
    // its persisted snapshot is finalized on the next load instead (#125).
    for (const timer of this.pendingDeckDeleteTimers.values()) clearTimeout(timer);
    this.pendingDeckDeleteTimers.clear();
    this.pendingDeckDeletes.clear();
    this.cards.clear();
    this.notes.clear();
    this.notetypes.clear();
    this.decks.clear();
    this.configs.clear();
    this.revlog.clear();
    this.events.clear();
    this.settings = CLONE(DEFAULT_SETTINGS);
    this.mediaNames.clear();
    this.revlogByCard.clear();
    this.cardsByNote.clear();
    this.cardsByDeck = null;
    this.syncJournal.clear();
    this.answeredIntents.clear();
    this.undoStack = [];
    this.op = null;
    this.listeners.clear();
    this.flushErrorListeners.clear();
    this.schedVersionBlockedCards.clear();
    this.localMeta = {};
    this.version = 0;
  }

  /** Disposes in-memory state and closes the persistence connection. */
  async close(): Promise<void> {
    this.dispose();
    await this.persistence.close?.();
  }

  /**
   * Erases this account's local collection only. The persistence is the
   * per-account database (issue #33), so another account's collection on
   * the same device is untouched. Sync (issue #34) has not landed yet, so
   * there is no server copy to re-download.
   */
  async wipe() {
    await this.flush();
    await this.persistence.clear();
    this.undoStack = [];
    await this.load();
  }
}

export interface BulkApi {
  putCard(c: Card): void;
  putNote(n: Note): void;
  putNotetype(n: Notetype): void;
  putDeck(d: Deck): void;
  putConfig(c: DeckConfig): void;
  putRevlog(r: Revlog): void;
  putEvent(e: ReviewEvent): void;
  removeCard(id: number): void;
  newId(): number;
}

export function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags.flatMap((t) => t.split(/\s+/))) {
    const t = raw.trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

export function randomGuid(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&()*+,-./:;<=>?@[]^_`{|}~';
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return [...bytes].map((b) => chars[b % chars.length]).join('');
}

/** Sorts deck names component-wise so children follow their parent. */
export function compareDeckNames(a: string, b: string): number {
  const pa = a.split('::');
  const pb = b.split('::');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const c = pa[i].localeCompare(pb[i], undefined, { numeric: true, sensitivity: 'base' });
    if (c) return c;
  }
  return pa.length - pb.length;
}
