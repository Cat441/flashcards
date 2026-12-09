// Round-trip verification for the #30/#31 exporters, checked against
// Anki's own format rules — NOT through the app's importer.
//
// The self round-trips in tests/apkg-export.test.ts and
// tests/colpkg-export.test.ts prove export -> importApkg reproduces the
// collection. That cannot catch a writer bug the reader tolerates: the
// importer never runs PRAGMA integrity_check, never validates queue or
// factor ranges (it reads state from `type` and takes factor as-is),
// never checks that the media manifest matches the zip, and falls back
// to the Default deck for a card whose `did` is not in the decks JSON.
// These tests open the exported SQLite database directly (sql.js) and
// assert Anki's rules on the raw rows, plus that the .apkg and .colpkg
// writers agree on the deck they share.
//
// Anki rules verified against ankitects/anki @ c0067b0c:
// - rslib/src/card/mod.rs: CardType New 0 / Learn 1 / Review 2 /
//   Relearn 3; CardQueue New 0 / Learn 1 / Review 2 / DayLearn 3 /
//   Suspended -1 / SchedBuried -2 / UserBuried -3 (PreviewRepeat 4
//   also exists, but this writer never emits it — the app has no
//   preview-repeat state — so the exported packages must contain only
//   the seven values below).
// - rslib/src/revlog/mod.rs: revlog `factor` is the card's ease after
//   answering, stored as 10x the % (2500 = 250%); "when FSRS is active,
//   difficulty is normalized to 100-1100 range". RevlogReviewKind:
//   Learning 0 / Review 1 / Relearning 2 / Filtered 3 / Manual 4 /
//   Rescheduled 5. Revlog `ivl` is signed: positive days, negative
//   seconds — so the non-negative `ivl` rule applies to cards, not
//   revlog rows.
// - rslib/src/scheduler/answering/{review,learning,relearning}.rs:
//   the revlog factor is `memory_state.map(difficulty_shifted)
//   .unwrap_or(ease_factor)` — FSRS rows carry the shifted difficulty
//   (100-1100), SM-2 review/relearning rows carry ease x1000, and SM-2
//   learning rows carry 0 (`unwrap_or_default`).
// - rslib/src/card/mod.rs `difficulty_shifted`: normalized difficulty
//   (0-1) + 0.1, so x1000 is 100-1100 — the same transform as the app's
//   `difficultyShifted` (Phase 1, PR #9).
// - rslib/src/scheduler/states/review.rs: MINIMUM_EASE_FACTOR 1.3,
//   INITIAL_EASE_FACTOR 2.5; card `ease_factor` is a u16, 0 for
//   new/learning cards.
//
// Deliberately NOT re-tested here (already covered by #30/#31):
// basic round-trip counts and dues, exact raw due/queue/left values,
// csum recomputation, FSRS weight slots, media bytes, the 1,000-card
// scale export, and the colpkg re-import merge. If a check below
// overlaps one of those, it asserts the Anki rule behind it, not the
// exact value the earlier test already pins.

import { unzipSync } from 'fflate';
import type { Database } from 'sql.js';
import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { NT_BASIC, NT_CLOZE } from '../src/core/notetypes';
import { DEFAULT_CONFIG } from '../src/core/scheduler';
import { dayStart } from '../src/core/time';
import { CardState, type Card, type DeckConfig, type Note, type Revlog } from '../src/core/types';
import { exportApkg, exportColpkg } from '../src/exporters/apkg';
import { getSql, rows } from '../src/importers/sqljs';

const PARENT = 4000000000001;
const CHILD = 4000000000002;
const FILTERED = 4000000000003;
const SECOND = 4000000000004;
const CFG21 = 4000000000009;
const CFG19 = 4000000000010;
const CFG17 = 4000000000011;

const FSRS21 = [
  0.4023, 1.0692, 3.2101, 14.1023, 5.2134, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793,
  0.3246, 1.587, 0.2272, 2.8755, 0.31, 0.72, 0.12, 0.15,
];
const FSRS19 = [
  0.4023, 1.0692, 3.2101, 14.1023, 5.2134, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793,
  0.3246, 1.587, 0.2272, 2.8755, 0.31, 0.72,
];
const FSRS17 = [
  0.4023, 1.0692, 3.2101, 14.1023, 5.2134, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793,
  0.3246, 1.587, 0.2272, 2.8755,
];

async function freshCol() {
  const col = new Collection(new MemoryPersistence());
  await col.load();
  return col;
}

let uidCounter = 0;
const testUid = () => `test-uid-${++uidCounter}`;

