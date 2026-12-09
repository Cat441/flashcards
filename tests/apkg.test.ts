import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { Collection, DEFAULT_CONFIG_ID } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { dayOf } from '../src/core/time';
import { CardState, type FilteredOrder } from '../src/core/types';
import {
  deckNameFromAnki,
  filteredSpecFromTerms,
  importApkg,
  isZstd,
  parseLegacySearchTerm,
  parseMediaManifest,
  protoFloat,
  protoFloatList,
  protoString,
  protoVarint,
  readProto,
  readProtoStrict,
} from '../src/importers/apkg';
import { getSql } from '../src/importers/sqljs';

const CRT = Math.floor(new Date(2025, 0, 1, 12).getTime() / 1000);
const ROLL = 4;
const CRT_DAY = dayOf(CRT * 1000, ROLL);

const BASIC_ID = 1111111111111;
const CLOZE_ID = 2222222222222;
const PARENT = 3333333333331;
const CHILD = 3333333333332;
const FILTERED = 3333333333339;
const FILTERED_EMPTY = 3333333333338;

async function buildApkg(): Promise<Uint8Array> {
  const nowSec = Math.floor(Date.now() / 1000);
  const SQL = await getSql();
  const db = new SQL.Database();
  db.run(`CREATE TABLE col (id integer primary key, crt integer, mod integer, scm integer, ver integer, dty integer, usn integer, ls integer, conf text, models text, decks text, dconf text, tags text);
CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, usn integer, tags text, flds text, sfld integer, csum integer, flags integer, data text);
CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, mod integer, usn integer, type integer, queue integer, due integer, ivl integer, factor integer, reps integer, lapses integer, left integer, odue integer, odid integer, flags integer, data text);
CREATE TABLE revlog (id integer primary key, cid integer, usn integer, ease integer, ivl integer, lastIvl integer, factor integer, time integer, type integer);
CREATE TABLE graves (usn integer, oid integer, type integer);`);

  const models = {
    [BASIC_ID]: {
      id: BASIC_ID,
      name: 'Basic Test',
      type: 0,
      flds: [
        { name: 'Front', ord: 0 },
        { name: 'Back', ord: 1 },
      ],
      tmpls: [{ name: 'Card 1', ord: 0, qfmt: '{{Front}}', afmt: '{{FrontSide}}<hr id=answer>{{Back}}' }],
      css: '.card { color: red; }',
      sortf: 0,
    },
    [CLOZE_ID]: {
      id: CLOZE_ID,
      name: 'Cloze Test',
      type: 1,
      flds: [
        { name: 'Text', ord: 0 },
        { name: 'Back Extra', ord: 1 },
      ],
      tmpls: [{ name: 'Cloze', ord: 0, qfmt: '{{cloze:Text}}', afmt: '{{cloze:Text}}<br>{{Back Extra}}' }],
      css: '',
      sortf: 0,
    },
  };
  const decks = {
    '1': { id: 1, name: 'Default', conf: 1, dyn: 0 },
    [PARENT]: { id: PARENT, name: 'Parent', conf: 7, dyn: 0 },
    [CHILD]: { id: CHILD, name: 'Parent::Child', conf: 7, dyn: 0 },
    [FILTERED]: {
      id: FILTERED,
      name: 'Filtered',
      dyn: 1,
      resched: true,
      terms: [['deck:Parent', 25, 6]],
    },
    [FILTERED_EMPTY]: { id: FILTERED_EMPTY, name: 'Filtered Empty', dyn: 1 },
  };
  const dconf = {
    '1': { id: 1, name: 'Default' },
    '7': {
      id: 7,
      name: 'Custom',
      new: { perDay: 5, delays: [1, 5, 15], ints: [2, 6], initialFactor: 2300 },
      rev: { perDay: 77, maxIvl: 1000, hardFactor: 1.1 },
      lapse: { delays: [10, 20], leechFails: 4, leechAction: 0 },
      desiredRetention: 0.85,
    },
  };
  db.run('INSERT INTO col VALUES (1, ?, 0, 0, 11, 0, 0, 0, "{}", ?, ?, ?, "{}")', [
    CRT,
    JSON.stringify(models),
    JSON.stringify(decks),
    JSON.stringify(dconf),
  ]);

  const note = (id: number, guid: string, mid: number, tags: string, flds: string[]) =>
    db.run('INSERT INTO notes VALUES (?, ?, ?, 1700000000, 0, ?, ?, 0, 0, 0, "")', [id, guid, mid, tags, flds.join('\x1f')]);
  note(1700000000001, 'g-new', BASIC_ID, ' foo bar ', ['Q new', 'A new']);
  note(1700000000002, 'g-learn', BASIC_ID, '', ['Q learn', 'A learn']);
  note(1700000000003, 'g-review', BASIC_ID, ' leech ', ['Q review', 'A review <img src="pic.png">']);
  note(1700000000004, 'g-susp', BASIC_ID, '', ['Q susp', 'A susp']);
  note(1700000000005, 'g-cloze', CLOZE_ID, '', ['{{c1::one}} and {{c2::two}}', 'extra']);
  note(1700000000006, 'g-filtered', BASIC_ID, '', ['Q filt', 'A filt']);
  note(1700000000007, 'g-buried-sib', BASIC_ID, '', ['Q buried sib', 'A buried sib']);
  note(1700000000008, 'g-buried-man', BASIC_ID, '', ['Q buried man', 'A buried man']);

  const card = (
    id: number,
    nid: number,
    did: number,
    ord: number,
    type: number,
    queue: number,
    due: number,
    ivl: number,
    factor: number,
    extra: { left?: number; flags?: number; data?: string; reps?: number; lapses?: number; mod?: number; odue?: number; odid?: number } = {},
  ) =>
    db.run('INSERT INTO cards VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      id, nid, did, ord, extra.mod ?? 1700000000, type, queue, due, ivl, factor, extra.reps ?? 0, extra.lapses ?? 0, extra.left ?? 0, extra.odue ?? 0, extra.odid ?? 0, extra.flags ?? 0, extra.data ?? '',
    ]);
  card(1800000000001, 1700000000001, PARENT, 0, 0, 0, 3, 0, 0);
  card(1800000000002, 1700000000002, CHILD, 0, 1, 1, 1_900_000_000, 0, 0, { left: 1002, reps: 1 });
  card(1800000000003, 1700000000003, CHILD, 0, 2, 2, 100, 21, 2350, {
    reps: 5,
    lapses: 1,
    flags: 3,
    data: JSON.stringify({ s: 21.5, d: 5.25, lrt: 1_750_000_000 }),
  });
  card(1800000000004, 1700000000004, PARENT, 0, 2, -1, 50, 10, 2500);
  card(1800000000005, 1700000000005, CHILD, 0, 0, 0, 1, 0, 0);
  card(1800000000006, 1700000000005, CHILD, 1, 0, 0, 2, 0, 0);
  // A review card sitting in the filtered deck (home deck Parent, original due 90).
  card(1800000000007, 1700000000006, FILTERED, 0, 2, 2, 7, 15, 2350, { odue: 90, odid: PARENT });
  // Buried cards: sibling-buried just now, manually buried three days ago.
  card(1800000000008, 1700000000007, PARENT, 0, 2, -2, 50, 10, 2500, { mod: nowSec });
  card(1800000000009, 1700000000008, PARENT, 0, 2, -3, 60, 12, 2500, { mod: nowSec - 3 * 86400 });

  const rl = (id: number, cid: number, ease: number, ivl: number, lastIvl: number, factor: number, time: number, type: number) =>
    db.run('INSERT INTO revlog VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)', [id, cid, ease, ivl, lastIvl, factor, time, type]);
  rl(1750000001000, 1800000000003, 3, 21, 10, 2350, 4000, 1);
  rl(1750000002000, 1800000000003, 3, 21, 21, 2350, 3000, 1);
  rl(1750000003000, 1800000000002, 1, -60, 0, 0, 2000, 0);

  const dbBytes = db.export();
  db.close();
  return zipSync({
    'collection.anki2': dbBytes,
    media: new TextEncoder().encode(JSON.stringify({ '0': 'pic.png' })),
    '0': new Uint8Array([137, 80, 78, 71]),
  });
}