function mkNote(n: Pick<Note, 'id' | 'guid' | 'notetypeId' | 'fields'> & Partial<Note>): Note {
  return { uid: testUid(), rev: 1, v: 1, tags: [], mod: 1700000000000, ...n };
}

function mkCard(c: Pick<Card, 'id' | 'noteId' | 'deckId' | 'ord' | 'state' | 'due'> & Partial<Card>): Card {
  return {
    uid: testUid(),
    rev: 1,
    v: 1,
    ivl: 0,
    ease: 0,
    reps: 0,
    lapses: 0,
    step: 0,
    suspended: false,
    buried: 0,
    flag: 0,
    mod: 1700000000000,
    ...c,
  };
}

function mkRevlog(r: Pick<Revlog, 'id' | 'cardId' | 'ease' | 'ivl' | 'lastIvl' | 'factor' | 'time' | 'type'>): Revlog {
  return { eventId: `test-${r.id}`, v: 1, ...r };
}

function mkConfig(c: Pick<DeckConfig, 'id' | 'name'> & Partial<DeckConfig>): DeckConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    uid: testUid(),
    rev: 1,
    v: 1,
    mod: 1700000000000,
    ...c,
  };
}

/**
 * Seeds a collection with the #30/#31 shape — Parent subtree plus a
 * second top-level deck — with revlog factors written the way Anki's
 * answering code writes them, so the value-range checks assert Anki's
 * rules on realistic rows rather than on arbitrary seed values:
 * - FSRS review rows carry the shifted difficulty x1000 (card ...003,
 *   difficulty 5.25 -> 572; the FSRS learning card ...015, difficulty
 *   4.0 -> 433).
 * - SM-2 review/relearning rows carry ease x1000 at the card's current
 *   ease (card ...011 ease 2.0 -> 2000; card ...012 ease 2.5 -> 2500).
 * - The SM-2 learning row carries 0.
 * Each SM-2/FSRS card has its revlog rows written at its current
 * ease/difficulty, which is what makes the exact cross-field checks in
 * assertAnkiPackage valid for this seed.
 */