async function freshCol() {
  const col = new Collection(new MemoryPersistence());
  await col.load();
  return col;
}

const COLLISION_DECK = 3333333333399;

/** Seeds the collection with the Basic Test note type as buildApkg defines it. */
function seedBasicNotetype(col: Collection) {
  col.bulk('seed', (api) =>
    api.putNotetype({
      id: BASIC_ID,
      uid: 'test-notetype-basic',
      rev: 1,
      v: 1,
      name: 'Basic Test',
      kind: 'standard',
      fields: ['Front', 'Back'],
      templates: [{ name: 'Card 1', qfmt: '{{Front}}', afmt: '{{FrontSide}}<hr id=answer>{{Back}}' }],
      css: '.card { color: red; }',
      sortField: 0,
      mod: 0,
    }),
  );
}

/**
 * Minimal legacy package holding one Basic Test note type (id BASIC_ID),
 * one note and one card. Overrides change only the note-type definition,
 * so the collision rule is exercised in isolation.
 */
async function buildNotetypeApkg(
  opts: { qfmt?: string; afmt?: string; css?: string; fields?: string[]; sortf?: number } = {},
): Promise<Uint8Array> {
  const SQL = await getSql();
  const db = new SQL.Database();
  db.run(`CREATE TABLE col (id integer primary key, crt integer, mod integer, scm integer, ver integer, dty integer, usn integer, ls integer, conf text, models text, decks text, dconf text, tags text);
CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, usn integer, tags text, flds text, sfld integer, csum integer, flags integer, data text);
CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, mod integer, usn integer, type integer, queue integer, due integer, ivl integer, factor integer, reps integer, lapses integer, left integer, odue integer, odid integer, flags integer, data text);
CREATE TABLE revlog (id integer primary key, cid integer, usn integer, ease integer, ivl integer, lastIvl integer, factor integer, time integer, type integer);
CREATE TABLE graves (usn integer, oid integer, type integer);`);

  const fields = opts.fields ?? ['Front', 'Back'];
  const models = {
    [BASIC_ID]: {
      id: BASIC_ID,
      name: 'Basic Test',
      type: 0,
      flds: fields.map((name, ord) => ({ name, ord })),
      tmpls: [
        {
          name: 'Card 1',
          ord: 0,
          qfmt: opts.qfmt ?? '{{Front}}',
          afmt: opts.afmt ?? '{{FrontSide}}<hr id=answer>{{Back}}',
        },
      ],
      css: opts.css ?? '.card { color: red; }',
      sortf: opts.sortf ?? 0,
    },
  };
  const decks = {
    '1': { id: 1, name: 'Default', conf: 1, dyn: 0 },
    [COLLISION_DECK]: { id: COLLISION_DECK, name: 'Collision', conf: 1, dyn: 0 },
  };
  const dconf = { '1': { id: 1, name: 'Default' } };
  db.run('INSERT INTO col VALUES (1, ?, 0, 0, 11, 0, 0, 0, "{}", ?, ?, ?, "{}")', [
    CRT,
    JSON.stringify(models),
    JSON.stringify(decks),
    JSON.stringify(dconf),
  ]);
  db.run('INSERT INTO notes VALUES (?, ?, ?, 1700000000, 0, ?, ?, 0, 0, 0, "")', [
    1700000000101, 'g-collision', BASIC_ID, '', 'Q collision\x1fA collision',
  ]);
  db.run('INSERT INTO cards VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    1800000000101, 1700000000101, COLLISION_DECK, 0, 1700000000, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, '',
  ]);
  const dbBytes = db.export();
  db.close();
  return zipSync({ 'collection.anki2': dbBytes });
}

const BROKEN_MEDIA_DECK = 3333333333398;

/**
 * Minimal legacy package for #29: one note whose fields reference media
 * the package does not supply (ghost.png is listed in the manifest but
 * its file is missing; missing.mp3 is not listed at all) and which
 * carries a third field its two-field note type has no room for.
 */
async function buildBrokenMediaApkg(): Promise<Uint8Array> {
  const SQL = await getSql();
  const db = new SQL.Database();
  db.run(`CREATE TABLE col (id integer primary key, crt integer, mod integer, scm integer, ver integer, dty integer, usn integer, ls integer, conf text, models text, decks text, dconf text, tags text);
CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, usn integer, tags text, flds text, sfld integer, csum integer, flags integer, data text);
CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, mod integer, usn integer, type integer, queue integer, due integer, ivl integer, factor integer, reps integer, lapses integer, left integer, odue integer, odid integer, flags integer, data text);
CREATE TABLE revlog (id integer primary key, cid integer, usn integer, ease integer, ivl integer, lastIvl integer, factor integer, time integer, type integer);
CREATE TABLE graves (usn integer, oid integer, type integer);`);

  const models = {
    [BASIC_ID]: {
      id: BASIC_ID,
      name: 'Basic Test',
      type: 0,
      flds: [
        { name: 'Front', ord: 0 },
        { name: 'Back', ord: 1 },
      ],
      tmpls: [{ name: 'Card 1', ord: 0, qfmt: '{{Front}}', afmt: '{{FrontSide}}<hr id=answer>{{Back}}' }],
      css: '.card { color: red; }',
      sortf: 0,
    },
  };
  const decks = {
    '1': { id: 1, name: 'Default', conf: 1, dyn: 0 },
    [BROKEN_MEDIA_DECK]: { id: BROKEN_MEDIA_DECK, name: 'Broken Media', conf: 1, dyn: 0 },
  };
  const dconf = { '1': { id: 1, name: 'Default' } };
  db.run('INSERT INTO col VALUES (1, ?, 0, 0, 11, 0, 0, 0, "{}", ?, ?, ?, "{}")', [
    CRT,
    JSON.stringify(models),
    JSON.stringify(decks),
    JSON.stringify(dconf),
  ]);
  db.run('INSERT INTO notes VALUES (?, ?, ?, 1700000000, 0, ?, ?, 0, 0, 0, "")', [
    1700000000201, 'g-broken-media', BASIC_ID, '', 'Q [sound:missing.mp3]\x1fA <img src="ghost.png">\x1fEXTRA',
  ]);
  db.run('INSERT INTO cards VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    1800000000201, 1700000000201, BROKEN_MEDIA_DECK, 0, 1700000000, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, '',
  ]);
  const dbBytes = db.export();
  db.close();
  // The manifest lists ghost.png, but no file entry for it is included.
  return zipSync({
    'collection.anki2': dbBytes,
    media: new TextEncoder().encode(JSON.stringify({ '0': 'ghost.png' })),
  });
}