async function seedSource() {
  const col = await freshCol();
  const today = col.today;
  const nowSec = Math.floor(Date.now() / 1000);
  const learnDue = (nowSec + 600) * 1000; // whole seconds, 10 minutes out
  const lastReview = 1750000002000;
  const lrtOnly = 1750000003000;

  col.bulk('seed', (api) => {
    api.putConfig(
      mkConfig({
        id: CFG21,
        name: 'Custom',
        newPerDay: 5,
        revPerDay: 77,
        learnSteps: [1, 5, 15],
        relearnSteps: [10, 20],
        graduatingIvl: 2,
        easyIvl: 6,
        startingEase: 2.3,
        easyBonus: 1.4,
        hardFactor: 1.1,
        ivlModifier: 0.95,
        maxIvl: 1000,
        lapseMult: 0.5,
        minIvl: 2,
        leechThreshold: 4,
        leechAction: 'suspend',
        buryNew: true,
        buryReview: false,
        buryInterday: true,
        newOrder: 'random',
        newMix: 'after',
        newGather: 'random',
        reviewSort: 'random',
        desiredRetention: 0.85,
        historicalRetention: 0.88,
        fsrsParams: FSRS21,
      }),
    );
    api.putConfig(
      mkConfig({
        id: CFG19,
        name: 'FSRS5',
        newPerDay: 20,
        buryInterday: false,
        newMix: 'before',
        newGather: 'deck',
        reviewSort: 'due',
        desiredRetention: 0.92,
        fsrsParams: FSRS19,
      }),
    );
    api.putConfig(
      mkConfig({
        id: CFG17,
        name: 'FSRS45',
        learnSteps: [1, 10],
        relearnSteps: [10],
        fsrsParams: FSRS17,
      }),
    );
    api.putDeck({
      id: PARENT, uid: testUid(), rev: 1, v: 1, name: 'Parent', configId: CFG21, mod: 1700000000000,
    });
    api.putDeck({
      id: CHILD, uid: testUid(), rev: 1, v: 1, name: 'Parent::Child', configId: CFG17, mod: 1700000000000,
    });
    api.putDeck({
      id: FILTERED, uid: testUid(), rev: 1, v: 1, name: 'Filtered', configId: CFG21,
      dyn: { search: 'deck:Parent', limit: 25, order: 'due', reschedule: true },
      mod: 1700000000000,
    });
    api.putDeck({
      id: SECOND, uid: testUid(), rev: 1, v: 1, name: 'Second', configId: CFG19, mod: 1700000000000,
    });

    api.putNote(mkNote({ id: 1700000000001, guid: 'g-new', notetypeId: NT_BASIC, fields: ['Q new', 'A new'], tags: ['foo', 'bar'] }));
    api.putNote(mkNote({ id: 1700000000002, guid: 'g-learn', notetypeId: NT_BASIC, fields: ['Q learn', 'A learn'] }));
    api.putNote(mkNote({ id: 1700000000003, guid: 'g-review', notetypeId: NT_BASIC, fields: ['Q review', 'A review <img src="pic.png">'], tags: ['leech'] }));
    api.putNote(mkNote({ id: 1700000000004, guid: 'g-susp', notetypeId: NT_BASIC, fields: ['Q susp', 'A susp'] }));
    api.putNote(mkNote({ id: 1700000000005, guid: 'g-cloze', notetypeId: NT_CLOZE, fields: ['{{c1::one}} and {{c2::two}}', 'extra'] }));
    api.putNote(mkNote({ id: 1700000000006, guid: 'g-filt', notetypeId: NT_BASIC, fields: ['Q filt', 'A filt'] }));
    api.putNote(mkNote({ id: 1700000000007, guid: 'g-buried-sib', notetypeId: NT_BASIC, fields: ['Q buried sib', 'A buried sib'] }));
    api.putNote(mkNote({ id: 1700000000008, guid: 'g-buried-man', notetypeId: NT_BASIC, fields: ['Q buried man', 'A buried man'] }));
    api.putNote(mkNote({ id: 1700000000009, guid: 'g-daylearn', notetypeId: NT_BASIC, fields: ['Q daylearn', 'A daylearn'] }));
    api.putNote(mkNote({ id: 1700000000010, guid: 'g-relearn', notetypeId: NT_BASIC, fields: ['Q relearn', 'A relearn'] }));
    api.putNote(mkNote({ id: 1700000000011, guid: 'g-lrt', notetypeId: NT_BASIC, fields: ['Q lrt', 'A lrt [sound:audio.mp3]'] }));
    api.putNote(mkNote({ id: 1700000000012, guid: 'g-html', notetypeId: NT_BASIC, fields: ['<b>Bold</b> question', 'A html'] }));
    api.putNote(mkNote({ id: 1700000000013, guid: 'g-second', notetypeId: NT_BASIC, fields: ['Q second', 'A second [sound:audio.mp3]'] }));
    api.putNote(mkNote({ id: 1700000000014, guid: 'g-fsrs-learn', notetypeId: NT_BASIC, fields: ['Q fsrs learn', 'A fsrs learn'] }));

    api.putCard(mkCard({ id: 1800000000001, noteId: 1700000000001, deckId: PARENT, ord: 0, state: CardState.New, due: 3 }));
    api.putCard(mkCard({ id: 1800000000002, noteId: 1700000000002, deckId: CHILD, ord: 0, state: CardState.Learning, due: learnDue, step: 0, reps: 1 }));
    api.putCard(mkCard({
      id: 1800000000003, noteId: 1700000000003, deckId: CHILD, ord: 0, state: CardState.Review,
      due: today + 100, ivl: 21, ease: 2.35, reps: 5, lapses: 1, flag: 3,
      stability: 21.5, difficulty: 5.25, lastReview,
    }));
    api.putCard(mkCard({ id: 1800000000004, noteId: 1700000000004, deckId: PARENT, ord: 0, state: CardState.Review, due: today + 50, ivl: 10, ease: 2.5, suspended: true }));
    api.putCard(mkCard({ id: 1800000000005, noteId: 1700000000005, deckId: CHILD, ord: 0, state: CardState.New, due: 1 }));
    api.putCard(mkCard({ id: 1800000000006, noteId: 1700000000005, deckId: CHILD, ord: 1, state: CardState.New, due: 2 }));
    api.putCard(mkCard({
      id: 1800000000007, noteId: 1700000000006, deckId: FILTERED, ord: 0, state: CardState.Review,
      due: today + 90, ivl: 15, ease: 2.35, odid: PARENT, odue: today + 90,
    }));
    api.putCard(mkCard({ id: 1800000000008, noteId: 1700000000007, deckId: PARENT, ord: 0, state: CardState.Review, due: today + 50, ivl: 10, ease: 2.5, buried: 1, buriedDay: today }));
    api.putCard(mkCard({ id: 1800000000009, noteId: 1700000000008, deckId: PARENT, ord: 0, state: CardState.Review, due: today + 60, ivl: 12, ease: 2.5, buried: 2, buriedDay: today }));
    api.putCard(mkCard({ id: 1800000000010, noteId: 1700000000009, deckId: CHILD, ord: 0, state: CardState.Learning, due: dayStart(today + 2, 4), step: 0 }));
    api.putCard(mkCard({ id: 1800000000011, noteId: 1700000000010, deckId: CHILD, ord: 0, state: CardState.Relearning, due: learnDue, step: 0, ivl: 7, ease: 2.0 }));
    api.putCard(mkCard({ id: 1800000000012, noteId: 1700000000011, deckId: CHILD, ord: 0, state: CardState.Review, due: today + 30, ivl: 5, ease: 2.5, lastReview: lrtOnly }));
    api.putCard(mkCard({ id: 1800000000013, noteId: 1700000000012, deckId: PARENT, ord: 0, state: CardState.New, due: 4 }));
    api.putCard(mkCard({ id: 1800000000014, noteId: 1700000000013, deckId: SECOND, ord: 0, state: CardState.Review, due: today + 40, ivl: 8, ease: 2.5 }));
    api.putCard(mkCard({
      id: 1800000000015, noteId: 1700000000014, deckId: CHILD, ord: 0, state: CardState.Learning,
      due: learnDue, step: 0, stability: 1.2, difficulty: 4.0,
    }));

    api.putRevlog(mkRevlog({ id: 1750000001000, cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 10, factor: 572, time: 4000, type: 1 }));
    api.putRevlog(mkRevlog({ id: 1750000002000, cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 21, factor: 572, time: 3000, type: 1 }));
    api.putRevlog(mkRevlog({ id: 1750000004000, cardId: 1800000000002, ease: 1, ivl: -60, lastIvl: 0, factor: 0, time: 2000, type: 0 }));
    api.putRevlog(mkRevlog({ id: 1750000005000, cardId: 1800000000011, ease: 3, ivl: 7, lastIvl: 5, factor: 2000, time: 2500, type: 2 }));
    api.putRevlog(mkRevlog({ id: 1750000006000, cardId: 1800000000012, ease: 4, ivl: 5, lastIvl: 3, factor: 2500, time: 3500, type: 1 }));
    api.putRevlog(mkRevlog({ id: 1750000007000, cardId: 1800000000015, ease: 3, ivl: -600, lastIvl: 0, factor: 433, time: 1500, type: 0 }));
  });

  await col.putMedia('pic.png', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }));
  await col.putMedia('audio.mp3', new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'audio/mpeg' }));
  await col.putMedia('unused.png', new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' }));
  await col.flush();
  return { col, today, nowSec, learnDue, lastReview, lrtOnly };
}