const CFG_DECK = 3333333333397;

/** Minimal legacy package with a non-default deck config; perDay varies per call. */
async function buildConfigApkg(perDay: number): Promise<Uint8Array> {
  const SQL = await getSql();
  const db = new SQL.Database();
  db.run(`CREATE TABLE col (id integer primary key, crt integer, mod integer, scm integer, ver integer, dty integer, usn integer, ls integer, conf text, models text, decks text, dconf text, tags text);
CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, usn integer, tags text, flds text, sfld integer, csum integer, flags integer, data text);
CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, mod integer, usn integer, type integer, queue integer, due integer, ivl integer, factor integer, reps integer, lapses integer, left integer, odue integer, odid integer, flags integer, data text);
CREATE TABLE revlog (id integer primary key, cid integer, usn integer, ease integer, ivl integer, lastIvl integer, factor integer, time integer, type integer);
CREATE TABLE graves (usn integer, oid integer, type integer);`);

  const models = {
    [BASIC_ID]: {
      id: BASIC_ID,
      name: 'Basic Test',
      type: 0,
      flds: [
        { name: 'Front', ord: 0 },
        { name: 'Back', ord: 1 },
      ],
      tmpls: [{ name: 'Card 1', ord: 0, qfmt: '{{Front}}', afmt: '{{FrontSide}}<hr id=answer>{{Back}}' }],
      css: '.card { color: red; }',
      sortf: 0,
    },
  };
  const decks = {
    '1': { id: 1, name: 'Default', conf: 1, dyn: 0 },
    [CFG_DECK]: { id: CFG_DECK, name: 'CfgDeck', conf: 7, dyn: 0 },
  };
  const dconf = {
    '1': { id: 1, name: 'Default' },
    '7': { id: 7, name: 'Custom', new: { perDay } },
  };
  db.run('INSERT INTO col VALUES (1, ?, 0, 0, 11, 0, 0, 0, "{}", ?, ?, ?, "{}")', [
    CRT,
    JSON.stringify(models),
    JSON.stringify(decks),
    JSON.stringify(dconf),
  ]);
  db.run('INSERT INTO notes VALUES (?, ?, ?, 1700000000, 0, ?, ?, 0, 0, 0, "")', [
    1700000000202, 'g-cfg', BASIC_ID, '', 'Q cfg\x1fA cfg',
  ]);
  db.run('INSERT INTO cards VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    1800000000202, 1700000000202, CFG_DECK, 0, 1700000000, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, '',
  ]);
  const dbBytes = db.export();
  db.close();
  return zipSync({ 'collection.anki2': dbBytes });
}

describe('importApkg (legacy schema)', () => {
  it('imports decks, notes, cards, revlog and media', async () => {
    const col = await freshCol();
    const progress: string[] = [];
    const res = await importApkg(col, await buildApkg(), { onProgress: (m) => progress.push(m) });

    expect(res).toMatchObject({ format: 'anki2', notesAdded: 8, notesUpdated: 0, cards: 9, decks: 4, revlog: 3, media: 1 });
    expect(res.skipped).toEqual([]);
    expect(progress.length).toBeGreaterThan(0);

    const parent = col.deckByName('Parent');
    const child = col.deckByName('Parent::Child');
    expect(parent).toBeDefined();
    expect(child).toBeDefined();
    expect(col.cards.get(1800000000001)!.deckId).toBe(parent!.id);
    expect(col.cards.get(1800000000002)!.deckId).toBe(child!.id);

    // Filtered decks import with their spec, and their cards stay in the
    // filtered deck with the home deck and original due stored.
    const filtered = col.deckByName('Filtered')!;
    expect(filtered.dyn).toEqual({ search: 'deck:Parent', limit: 25, order: 'due', reschedule: true });
    const fcard = col.cards.get(1800000000007)!;
    expect(fcard.deckId).toBe(filtered.id);
    expect(fcard.odid).toBe(parent!.id);
    expect(fcard.odue).toBe(CRT_DAY + 90);
    expect(fcard.due).toBe(CRT_DAY + 90);
    // Due in the future, but a filtered deck shows its cards regardless.
    expect(col.counts(filtered.id).review).toBe(1);
    // A filtered deck with no search terms imports with an empty spec.
    expect(col.deckByName('Filtered Empty')!.dyn).toEqual({ search: '', limit: 0, order: 'due', reschedule: false });

    // Deck config mapped from dconf and assigned to the imported decks.
    const cfg = col.configs.get(child!.configId)!;
    expect(cfg.name).toBe('Custom');
    expect(cfg).toMatchObject({
      newPerDay: 5,
      revPerDay: 77,
      learnSteps: [1, 5, 15],
      relearnSteps: [10, 20],
      graduatingIvl: 2,
      easyIvl: 6,
      startingEase: 2.3,
      hardFactor: 1.1,
      maxIvl: 1000,
      leechThreshold: 4,
      leechAction: 'suspend',
      desiredRetention: 0.85,
    });

    expect(col.notes.size).toBe(8);
    const n1 = col.notes.get(1700000000001)!;
    expect(n1.tags).toEqual(['foo', 'bar']);
    expect(n1.fields).toEqual(['Q new', 'A new']);
    expect(col.notetypes.get(CLOZE_ID)!.kind).toBe('cloze');
    expect(col.notetypes.get(BASIC_ID)!.templates[0].qfmt).toBe('{{Front}}');
    expect(col.cardsOfNote(1700000000005).map((c) => c.ord).sort()).toEqual([0, 1]);

    // New card: after existing new cards (none) -> 1 + anki due 3.
    const newCard = col.cards.get(1800000000001)!;
    expect(newCard.state).toBe(CardState.New);
    expect(newCard.due).toBe(1 + 3);
    expect(newCard.ease).toBe(0);

    const learn = col.cards.get(1800000000002)!;
    expect(learn.state).toBe(CardState.Learning);
    expect(learn.due).toBe(1_900_000_000 * 1000);
    expect(learn.step).toBe(1); // 3 steps, left%1000 = 2 -> index 1

    const review = col.cards.get(1800000000003)!;
    expect(review.state).toBe(CardState.Review);
    expect(review.due).toBe(CRT_DAY + 100);
    expect(review.ivl).toBe(21);
    expect(review.ease).toBeCloseTo(2.35);
    expect(review.flag).toBe(3);
    expect(review.reps).toBe(5);
    expect(review.lapses).toBe(1);
    expect(review.stability).toBe(21.5);
    expect(review.difficulty).toBe(5.25);
    expect(review.lastReview).toBe(1750000002000);

    const susp = col.cards.get(1800000000004)!;
    expect(susp.suspended).toBe(true);
    expect(review.suspended).toBe(false);

    expect(col.revlog.size).toBe(3);
    expect(col.revlog.get(1750000001000)).toMatchObject({ cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 10, factor: 2350, time: 4000, type: 1 });

    expect(col.mediaNames.has('pic.png')).toBe(true);
    const blob = await col.getMedia('pic.png');
    // MemoryPersistence has no media getter; presence in mediaNames is what we can check.
    expect(blob === undefined || blob.size === 4).toBe(true);
  });

  it('preserves buried state: sibling vs manual, and clamps a stale buried day to today', async () => {
    const col = await freshCol();
    await importApkg(col, await buildApkg());

    const sib = col.cards.get(1800000000008)!;
    expect(sib.buried).toBe(1);
    expect(sib.buriedDay).toBe(col.today);
    const man = col.cards.get(1800000000009)!;
    expect(man.buried).toBe(2);
    // Buried three days ago, so without the clamp the buried day would be
    // in the past and the next load would unbury it before the user sees it.
    expect(man.buriedDay).toBe(col.today);
    expect(col.cards.get(1800000000003)!.buried).toBe(0);
    expect(col.cards.get(1800000000003)!.buriedDay).toBeUndefined();

    // Starting a study session runs the day-rollover unbury; both buried
    // cards stay buried until the next local rollover.
    col.startSession(col.deckByName('Parent')!.id);
    expect(col.cards.get(1800000000008)!.buried).toBe(1);
    expect(col.cards.get(1800000000009)!.buried).toBe(2);
  });

  it('updates instead of duplicating on re-import and keeps scheduling', async () => {
    const col = await freshCol();
    const apkg = await buildApkg();
    await importApkg(col, apkg);
    const before = col.cards.get(1800000000003)!;
    const res = await importApkg(col, apkg);
    expect(res).toMatchObject({ notesAdded: 0, notesUpdated: 8, cards: 0, revlog: 0 });
    expect(col.notes.size).toBe(8);
    expect(col.cards.size).toBe(9);
    expect(col.revlog.size).toBe(3);
    expect(col.cards.get(1800000000003)).toEqual(before);
    // No duplicate configs/decks either.
    expect([...col.decks.values()].filter((d) => d.name === 'Parent').length).toBe(1);
    expect([...col.configs.values()].filter((c) => c.name === 'Custom').length).toBe(1);
  });

  it('gives imported cards positions after existing new cards', async () => {
    const col = await freshCol();
    const deck = col.getOrCreateDeck('Existing');
    col.bulk('seed', (api) =>
      api.putCard({
        id: 5, uid: 'test-card', rev: 1, v: 1, noteId: 99, deckId: deck.id, ord: 0, state: CardState.New, due: 40, ivl: 0, ease: 0,
        reps: 0, lapses: 0, step: 0, suspended: false, buried: 0, flag: 0, mod: 0,
      }),
    );
    await importApkg(col, await buildApkg());
    expect(col.cards.get(1800000000001)!.due).toBe(41 + 3);
  });

  it('rejects packages without a collection', async () => {
    const col = await freshCol();
    await expect(importApkg(col, zipSync({ foo: new Uint8Array([1]) }))).rejects.toThrow();
  });
});

describe('importApkg notetype collision (#28)', () => {
  it('imports a new note type when only the template differs', async () => {
    const col = await freshCol();
    seedBasicNotetype(col);
    const res = await importApkg(col, await buildNotetypeApkg({ qfmt: '{{Front}}<br>{{Back}}' }));

    expect(res.notesAdded).toBe(1);
    expect(res.cards).toBe(1);
    // Same id, name and fields, but a second note type: the changed
    // template survives instead of being discarded for the local one.
    const nts = [...col.notetypes.values()].filter((nt) => nt.name === 'Basic Test');
    expect(nts.length).toBe(2);
    const imported = nts.find((nt) => nt.id !== BASIC_ID)!;
    expect(imported.templates[0].qfmt).toBe('{{Front}}<br>{{Back}}');
    expect(imported.css).toBe('.card { color: red; }');
    // The imported note's card uses the new definition, not the old one.
    expect(col.notes.get(1700000000101)!.notetypeId).toBe(imported.id);
    // ... and the existing note type is untouched.
    expect(col.notetypes.get(BASIC_ID)!.templates[0].qfmt).toBe('{{Front}}');
    // The divergence is visible in the import summary as a notice, not a
    // skip: the note type was imported (as a separate type), so the import
    // still completes in full.
    expect(res.partial).toBe(false);
    expect(res.skipped).toEqual([]);
    const notice = res.notices.find((n) => n.label === 'Basic Test');
    expect(notice?.reason).toMatch(/templates/);
  });

  it('imports a new note type when only the CSS differs', async () => {
    const col = await freshCol();
    seedBasicNotetype(col);
    const res = await importApkg(col, await buildNotetypeApkg({ css: '.card { color: blue; }' }));

    const nts = [...col.notetypes.values()].filter((nt) => nt.name === 'Basic Test');
    expect(nts.length).toBe(2);
    const imported = nts.find((nt) => nt.id !== BASIC_ID)!;
    expect(imported.css).toBe('.card { color: blue; }');
    expect(imported.templates[0].qfmt).toBe('{{Front}}');
    expect(col.notes.get(1700000000101)!.notetypeId).toBe(imported.id);
    expect(col.notetypes.get(BASIC_ID)!.css).toBe('.card { color: red; }');
    const entry = res.notices.find((n) => n.label === 'Basic Test');
    expect(entry?.reason).toMatch(/styling/);
  });

  it('imports a new note type when only the fields differ', async () => {
    const col = await freshCol();
    seedBasicNotetype(col);
    const res = await importApkg(col, await buildNotetypeApkg({ fields: ['Front', 'Back', 'Extra'] }));

    const nts = [...col.notetypes.values()].filter((nt) => nt.name === 'Basic Test');
    expect(nts.length).toBe(2);
    const imported = nts.find((nt) => nt.id !== BASIC_ID)!;
    expect(imported.fields).toEqual(['Front', 'Back', 'Extra']);
    expect(col.notes.get(1700000000101)!.notetypeId).toBe(imported.id);
    const entry = res.notices.find((n) => n.label === 'Basic Test');
    expect(entry?.reason).toMatch(/fields/);
  });

  it('reuses the note type when the definition is identical', async () => {
    const col = await freshCol();
    seedBasicNotetype(col);
    const res = await importApkg(col, await buildNotetypeApkg());

    expect([...col.notetypes.values()].filter((nt) => nt.name === 'Basic Test').length).toBe(1);
    expect(col.notes.get(1700000000101)!.notetypeId).toBe(BASIC_ID);
    expect(col.notetypes.get(BASIC_ID)!.templates[0].qfmt).toBe('{{Front}}');
    expect(res.skipped).toEqual([]);
    expect(res.partial).toBe(false);
  });

  it('does not duplicate the note type on re-import', async () => {
    const col = await freshCol();
    seedBasicNotetype(col);
    const apkg = await buildNotetypeApkg();
    await importApkg(col, apkg);
    const res = await importApkg(col, apkg);

    expect(res).toMatchObject({ notesAdded: 0, notesUpdated: 1, cards: 0 });
    expect([...col.notetypes.values()].filter((nt) => nt.name === 'Basic Test').length).toBe(1);
    expect(col.notes.size).toBe(1);
    expect(col.cards.size).toBe(1);
  });
});