async function openExportedDb(bytes: Uint8Array) {
  const files = unzipSync(bytes);
  const SQL = await getSql();
  const db = new SQL.Database(files['collection.anki2']);
  return { files, db };
}

/**
 * Media filenames referenced by note fields in the exported database,
 * scanned here independently of the exporter's `referencedMediaNames`
 * (same tag forms, same remote-URL exclusion) so a blind spot in the
 * writer's scan cannot hide a missing or extra manifest entry.
 */
function referencedMediaInDb(db: Database): Set<string> {
  const names = new Set<string>();
  const add = (ref: string | undefined): void => {
    const name = (ref ?? '').trim();
    if (!name || /^(?:https?:|data:|blob:)/i.test(name)) return;
    names.add(name);
  };
  for (const n of rows<{ flds: string }>(db, 'SELECT flds FROM notes')) {
    for (const m of n.flds.matchAll(
      /<(?:img|audio|source|video)\b[^>]*?\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi,
    )) {
      add(m[1] ?? m[2] ?? m[3]);
    }
    for (const m of n.flds.matchAll(/\[sound:([^\]]+)\]/g)) add(m[1]);
  }
  return names;
}

type JsonObj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Asserts Anki's format rules on one exported package, reading the raw
 * database and zip — never through importApkg. `label` names the package
 * under test (.apkg or .colpkg) so a failure says which format broke.
 */