describe('importer helpers', () => {
  it('converts hierarchical deck names', () => {
    expect(deckNameFromAnki('A\x1fB\x1fC')).toBe('A::B::C');
    expect(deckNameFromAnki('Plain')).toBe('Plain');
    expect(deckNameFromAnki('A::B')).toBe('A::B');
  });

  it('reads protobuf varints, strings and skips fixed fields', () => {
    const te = new TextEncoder();
    const q = te.encode('{{Front}}');
    const a = te.encode('{{Back}}');
    const msg = new Uint8Array([
      0x08, 0x01, // field 1 varint = 1
      0x15, 1, 2, 3, 4, // field 2 fixed32 (skipped)
      0x19, 1, 2, 3, 4, 5, 6, 7, 8, // field 3 fixed64 (skipped)
      0x22, q.length, ...q, // field 4 string
      0x2a, a.length, ...a, // field 5 string
      0x30, 0xac, 0x02, // field 6 varint = 300
    ]);
    const f = readProto(msg);
    expect(f.map((x) => x.field)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(protoVarint(f, 1)).toBe(1);
    expect(protoString(f, 4)).toBe('{{Front}}');
    expect(protoString(f, 5)).toBe('{{Back}}');
    expect(protoVarint(f, 6)).toBe(300);
    expect(protoVarint(f, 9)).toBe(0);
    expect(protoString(f, 9)).toBe('');
  });

  it('stops quietly on truncated protobuf', () => {
    expect(readProto(new Uint8Array([0x0a, 10, 1, 2]))).toEqual([]);
  });

  it('parses the media manifest and detects zstd', () => {
    const te = new TextEncoder();
    const entry = (name: string) => {
      const n = te.encode(name);
      const inner = new Uint8Array([0x0a, n.length, ...n, 0x10, 5]);
      return [0x0a, inner.length, ...inner];
    };
    const manifest = new Uint8Array([...entry('a.jpg'), ...entry('b.mp3')]);
    expect(parseMediaManifest(manifest)).toEqual(['a.jpg', 'b.mp3']);
    expect(isZstd(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0]))).toBe(true);
    expect(isZstd(new Uint8Array([1, 2, 3, 4]))).toBe(false);
  });

  it('maps filtered-deck orders to the app spec, reporting the approximations', () => {
    // Anki SearchTerm.Order values (proto/anki/decks.proto) and the
    // FilteredOrder each maps to; orders with no exact home fall back and
    // are reported in the notes.
    const orders: [number, FilteredOrder][] = [
      [0, 'due'],
      [1, 'random'],
      [2, 'ivlAsc'],
      [3, 'ivlDesc'],
      [4, 'lapses'],
      [5, 'added'],
      [6, 'due'],
      [7, 'added'],
      [8, 'retrievability'],
      [9, 'retrievability'],
      [10, 'due'],
    ];
    for (const [order, expected] of orders) {
      const { spec, notes } = filteredSpecFromTerms([{ search: 'is:due', limit: 10, order }], true);
      expect(spec).toEqual({ search: 'is:due', limit: 10, order: expected, reschedule: true });
      expect(notes.length).toBe([0, 7, 9, 10].includes(order) ? 1 : 0);
    }
    // Only the first search term fits; the rest are reported.
    const multi = filteredSpecFromTerms(
      [
        { search: 'a', limit: 5, order: 6 },
        { search: 'b', limit: 5, order: 6 },
        { search: 'c', limit: 5, order: 6 },
      ],
      false,
    );
    expect(multi.spec.search).toBe('a');
    expect(multi.notes).toEqual(['2 more search terms not carried over']);
    // A deck with no terms gathers nothing.
    expect(filteredSpecFromTerms([], true).spec).toEqual({ search: '', limit: 0, order: 'due', reschedule: true });
  });

  it('parses legacy schema-11 search terms positionally', () => {
    // Real packages store terms as positional arrays [search, limit, order]
    // (FilteredSearchTermSchema11 derives Serialize_tuple in
    // rslib/src/decks/schema11.rs); the object form never occurs in the
    // wild but is tolerated. The legacy import test above uses the array
    // form in its fixture, so a regression to object-only access fails
    // there too (search '' / limit 0 instead of 'deck:Parent' / 25).
    expect(parseLegacySearchTerm(['deck:Parent', 25, 6])).toEqual({ search: 'deck:Parent', limit: 25, order: 6 });
    expect(parseLegacySearchTerm(['is:due', 10, 1])).toEqual({ search: 'is:due', limit: 10, order: 1 });
    // Schema-11 accepts limit as a numeric string
    // (deserialize_number_from_string); order is coerced the same way.
    expect(parseLegacySearchTerm(['is:due', '25', '6'])).toEqual({ search: 'is:due', limit: 25, order: 6 });
    // Object form tolerated.
    expect(parseLegacySearchTerm({ search: 'deck:Parent', limit: 25, order: 6 })).toEqual({
      search: 'deck:Parent',
      limit: 25,
      order: 6,
    });
    // Missing fields fall back to an empty search, a 0 limit, and due order.
    expect(parseLegacySearchTerm(['is:due'])).toEqual({ search: 'is:due', limit: 0, order: 6 });
    expect(parseLegacySearchTerm([])).toEqual({ search: '', limit: 0, order: 6 });
    expect(parseLegacySearchTerm(undefined)).toEqual({ search: '', limit: 0, order: 6 });
  });
});

// ---------- modern schema (.anki21 / .anki21b) ----------

// Minimal protobuf encoder for modern-schema fixtures. Field tags are
// varints, as in real protobuf output (field numbers above 15 need a
// two-byte tag).
function pvarint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}
const ptag = (field: number, wire: number) => pvarint((field << 3) | wire);
const pfieldVarint = (field: number, value: number) => [...ptag(field, 0), ...pvarint(value)];
const pfieldBytes = (field: number, payload: number[] | Uint8Array) => {
  const p = [...payload];
  return [...ptag(field, 2), ...pvarint(p.length), ...p];
};
const pfieldString = (field: number, s: string) => pfieldBytes(field, [...new TextEncoder().encode(s)]);
function pfieldFloat(field: number, value: number): number[] {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, value, true);
  return [...ptag(field, 5), ...new Uint8Array(buf)];
}
function pfieldFloats(field: number, values: number[]): number[] {
  const buf = new ArrayBuffer(4 * values.length);
  const view = new DataView(buf);
  values.forEach((v, i) => view.setFloat32(i * 4, v, true));
  return pfieldBytes(field, [...new Uint8Array(buf)]);
}

const MODERN_CFG_ID = 7777777777777;
const MODERN_CFG5_ID = 7777777777778;
const MODERN_PARENT = 4444444444441;
const MODERN_CHILD = 4444444444442;
const ORPHAN_DECK = 4444444444443;
const MODERN_FIVE_DECK = 3333333333340;

const FSRS6 = [
  0.4023, 1.0692, 3.2101, 14.1023, 5.2134, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793,
  0.3246, 1.587, 0.2272, 2.8755, 0.31, 0.72, 0.12, 0.15,
];
const FSRS5 = [
  0.4023, 1.0692, 3.2101, 14.1023, 5.2134, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793,
  0.3246, 1.587, 0.2272, 2.8755, 0.31, 0.72,
];

// Full DeckConfig.config: every mapped field set (field numbers from
// proto/anki/deck_config.proto).
const MODERN_CFG_FIELDS = [
  ...pfieldFloats(1, [1, 5, 15]), // learn_steps (minutes)
  ...pfieldFloats(2, [10, 20]), // relearn_steps
  ...pfieldFloats(6, FSRS6), // fsrs_params_6
  ...pfieldVarint(9, 5), // new_per_day
  ...pfieldVarint(10, 77), // reviews_per_day
  ...pfieldFloat(11, 2.3), // initial_ease
  ...pfieldFloat(12, 1.4), // easy_multiplier
  ...pfieldFloat(13, 1.15), // hard_multiplier
  ...pfieldFloat(14, 0.5), // lapse_multiplier
  ...pfieldFloat(15, 0.95), // interval_multiplier
  ...pfieldVarint(16, 1000), // maximum_review_interval
  ...pfieldVarint(17, 2), // minimum_lapse_interval
  ...pfieldVarint(18, 2), // graduating_interval_good
  ...pfieldVarint(19, 6), // graduating_interval_easy
  ...pfieldVarint(20, 1), // new_card_insert_order: random
  ...pfieldVarint(21, 0), // leech_action: suspend
  ...pfieldVarint(22, 4), // leech_threshold
  ...pfieldVarint(27, 1), // bury_new
  ...pfieldVarint(28, 0), // bury_reviews
  ...pfieldVarint(29, 1), // bury_interday_learning
  ...pfieldVarint(30, 1), // new_mix: after reviews
  ...pfieldVarint(32, 0), // new_card_sort_order: template
  ...pfieldVarint(33, 8), // review_order: random
  ...pfieldVarint(34, 4), // new_card_gather_priority: random cards
  ...pfieldFloat(37, 0.85), // desired_retention
  ...pfieldFloat(40, 0.88), // historical_retention
];
// Only an FSRS-5 vector and a per-day limit: everything else is absent,
// so it reads as its proto3 default.
const MODERN_CFG5_FIELDS = [...pfieldFloats(5, FSRS5), ...pfieldVarint(9, 12)];

function deckConfigBlob(id: number, name: string, cfgFields: number[]): Uint8Array {
  return new Uint8Array([...pfieldVarint(1, id), ...pfieldString(2, name), ...pfieldBytes(5, cfgFields)]);
}

/** Deck.KindContainer: normal (field 1) with Normal.config_id (field 1). */
const deckKind = (configId: number) => new Uint8Array(pfieldBytes(1, pfieldVarint(1, configId)));
/** FilteredDeck.SearchTerm: search = 1, limit = 2, order = 3. */
const filteredTerm = (search: string, limit: number, order: number) => [
  ...pfieldString(1, search),
  ...pfieldVarint(2, limit),
  ...pfieldVarint(3, order),
];
/** Deck.KindContainer: filtered (field 2) with the given Filtered fields. */
const filteredKind = (filteredFields: number[] = []) => new Uint8Array(pfieldBytes(2, filteredFields));
const FILTERED_MODERN = 3333333333341;
const FILTERED_ODD = 3333333333342;
const MODERN_FILTERED_EMPTY = 3333333333343;

async function buildModernApkg(opts: { deckConfigTable?: boolean } = {}): Promise<Uint8Array> {
  const SQL = await getSql();
  const db = new SQL.Database();
  db.run(`CREATE TABLE col (id integer primary key, crt integer, mod integer, scm integer, ver integer, dty integer, usn integer, ls integer, conf text, models text, decks text, dconf text, tags text);
CREATE TABLE notetypes (id integer NOT NULL PRIMARY KEY, name text NOT NULL, mtime_secs integer NOT NULL, usn integer NOT NULL, config blob NOT NULL);
CREATE TABLE fields (ntid integer NOT NULL, ord integer NOT NULL, name text NOT NULL, config blob NOT NULL, PRIMARY KEY (ntid, ord));
CREATE TABLE templates (ntid integer NOT NULL, ord integer NOT NULL, name text NOT NULL, mtime_secs integer NOT NULL, usn integer NOT NULL, config blob NOT NULL, PRIMARY KEY (ntid, ord));
CREATE TABLE decks (id integer PRIMARY KEY NOT NULL, name text NOT NULL, mtime_secs integer NOT NULL, usn integer NOT NULL, common blob NOT NULL, kind blob NOT NULL);
${opts.deckConfigTable === false ? '' : 'CREATE TABLE deck_config (id integer PRIMARY KEY NOT NULL, name text NOT NULL, mtime_secs integer NOT NULL, usn integer NOT NULL, config blob NOT NULL);'}
CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, usn integer, tags text, flds text, sfld integer, csum integer, flags integer, data text);
CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, mod integer, usn integer, type integer, queue integer, due integer, ivl integer, factor integer, reps integer, lapses integer, left integer, odue integer, odid integer, flags integer, data text);
CREATE TABLE revlog (id integer primary key, cid integer, usn integer, ease integer, ivl integer, lastIvl integer, factor integer, time integer, type integer);
CREATE TABLE graves (usn integer, oid integer, type integer);`);
  db.run('INSERT INTO col VALUES (1, ?, 0, 0, 18, 0, 0, 0, "{}", "{}", "{}", "{}", "{}")', [CRT]);

  const ntConfig = new Uint8Array([
    ...pfieldVarint(1, 0),
    ...pfieldVarint(2, 0),
    ...pfieldString(3, '.card { color: blue; }'),
  ]);
  const tmplConfig = new Uint8Array([
    ...pfieldString(1, '{{Front}}'),
    ...pfieldString(2, '{{FrontSide}}<hr id=answer>{{Back}}'),
  ]);
  db.run('INSERT INTO notetypes VALUES (?, ?, 0, 0, ?)', [BASIC_ID, 'Basic Modern', ntConfig]);
  db.run('INSERT INTO fields VALUES (?, ?, ?, ?)', [BASIC_ID, 0, 'Front', new Uint8Array(0)]);
  db.run('INSERT INTO fields VALUES (?, ?, ?, ?)', [BASIC_ID, 1, 'Back', new Uint8Array(0)]);
  db.run('INSERT INTO templates VALUES (?, ?, ?, 0, 0, ?)', [BASIC_ID, 0, 'Card 1', tmplConfig]);

  if (opts.deckConfigTable !== false) {
    db.run('INSERT INTO deck_config VALUES (?, ?, 0, 0, ?)', [
      MODERN_CFG_ID,
      'Modern Custom',
      deckConfigBlob(MODERN_CFG_ID, 'Modern Custom', MODERN_CFG_FIELDS),
    ]);
    db.run('INSERT INTO deck_config VALUES (?, ?, 0, 0, ?)', [
      MODERN_CFG5_ID,
      'FSRS5 Fallback',
      deckConfigBlob(MODERN_CFG5_ID, 'FSRS5 Fallback', MODERN_CFG5_FIELDS),
    ]);
  }

  const empty = new Uint8Array(0);
  db.run('INSERT INTO decks VALUES (?, ?, 0, 0, ?, ?)', [MODERN_PARENT, 'Modern Parent', empty, deckKind(MODERN_CFG_ID)]);
  db.run('INSERT INTO decks VALUES (?, ?, 0, 0, ?, ?)', [
    MODERN_CHILD,
    'Modern Parent\x1fModern Child',
    empty,
    deckKind(MODERN_CFG_ID),
  ]);
  db.run('INSERT INTO decks VALUES (?, ?, 0, 0, ?, ?)', [MODERN_FIVE_DECK, 'Modern Five', empty, deckKind(MODERN_CFG5_ID)]);
  db.run('INSERT INTO decks VALUES (?, ?, 0, 0, ?, ?)', [ORPHAN_DECK, 'Orphan', empty, deckKind(9999999999999)]);
  db.run('INSERT INTO decks VALUES (?, ?, 0, 0, ?, ?)', [
    FILTERED_MODERN,
    'Filtered Modern',
    empty,
    filteredKind([...pfieldVarint(1, 1), ...pfieldBytes(2, filteredTerm('deck:Modern Parent', 50, 6))]),
  ]);
  db.run('INSERT INTO decks VALUES (?, ?, 0, 0, ?, ?)', [
    FILTERED_ODD,
    'Filtered Odd',
    empty,
    // Relative overdueness (order 10) has no home in FilteredSpec, and a
    // second search term does not fit either: both are approximated.
    filteredKind([
      ...pfieldVarint(1, 1),
      ...pfieldBytes(2, filteredTerm('is:due', 10, 10)),
      ...pfieldBytes(2, filteredTerm('tag:x', 5, 1)),
    ]),
  ]);
  db.run('INSERT INTO decks VALUES (?, ?, 0, 0, ?, ?)', [MODERN_FILTERED_EMPTY, 'Filtered Empty', empty, filteredKind()]);

  db.run('INSERT INTO notes VALUES (?, ?, ?, 1700000000, 0, ?, ?, 0, 0, 0, "")', [
    1700000000001, 'g-mod-new', BASIC_ID, '', 'Q modern\x1fA modern',
  ]);
  db.run('INSERT INTO notes VALUES (?, ?, ?, 1700000000, 0, ?, ?, 0, 0, 0, "")', [
    1700000000002, 'g-mod-rev', BASIC_ID, '', 'Q rev\x1fA rev',
  ]);
  db.run('INSERT INTO notes VALUES (?, ?, ?, 1700000000, 0, ?, ?, 0, 0, 0, "")', [
    1700000000003, 'g-mod-filt', BASIC_ID, '', 'Q filt\x1fA filt',
  ]);
  const mcard = (
    id: number,
    nid: number,
    did: number,
    ord: number,
    type: number,
    queue: number,
    due: number,
    ivl: number,
    factor: number,
    extra: { reps?: number; lapses?: number; odue?: number; odid?: number } = {},
  ) =>
    db.run('INSERT INTO cards VALUES (?, ?, ?, ?, 1700000000, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      id, nid, did, ord, type, queue, due, ivl, factor, extra.reps ?? 0, extra.lapses ?? 0, 0, extra.odue ?? 0, extra.odid ?? 0, 0, '',
    ]);
  mcard(1800000000001, 1700000000001, MODERN_CHILD, 0, 0, 0, 3, 0, 0);
  mcard(1800000000002, 1700000000002, MODERN_PARENT, 0, 2, 2, 100, 21, 2350, { reps: 5, lapses: 1 });
  // A review card sitting in the filtered deck (home deck Modern Parent, original due 90).
  mcard(1800000000003, 1700000000003, FILTERED_MODERN, 0, 2, 2, 5, 21, 2350, { odue: 90, odid: MODERN_PARENT });
  db.run('INSERT INTO revlog VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)', [1750000001000, 1800000000002, 3, 21, 10, 2350, 4000, 1]);

  const dbBytes = db.export();
  db.close();
  // Plain (non-zstd) SQLite in a collection.anki21 entry, which the
  // importer accepts the same way it accepts a zstd one.
  return zipSync({ 'collection.anki21': dbBytes });
}