async function assertAnkiPackage(bytes: Uint8Array, label: string): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const files = unzipSync(bytes);

  // --- zip shape: manifest keys and numbered entries are bijective ---
  expect(files['collection.anki2'], `${label}: missing collection.anki2`).toBeDefined();
  const unexpected = Object.keys(files).filter((k) => k !== 'collection.anki2' && k !== 'media' && !/^\d+$/.test(k));
  expect(unexpected, `${label}: unexpected zip entries`).toEqual([]);
  const manifest: Record<string, string> = files['media']
    ? (JSON.parse(new TextDecoder().decode(files['media'])) as Record<string, string>)
    : {};
  const manifestKeys = Object.keys(manifest).sort((a, b) => Number(a) - Number(b));
  expect(manifestKeys, `${label}: manifest keys are not contiguous from 0`).toEqual(
    manifestKeys.map((_, i) => String(i)),
  );
  const manifestNames = Object.values(manifest);
  expect(new Set(manifestNames).size, `${label}: manifest lists a media name twice`).toBe(manifestNames.length);
  for (const name of manifestNames) {
    expect(name.length, `${label}: manifest has an empty media name`).toBeGreaterThan(0);
  }
  const numbered = Object.keys(files)
    .filter((k) => /^\d+$/.test(k))
    .sort((a, b) => Number(a) - Number(b));
  expect(numbered, `${label}: numbered zip entries do not match the manifest`).toEqual(manifestKeys);
  for (const k of numbered) {
    expect(files[k].length, `${label}: zip entry ${k} is empty`).toBeGreaterThan(0);
  }

  const SQL = await getSql();
  const db = new SQL.Database(files['collection.anki2']);
  try {
    // --- SQLite integrity: what Anki's CollectionBuilder checks ---
    // Schema-11 declares no foreign keys, so PRAGMA foreign_key_check
    // would pass vacuously; the referential checks below are the real
    // foreign-key check.
    const check = db.exec('PRAGMA integrity_check');
    expect(check).toHaveLength(1);
    expect(check[0].values, `${label}: integrity_check failed`).toEqual([['ok']]);

    // --- col row ---
    const colRow = rows<{ crt: number; ver: number; models: string; decks: string; dconf: string }>(
      db,
      'SELECT crt, ver, models, decks, dconf FROM col',
    )[0];
    expect(colRow, `${label}: col table is empty`).toBeDefined();
    expect(colRow.ver, `${label}: col.ver is not 11`).toBe(11);
    // crt is in seconds, not milliseconds — but it may lie in the
    // future: the writer derives it from the earliest due day in the
    // export (see chooseCrtDay in src/exporters/apkg.ts), and that
    // card can be future-due, as the day-learning card in this seed
    // is. So no upper bound against now is asserted here; the
    // consistency of crt with the dues is checked below, where the
    // minimum raw due over review and day-learning cards must be
    // exactly 0 (the card that defines crtDay gets raw due 0).
    expect(colRow.crt, `${label}: col.crt is not a plausible creation timestamp`).toBeGreaterThan(1e9);
    expect(colRow.crt, `${label}: col.crt looks like milliseconds, not seconds`).toBeLessThan(1e11);
    const models = JSON.parse(colRow.models) as Record<string, JsonObj>;
    const decks = JSON.parse(colRow.decks) as Record<string, JsonObj>;
    const dconf = JSON.parse(colRow.dconf) as Record<string, JsonObj>;
    for (const m of Object.values(models)) {
      expect(Array.isArray(m.flds) && m.flds.length > 0, `${label}: model ${m.name} has no fields`).toBe(true);
      expect(Array.isArray(m.tmpls) && m.tmpls.length > 0, `${label}: model ${m.name} has no templates`).toBe(true);
      expect(m.sortf, `${label}: model ${m.name} sortf out of range`).toBeGreaterThanOrEqual(0);
      expect(m.sortf).toBeLessThan(m.flds.length);
    }
    for (const [id, d] of Object.entries(decks)) {
      expect(typeof d.name === 'string' && d.name.length > 0, `${label}: deck ${id} has no name`).toBe(true);
      if (d.dyn) {
        expect(Array.isArray(d.terms), `${label}: filtered deck ${d.name} has no terms`).toBe(true);
      } else {
        expect(dconf[String(d.conf)], `${label}: deck ${d.name} references missing config ${d.conf}`).toBeDefined();
      }
    }
    expect(rows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM graves')[0].n, `${label}: graves is not empty`).toBe(0);

    // --- notes: referential integrity and well-formed fields/tags ---
    type NoteRow = { id: number; guid: string; mid: number; mod: number; tags: string; flds: string };
    const noteRows = rows<NoteRow>(db, 'SELECT id, guid, mid, mod, tags, flds FROM notes');
    const noteIds = new Set(noteRows.map((n) => n.id));
    const guids = noteRows.map((n) => n.guid);
    expect(new Set(guids).size, `${label}: duplicate note guids`).toBe(guids.length);
    for (const n of noteRows) {
      expect(n.guid.length, `${label}: note ${n.id} has an empty guid`).toBeGreaterThan(0);
      // Millisecond scale, not seconds (a second-scale id would be
      // ~1.7e9). No upper bound: seeded ids are synthetic and may be
      // future-dated, and Anki places no upper bound on ids.
      expect(n.id, `${label}: note id ${n.id} is not a millisecond timestamp`).toBeGreaterThan(1e12);
      expect(models[String(n.mid)], `${label}: note ${n.id} references missing model ${n.mid}`).toBeDefined();
      // Anki stores mod in seconds; a millisecond value here would mean
      // the writer confused the units (the importer multiplies by 1000,
      // so it would silently inflate the mod on re-import).
      expect(n.mod, `${label}: note ${n.id} mod is not in seconds`).toBeGreaterThan(1e9);
      expect(n.mod).toBeLessThanOrEqual(nowSec + 86400);
      const model = models[String(n.mid)];
      expect(
        n.flds.split('\x1f').length,
        `${label}: note ${n.id} has the wrong field count for model ${model.name}`,
      ).toBe(model.flds.length);
      // Anki stores tags space-padded: '' or ' tag1 tag2 '.
      if (n.tags !== '') {
        expect(n.tags, `${label}: note ${n.id} tags are not space-padded`).toMatch(/^ (\S+ )*\S+ $/);
      }
    }

    // --- cards: referential integrity and Anki value ranges ---
    type CardRow = {
      id: number; nid: number; did: number; ord: number; mod: number; type: number; queue: number;
      due: number; ivl: number; factor: number; reps: number; lapses: number; left: number;
      odue: number; odid: number; flags: number; data: string;
    };
    const cardRows = rows<CardRow>(
      db,
      'SELECT id, nid, did, ord, mod, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data FROM cards',
    );
    const cardById = new Map(cardRows.map((c) => [c.id, c]));
    const QUEUES = new Set([-3, -2, -1, 0, 1, 2, 3]);
    const QUEUE_FOR_TYPE: Record<number, number[]> = { 0: [0], 1: [1, 3], 2: [2], 3: [1, 3] };
    for (const c of cardRows) {
      expect(noteIds.has(c.nid), `${label}: card ${c.id} references missing note ${c.nid}`).toBe(true);
      expect(decks[String(c.did)], `${label}: card ${c.id} references missing deck ${c.did}`).toBeDefined();
      expect(
        c.odid === 0 || decks[String(c.odid)],
        `${label}: card ${c.id} references missing origin deck ${c.odid}`,
      ).toBeTruthy();
      expect(c.id, `${label}: card id ${c.id} is not a millisecond timestamp`).toBeGreaterThan(1e12);
      expect(c.mod, `${label}: card ${c.id} mod is not in seconds`).toBeGreaterThan(1e9);
      expect(c.mod).toBeLessThanOrEqual(nowSec + 86400);
      expect(c.type, `${label}: card ${c.id} type ${c.type} is not a CardType`).toBeGreaterThanOrEqual(0);
      expect(c.type).toBeLessThanOrEqual(3);
      const model = models[String(noteRows.find((n) => n.id === c.nid)?.mid)];
      if (model?.type === 1) {
        expect(c.ord, `${label}: cloze card ${c.id} has a negative ordinal`).toBeGreaterThanOrEqual(0);
      } else {
        expect(c.ord, `${label}: card ${c.id} ordinal is past its templates`).toBeLessThan(model.tmpls.length);
      }
      // Queue: only Anki's seven values, and a live queue must agree
      // with the card type (a suspended/buried card may carry any type
      // with a frozen queue, which the writer preserves).
      expect(QUEUES.has(c.queue), `${label}: card ${c.id} queue ${c.queue} is not an Anki queue`).toBe(true);
      if (c.queue >= 0) {
        expect(
          QUEUE_FOR_TYPE[c.type],
          `${label}: card ${c.id} type ${c.type} queue ${c.queue} disagree`,
        ).toContain(c.queue);
      }
      // Due is never negative: review/day-learning dues are days since
      // crt, new dues are 0-based positions, intraday learning dues are
      // Unix timestamps. Queue 1 dues are timestamps, queue 3 dues are
      // day numbers — the same split the importer reads back.
      expect(c.due, `${label}: card ${c.id} has a negative due`).toBeGreaterThanOrEqual(0);
      if (c.queue === 1) expect(c.due, `${label}: card ${c.id} Learn queue due is not a timestamp`).toBeGreaterThanOrEqual(1e9);
      if (c.queue === 3) expect(c.due, `${label}: card ${c.id} DayLearn queue due is not a day number`).toBeLessThan(1e9);
      expect(c.ivl, `${label}: card ${c.id} has a negative interval`).toBeGreaterThanOrEqual(0);
      expect(c.reps, `${label}: card ${c.id} has negative reps`).toBeGreaterThanOrEqual(0);
      expect(c.lapses, `${label}: card ${c.id} has negative lapses`).toBeGreaterThanOrEqual(0);
      expect(c.left, `${label}: card ${c.id} has a negative left`).toBeGreaterThanOrEqual(0);
      if (c.type === 1 || c.type === 3) {
        expect(c.left % 1000, `${label}: learning card ${c.id} has no remaining steps`).toBeGreaterThanOrEqual(1);
      }
      expect(c.flags, `${label}: card ${c.id} flags out of range`).toBeGreaterThanOrEqual(0);
      expect(c.flags).toBeLessThanOrEqual(7);
      // Ease factor: 0 before a card has an ease (new/learning),
      // otherwise Anki's 130% floor (MINIMUM_EASE_FACTOR) up to the u16
      // the column stores.
      if (c.type === 0 || c.type === 1) {
        expect(c.factor, `${label}: card ${c.id} type ${c.type} should have factor 0`).toBe(0);
      } else {
        expect(c.factor, `${label}: card ${c.id} ease below Anki's 130% floor`).toBeGreaterThanOrEqual(1300);
        expect(c.factor, `${label}: card ${c.id} ease overflows the u16 column`).toBeLessThanOrEqual(65535);
      }
    }

    // The crt rule, checked from the raw rows: crtDay is the earliest
    // due day among review cards and day-based (re)learning cards, so
    // the smallest raw due over those cards is exactly 0. (When an
    // export holds no such card, crtDay falls back to the export day
    // and there is nothing to check.)
    const schedDues = cardRows
      .filter((c) => c.type === 2 || c.queue === 3)
      .map((c) => c.due);
    if (schedDues.length) {
      expect(Math.min(...schedDues), `${label}: no review/day-learning card has raw due 0, so crt is inconsistent with the dues`).toBe(0);
    }

    // --- revlog: referential integrity and Anki factor rules ---
    type RevlogRow = { id: number; cid: number; ease: number; ivl: number; lastIvl: number; factor: number; time: number; type: number };
    const revlogRows = rows<RevlogRow>(db, 'SELECT id, cid, ease, ivl, lastIvl, factor, time, type FROM revlog');
    for (const r of revlogRows) {
      const card = cardById.get(r.cid);
      expect(card, `${label}: revlog ${r.id} references missing card ${r.cid}`).toBeDefined();
      expect(r.id, `${label}: revlog id ${r.id} is not a millisecond timestamp`).toBeGreaterThan(1e12);
      expect(r.ease, `${label}: revlog ${r.id} button ${r.ease} out of range`).toBeGreaterThanOrEqual(0);
      expect(r.ease).toBeLessThanOrEqual(4);
      expect(r.type, `${label}: revlog ${r.id} type ${r.type} is not a RevlogReviewKind`).toBeGreaterThanOrEqual(0);
      expect(r.type).toBeLessThanOrEqual(5);
      expect(r.time, `${label}: revlog ${r.id} has a negative answer time`).toBeGreaterThanOrEqual(0);
      // Revlog ivl is signed by design (negative = seconds), so only
      // the integer shape is asserted here, not non-negativity.
      expect(Number.isInteger(r.ivl), `${label}: revlog ${r.id} ivl is not an integer`).toBe(true);
      expect(Number.isInteger(r.lastIvl), `${label}: revlog ${r.id} lastIvl is not an integer`).toBe(true);
      const data = card!.data ? (JSON.parse(card!.data) as JsonObj) : {};
      const fsrs = typeof data.d === 'number';
      if (fsrs) {
        // FSRS rows carry the shifted difficulty x1000 (100-1100).
        expect(r.factor, `${label}: revlog ${r.id} FSRS factor out of range`).toBeGreaterThanOrEqual(100);
        expect(r.factor).toBeLessThanOrEqual(1100);
        // Seed property: each row was written at the card's current
        // difficulty, so it must equal the shifted value exactly.
        expect(r.factor, `${label}: revlog ${r.id} FSRS factor does not match its card's difficulty`).toBe(
          Math.round(((data.d - 1) / 9 + 0.1) * 1000),
        );
      } else if (r.type === 0) {
        // SM-2 learning rows carry 0.
        expect(r.factor, `${label}: revlog ${r.id} SM-2 learning factor should be 0`).toBe(0);
      } else if (r.type === 1 || r.type === 2) {
        // SM-2 review/relearning rows carry ease x1000 (>= 130%).
        expect(r.factor, `${label}: revlog ${r.id} SM-2 factor below the 130% floor`).toBeGreaterThanOrEqual(1300);
        expect(r.factor, `${label}: revlog ${r.id} SM-2 factor exceeds the card ease range`).toBeLessThanOrEqual(65535);
        // Seed property: each row was written at the card's current
        // ease, so it must equal the card's factor exactly.
        expect(r.factor, `${label}: revlog ${r.id} SM-2 factor does not match its card's ease`).toBe(card!.factor);
      } else {
        expect(r.factor, `${label}: revlog ${r.id} factor out of range`).toBeGreaterThanOrEqual(0);
        expect(r.factor).toBeLessThanOrEqual(65535);
      }
    }

    // --- media: every referenced name is in the manifest, and the
    // manifest lists nothing unreferenced (the writer's rule, checked
    // here directly instead of through a re-import's media count) ---
    const referenced = referencedMediaInDb(db);
    expect([...referenced].sort(), `${label}: referenced media and manifest disagree`).toEqual(
      [...manifestNames].sort(),
    );
  } finally {
    db.close();
  }
}