describe('importApkg (modern schema)', () => {
  it('imports modern deck options, FSRS weights and desired retention', async () => {
    const col = await freshCol();
    const res = await importApkg(col, await buildModernApkg());

    expect(res).toMatchObject({ format: 'anki21', notesAdded: 3, cards: 3, revlog: 1 });

    const child = col.deckByName('Modern Parent::Modern Child');
    expect(child).toBeDefined();
    expect(child!.configId).toBe(MODERN_CFG_ID);
    const cfg = col.configs.get(child!.configId)!;
    expect(cfg.name).toBe('Modern Custom');
    expect(cfg).toMatchObject({
      newPerDay: 5,
      revPerDay: 77,
      learnSteps: [1, 5, 15],
      relearnSteps: [10, 20],
      graduatingIvl: 2,
      easyIvl: 6,
      maxIvl: 1000,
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
    });
    expect(cfg.startingEase).toBeCloseTo(2.3);
    expect(cfg.easyBonus).toBeCloseTo(1.4);
    expect(cfg.hardFactor).toBeCloseTo(1.15);
    expect(cfg.lapseMult).toBeCloseTo(0.5);
    expect(cfg.ivlModifier).toBeCloseTo(0.95);
    expect(cfg.desiredRetention).toBeCloseTo(0.85);
    expect(cfg.historicalRetention).toBeCloseTo(0.88);
    // FSRS weights preserved exactly (float32 values, as stored).
    expect(cfg.fsrsParams).toEqual(FSRS6.map((x) => Math.fround(x)));

    // FSRS-5 vector is used when no FSRS-6 vector is stored; absent fields
    // read as their proto3 defaults (with the app default where 0 is unusable).
    const five = col.deckByName('Modern Five')!;
    const cfg5 = col.configs.get(five.configId)!;
    expect(cfg5.name).toBe('FSRS5 Fallback');
    expect(cfg5.fsrsParams).toEqual(FSRS5.map((x) => Math.fround(x)));
    expect(cfg5).toMatchObject({
      newPerDay: 12,
      revPerDay: 0,
      learnSteps: [],
      desiredRetention: 0.9,
      maxIvl: 36500,
      leechAction: 'suspend',
      buryNew: false,
      newOrder: 'due',
      newMix: 'mix',
    });

    // A deck whose config row is missing keeps the default options, and the
    // import says so instead of dropping it silently.
    const orphan = col.deckByName('Orphan')!;
    expect(orphan.configId).toBe(DEFAULT_CONFIG_ID);
    expect(res.skipped.some((s) => s.kind === 'deck' && s.label === 'Orphan')).toBe(true);

    // Filtered decks import with their spec, and their cards stay in the
    // filtered deck with the home deck and original due stored.
    const fmodern = col.deckByName('Filtered Modern')!;
    expect(fmodern.dyn).toEqual({ search: 'deck:Modern Parent', limit: 50, order: 'due', reschedule: true });
    const fcard = col.cards.get(1800000000003)!;
    expect(fcard.deckId).toBe(fmodern.id);
    expect(fcard.odid).toBe(col.deckByName('Modern Parent')!.id);
    expect(fcard.odue).toBe(CRT_DAY + 90);
    expect(fcard.due).toBe(CRT_DAY + 90);
    expect(col.counts(fmodern.id).review).toBe(1);

    // Cards land in their decks; the review card keeps its due date.
    expect(col.cards.get(1800000000001)!.deckId).toBe(child!.id);
    const review = col.cards.get(1800000000002)!;
    expect(review.state).toBe(CardState.Review);
    expect(review.due).toBe(CRT_DAY + 100);
  });

  it('falls back and reports filtered-deck specs it cannot represent', async () => {
    const col = await freshCol();
    const res = await importApkg(col, await buildModernApkg());

    // Relative overdueness has no home in FilteredSpec, so the closest
    // order is used and the extra search term is reported, not dropped.
    const odd = col.deckByName('Filtered Odd')!;
    expect(odd.dyn).toEqual({ search: 'is:due', limit: 10, order: 'due', reschedule: true });
    const entry = res.skipped.find((s) => s.kind === 'deck' && s.label === 'Filtered Odd');
    expect(entry?.reason).toContain('Relative overdueness');
    expect(entry?.reason).toContain('1 more search term');
    // An empty Filtered message imports as a preview deck that gathers nothing.
    expect(col.deckByName('Filtered Empty')!.dyn).toEqual({ search: '', limit: 0, order: 'due', reschedule: false });
  });

  it('falls back to defaults when the deck_config table is absent', async () => {
    const col = await freshCol();
    const res = await importApkg(col, await buildModernApkg({ deckConfigTable: false }));

    expect(res).toMatchObject({ format: 'anki21', notesAdded: 3, cards: 3 });
    expect(res.partial).toBe(true);
    expect(res.skipped.some((s) => s.kind === 'deck' && s.label === 'Deck options')).toBe(true);
    const child = col.deckByName('Modern Parent::Modern Child')!;
    expect(child.configId).toBe(DEFAULT_CONFIG_ID);
    expect(col.configs.get(child.configId)!.name).toBe('Default');
  });

  it('reads protobuf floats, packed and unpacked', () => {
    const msg = new Uint8Array([...pfieldFloat(1, 2.5), ...pfieldFloats(2, [1, 10]), ...pfieldFloat(2, 20)]);
    const f = readProto(msg);
    expect(protoFloat(f, 1)).toBeCloseTo(2.5);
    expect(protoFloatList(f, 2)).toEqual([1, 10, 20]);
    expect(protoFloat(f, 9)).toBeUndefined();
    expect(protoFloatList(f, 9)).toEqual([]);
  });
});

// ---------- visible import warnings (#29) ----------

describe('importApkg corrupt packages (#29)', () => {
  it('fails loudly on truncated protobuf instead of stopping quietly', () => {
    expect(() => readProtoStrict(new Uint8Array([0x0a, 10, 1, 2]), 'test data')).toThrow(/truncated/i);
    expect(() => parseMediaManifest(new Uint8Array([0x0a, 10, 1, 2]))).toThrow(/truncated/i);
  });

  it('rejects a packed float field with a partial trailing value', () => {
    const msg = new Uint8Array(pfieldBytes(1, [1, 2, 3, 4, 5, 6]));
    expect(() => protoFloatList(readProto(msg), 1)).toThrow(/partial/i);
  });

  it('fails clearly on a truncated collection database instead of importing a wrong collection', async () => {
    const col = await freshCol();
    const files = unzipSync(await buildApkg());
    const dbBytes = files['collection.anki2'];
    const truncated = dbBytes.slice(0, Math.floor(dbBytes.length / 2));
    await expect(importApkg(col, zipSync({ 'collection.anki2': truncated }))).rejects.toThrow(/truncated/i);
    expect(col.notes.size).toBe(0);
    expect(col.cards.size).toBe(0);
  });

  it('fails clearly on a collection database with a corrupt header', async () => {
    const col = await freshCol();
    const files = unzipSync(await buildApkg());
    const corrupt = files['collection.anki2'].slice();
    corrupt[0] = 0;
    await expect(importApkg(col, zipSync({ 'collection.anki2': corrupt }))).rejects.toThrow(/not a valid sqlite/i);
    expect(col.notes.size).toBe(0);
  });

  it('fails clearly on a malformed media manifest instead of importing without media', async () => {
    const col = await freshCol();
    const files = unzipSync(await buildApkg());
    const bad = zipSync({
      'collection.anki2': files['collection.anki2'],
      media: new TextEncoder().encode('{not json'),
    });
    await expect(importApkg(col, bad)).rejects.toThrow(/media list/i);
    expect(col.notes.size).toBe(0);
    expect(col.cards.size).toBe(0);
  });

  it('warns when re-imported notes keep their existing note type', async () => {
    const col = await freshCol();
    seedBasicNotetype(col);
    await importApkg(col, await buildNotetypeApkg());
    const res = await importApkg(col, await buildNotetypeApkg({ qfmt: '{{Front}}<br>{{Back}}' }));
    expect(res.notesUpdated).toBe(1);
    // The note keeps the old definition; only new notes use the new one.
    expect(col.notes.get(1700000000101)!.notetypeId).toBe(BASIC_ID);
    const notice = res.notices.find((n) => n.label === 'Basic Test' && /kept.*existing note type/.test(n.reason));
    expect(notice).toBeDefined();
    expect(notice!.reason).toMatch(/1 re-imported note/);
  });

  it('warns for media references the package does not supply', async () => {
    const col = await freshCol();
    const res = await importApkg(col, await buildBrokenMediaApkg());
    expect(res).toMatchObject({ notesAdded: 1, cards: 1, media: 0 });
    // ghost.png is listed in the manifest but its file is missing from
    // the package, so it is skipped and the reference is flagged.
    expect(res.skipped.some((s) => s.kind === 'media' && s.label === 'ghost.png')).toBe(true);
    const ghost = res.notices.find((n) => n.reason.includes('ghost.png'));
    expect(ghost?.label).toBe('note 1700000000201 (Back)');
    expect(ghost?.reason).toMatch(/was listed in this package but was not imported/);
    // missing.mp3 is not in the package at all.
    const missing = res.notices.find((n) => n.reason.includes('missing.mp3'));
    expect(missing?.label).toBe('note 1700000000201 (Front)');
    expect(missing?.reason).toMatch(/not in this package/);
  });

  it('warns when a note carries more fields than its note type has', async () => {
    const col = await freshCol();
    const res = await importApkg(col, await buildBrokenMediaApkg());
    const notice = res.notices.find((n) => n.label === 'note 1700000000201' && /fields/.test(n.reason));
    expect(notice?.reason).toMatch(/3 fields.*has 2/);
    expect(col.notes.get(1700000000201)!.fields).toEqual(['Q [sound:missing.mp3]', 'A <img src="ghost.png">']);
  });

  it('warns when re-imported deck options differ from the stored ones', async () => {
    const col = await freshCol();
    await importApkg(col, await buildConfigApkg(5));
    // The deck keeps the options it has: point it at the default options
    // locally, then re-import a package that assigns it the Custom ones.
    const deck = col.deckByName('CfgDeck')!;
    col.bulk('test', (api) => api.putDeck({ ...deck, configId: DEFAULT_CONFIG_ID }));
    const res = await importApkg(col, await buildConfigApkg(9));
    expect(res.notices.some((n) => n.label === 'Custom' && /differ from the stored options/.test(n.reason))).toBe(true);
    expect(res.notices.some((n) => n.label === 'CfgDeck' && /kept its current deck options/.test(n.reason))).toBe(true);
  });
});