describe('export round-trip: Anki-format invariants', () => {
  it('apkg export passes integrity, referential and value-range checks', async () => {
    const { col } = await seedSource();
    const res = await exportApkg(col, PARENT);
    expect(res).toMatchObject({ deckName: 'Parent', notes: 13, cards: 14, revlog: 6, media: 2 });
    await assertAnkiPackage(res.bytes, '.apkg');
  });

  it('colpkg export passes integrity, referential and value-range checks', async () => {
    const { col } = await seedSource();
    const res = await exportColpkg(col);
    expect(res).toMatchObject({ decks: 5, configs: 4, notes: 14, cards: 15, revlog: 6, media: 2 });
    await assertAnkiPackage(res.bytes, '.colpkg');
  });
});

describe('export round-trip: apkg vs colpkg agreement', () => {
  it('the shared deck is identical between the two packages', async () => {
    const { col } = await seedSource();
    const apkg = await exportApkg(col, PARENT);
    const colpkg = await exportColpkg(col);
    const a = await openExportedDb(apkg.bytes);
    const b = await openExportedDb(colpkg.bytes);
    try {
      expect(Object.keys(b.files).sort()).toEqual(Object.keys(a.files).sort());
      expect(JSON.parse(new TextDecoder().decode(b.files['media']))).toEqual(
        JSON.parse(new TextDecoder().decode(a.files['media'])),
      );
      for (const k of Object.keys(a.files).filter((x) => /^\d+$/.test(x))) {
        expect([...b.files[k]]).toEqual([...a.files[k]]);
      }

      type ColRow = { crt: number; ver: number; models: string; decks: string; dconf: string };
      const aCol = rows<ColRow>(a.db, 'SELECT crt, ver, models, decks, dconf FROM col')[0];
      const bCol = rows<ColRow>(b.db, 'SELECT crt, ver, models, decks, dconf FROM col')[0];
      // Same crt day in both: the earliest due day (the day-learning
      // card in the shared subtree) is the same for both exports, so
      // the raw day-number dues must agree too. mod/scm are wall-clock
      // write times and are excluded from the comparison.
      expect(aCol.crt).toBe(bCol.crt);
      expect(aCol.ver).toBe(bCol.ver);
      for (const key of ['models', 'decks', 'dconf'] as const) {
        const aJson = JSON.parse(aCol[key]) as Record<string, JsonObj>;
        const bJson = JSON.parse(bCol[key]) as Record<string, JsonObj>;
        for (const id of Object.keys(aJson)) {
          expect(bJson[id], `${key} entry ${id} differs between .apkg and .colpkg`).toEqual(aJson[id]);
        }
      }

      // Every note, card and revlog row the .apkg carries must appear
      // byte-identical in the .colpkg — the two writers agree on the
      // deck they share, not just on counts.
      for (const table of ['notes', 'cards', 'revlog'] as const) {
        const aRows = rows<Record<string, unknown>>(a.db, `SELECT * FROM ${table} ORDER BY id`);
        const bRows = rows<Record<string, unknown>>(b.db, `SELECT * FROM ${table} ORDER BY id`);
        const bById = new Map(bRows.map((r) => [r.id, r]));
        for (const r of aRows) {
          expect(bById.get(r.id), `${table} row ${String(r.id)} differs between .apkg and .colpkg`).toEqual(r);
        }
      }
    } finally {
      a.db.close();
      b.db.close();
    }
  });
});
