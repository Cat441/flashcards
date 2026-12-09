import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { NT_BASIC, NT_CLOZE } from '../src/core/notetypes';
import { DEFAULT_CONFIG } from '../src/core/scheduler';
import { dayStart } from '../src/core/time';
import { CardState, type Card, type DeckConfig, type Note, type Revlog } from '../src/core/types';
import { exportApkg, referencedMediaNames, stripHtmlPreservingMedia } from '../src/exporters/apkg';
import { importApkg } from '../src/importers/apkg';
import { getSql, rows } from '../src/importers/sqljs';

const PARENT = 4000000000001;
const CHILD = 4000000000002;
const FILTERED = 4000000000003;
const CFG21 = 4000000000009;
const CFG17 = 4000000000010;

const FSRS21 = [
  0.4023, 1.0692, 3.2101, 14.1023, 5.2134, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793,
  0.3246, 1.587, 0.2272, 2.8755, 0.31, 0.72, 0.12, 0.15,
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
 * Seeds a collection with one of every card state, FSRS memory state,
 * revlog, tags, media references (one image, one sound, one stored but
 * unreferenced file), a filtered deck holding one card, and two deck
 * configs (a 21-weight FSRS-6 vector and a 17-weight FSRS-4.5 vector).
 * Returns the export inputs the tests assert against.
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

    api.putRevlog(mkRevlog({ id: 1750000001000, cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 10, factor: 2350, time: 4000, type: 1 }));
    api.putRevlog(mkRevlog({ id: 1750000002000, cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 21, factor: 2350, time: 3000, type: 1 }));
    api.putRevlog(mkRevlog({ id: 1750000004000, cardId: 1800000000002, ease: 1, ivl: -60, lastIvl: 0, factor: 0, time: 2000, type: 0 }));
    api.putRevlog(mkRevlog({ id: 1750000005000, cardId: 1800000000011, ease: 3, ivl: 7, lastIvl: 5, factor: 2100, time: 2500, type: 2 }));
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

describe('exportApkg structure', () => {
  it('writes a schema-11 database with the exact tables and columns', async () => {
    const { col, today } = await seedSource();
    const res = await exportApkg(col, PARENT);
    expect(res.filename).toBe('Parent.apkg');
    expect(res).toMatchObject({ deckName: 'Parent', notes: 12, cards: 13, revlog: 4, media: 2 });

    const { db } = await openExportedDb(res.bytes);
    try {
      const tables = rows<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
      expect(tables.map((t) => t.name)).toEqual(['cards', 'col', 'graves', 'notes', 'revlog']);
      const columns = (table: string) =>
        rows<{ name: string }>(db, `PRAGMA table_info(${table})`).map((r) => r.name);
      expect(columns('col')).toEqual(['id', 'crt', 'mod', 'scm', 'ver', 'dty', 'usn', 'ls', 'conf', 'models', 'decks', 'dconf', 'tags']);
      expect(columns('notes')).toEqual(['id', 'guid', 'mid', 'mod', 'usn', 'tags', 'flds', 'sfld', 'csum', 'flags', 'data']);
      expect(columns('cards')).toEqual(['id', 'nid', 'did', 'ord', 'mod', 'usn', 'type', 'queue', 'due', 'ivl', 'factor', 'reps', 'lapses', 'left', 'odue', 'odid', 'flags', 'data']);
      expect(columns('revlog')).toEqual(['id', 'cid', 'usn', 'ease', 'ivl', 'lastIvl', 'factor', 'time', 'type']);
      expect(columns('graves')).toEqual(['usn', 'oid', 'type']);

      const colRow = rows<{ crt: number; ver: number }>(db, 'SELECT crt, ver FROM col')[0];
      expect(colRow.ver).toBe(11);
      // crt is the day-start of the earliest due day in the export (the
      // day-learning card, due today+2), in seconds.
      expect(colRow.crt).toBe(Math.floor(dayStart(today + 2, 4) / 1000));
    } finally {
      db.close();
    }
  });

  it('writes cards with Anki due/queue/left/factor/data values', async () => {
    const { col, today, nowSec, learnDue } = await seedSource();
    const res = await exportApkg(col, PARENT);
    const crtDay = today + 2; // earliest due day: the day-learning card
    const { db } = await openExportedDb(res.bytes);
    try {
      type CardRow = { id: number; did: number; type: number; queue: number; due: number; ivl: number; factor: number; left: number; odue: number; odid: number; flags: number; data: string };
      const byId = new Map(
        rows<CardRow>(db, 'SELECT id, did, type, queue, due, ivl, factor, left, odue, odid, flags, data FROM cards').map((r) => [r.id, r]),
      );
      // New: 0-based position (app due 3 -> raw 2), queue 0.
      expect(byId.get(1800000000001)).toMatchObject({ type: 0, queue: 0, due: 2, ivl: 0, factor: 0, left: 0 });
      // Learning, intraday: Unix seconds, queue 1, 2 steps left of 2.
      expect(byId.get(1800000000002)).toMatchObject({ type: 1, queue: 1, due: nowSec + 600, left: 2, data: '' });
      // Review: days since crt, queue 2, FSRS state + last review in data.
      expect(byId.get(1800000000003)).toMatchObject({
        type: 2, queue: 2, due: 100 - 2, ivl: 21, factor: 2350, left: 0, flags: 3,
        data: '{"s":21.5,"d":5.25,"lrt":1750000002}',
      });
      // Suspended / buried keep their type and take queue -1 / -2 / -3.
      expect(byId.get(1800000000004)).toMatchObject({ type: 2, queue: -1, due: 50 - 2 });
      expect(byId.get(1800000000008)).toMatchObject({ type: 2, queue: -2, due: 50 - 2 });
      expect(byId.get(1800000000009)).toMatchObject({ type: 2, queue: -3, due: 60 - 2 });
      // Day-learning: day number since crt, queue 3.
      expect(byId.get(1800000000010)).toMatchObject({ type: 1, queue: 3, due: 0, left: 2 });
      // Relearning, intraday: queue 1, 1 step left of 1, interval kept.
      expect(byId.get(1800000000011)).toMatchObject({ type: 3, queue: 1, due: nowSec + 600, ivl: 7, factor: 2000, left: 1 });
      // Filtered-deck card: did is the filtered deck, odue/odid carry the home due/deck.
      expect(byId.get(1800000000007)).toMatchObject({ type: 2, queue: 2, did: FILTERED, due: 90 - 2, odue: 90 - 2, odid: PARENT });
      expect(crtDay).toBe(today + 2);
      expect(learnDue).toBe((nowSec + 600) * 1000);
    } finally {
      db.close();
    }
  });

  it('writes notes with tags, sort field, checksum, and the JSON blobs', async () => {
    const { col } = await seedSource();
    const res = await exportApkg(col, PARENT);
    const { db } = await openExportedDb(res.bytes);
    try {
      type NoteRow = { id: number; tags: string; flds: string; sfld: string; csum: number };
      const notes = new Map(
        rows<NoteRow>(db, 'SELECT id, tags, flds, sfld, csum FROM notes').map((r) => [r.id, r]),
      );
      expect(notes.get(1700000000001)).toMatchObject({ tags: ' foo bar ', flds: 'Q new\x1fA new' });
      expect(notes.get(1700000000003)?.flds).toBe('Q review\x1fA review <img src="pic.png">');
      // Sort field: HTML stripped; checksum: first 4 bytes of the SHA-1
      // of the stripped first field, big-endian (Anki's field_checksum).
      const html = notes.get(1700000000012)!;
      expect(html.sfld).toBe('Bold question');
      const digest = createHash('sha1').update('Bold question').digest();
      expect(html.csum).toBe(digest.readUInt32BE(0));

      const colRow = rows<{ models: string; decks: string; dconf: string }>(db, 'SELECT models, decks, dconf FROM col')[0];
      const models = JSON.parse(colRow.models) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(models['1']).toMatchObject({ name: 'Basic', type: 0, sortf: 0 });
      expect(models['1'].tmpls[0]).toMatchObject({ name: 'Card 1', ord: 0, qfmt: '{{Front}}' });
      expect(models['1'].req).toEqual([[0, 'any', [0]]]);
      expect(models['3']).toMatchObject({ name: 'Cloze', type: 1 });
      expect(models['3'].req).toEqual([[0, 'any', [0]]]);

      const decks = JSON.parse(colRow.decks) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(decks[String(PARENT)]).toMatchObject({ name: 'Parent', conf: CFG21, dyn: 0 });
      expect(decks[String(CHILD)].name).toBe('Parent\x1fChild');
      expect(decks[String(FILTERED)]).toMatchObject({ dyn: 1, resched: true, terms: [['deck:Parent', 25, 6]] });

      const dconf = JSON.parse(colRow.dconf) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(dconf['1']).toBeDefined();
      const custom = dconf[String(CFG21)];
      expect(custom).toMatchObject({
        name: 'Custom',
        new: { perDay: 5, delays: [1, 5, 15], ints: [2, 6, 0], initialFactor: 2300, order: 0 },
        rev: { perDay: 77, ease4: 1.4, hardFactor: 1.1, ivlFct: 0.95, maxIvl: 1000 },
        lapse: { delays: [10, 20], leechFails: 4, leechAction: 0, minInt: 2, mult: 0.5 },
        desiredRetention: 0.85,
        sm2Retention: 0.88,
        historicalRetention: 0.88,
      });
      // 21 weights go in the FSRS-6 slot; 17 weights in the FSRS-4.5 slot.
      expect(custom.fsrsParams6).toHaveLength(21);
      expect(custom.fsrsWeights).toBeUndefined();
      const old = dconf[String(CFG17)];
      expect(old.fsrsWeights).toHaveLength(17);
      expect(old.fsrsParams6).toBeUndefined();

      // Revlog factor is written as stored, never recomputed.
      const rl = rows<{ factor: number }>(db, 'SELECT factor FROM revlog WHERE id = 1750000001000')[0];
      expect(rl.factor).toBe(2350);
    } finally {
      db.close();
    }
  });

  it('writes the legacy media manifest and only referenced media', async () => {
    const { col } = await seedSource();
    const res = await exportApkg(col, PARENT);
    const { files } = await openExportedDb(res.bytes);
    expect(Object.keys(files).sort()).toEqual(['0', '1', 'collection.anki2', 'media']);
    expect(JSON.parse(new TextDecoder().decode(files['media']))).toEqual({ '0': 'audio.mp3', '1': 'pic.png' });
    expect([...files['0']]).toEqual([1, 2, 3, 4, 5]);
    expect([...files['1']]).toEqual([137, 80, 78, 71]);
    expect(res.mediaNames).toEqual(['audio.mp3', 'pic.png']);
  });
});

describe('exportApkg round-trip', () => {
  it('exports and re-imports with scheduling, history and media intact', async () => {
    const { col, today, nowSec, learnDue, lastReview, lrtOnly } = await seedSource();
    const res = await exportApkg(col, PARENT);
    expect(res.filename).toBe('Parent.apkg');

    const target = await freshCol();
    const imported = await importApkg(target, res.bytes);
    expect(imported).toMatchObject({ format: 'anki2', notesAdded: 12, notesUpdated: 0, cards: 13, decks: 3, revlog: 4, media: 2 });
    expect(imported.partial).toBe(false);
    expect(imported.skipped).toEqual([]);
    expect(target.notes.size).toBe(12);
    expect(target.cards.size).toBe(13);
    expect(target.revlog.size).toBe(4);

    const parent = target.deckByName('Parent')!;
    const child = target.deckByName('Parent::Child')!;
    const filtered = target.deckByName('Filtered')!;
    expect(filtered.dyn).toEqual({ search: 'deck:Parent', limit: 25, order: 'due', reschedule: true });

    const card = (id: number) => target.cards.get(id)!;
    expect(card(1800000000001)).toMatchObject({ state: CardState.New, due: 3, deckId: parent.id });
    expect(card(1800000000002)).toMatchObject({ state: CardState.Learning, due: learnDue, step: 0 });
    const review = card(1800000000003);
    expect(review).toMatchObject({
      state: CardState.Review, due: today + 100, ivl: 21, reps: 5, lapses: 1, flag: 3, deckId: child.id,
    });
    expect(review.ease).toBeCloseTo(2.35);
    expect(review.stability).toBe(21.5);
    expect(review.difficulty).toBe(5.25);
    expect(review.lastReview).toBe(lastReview);
    expect(card(1800000000004)).toMatchObject({ suspended: true, due: today + 50 });
    expect(card(1800000000005)).toMatchObject({ state: CardState.New, due: 1, ord: 0 });
    expect(card(1800000000006)).toMatchObject({ state: CardState.New, due: 2, ord: 1 });
    const filt = card(1800000000007);
    expect(filt).toMatchObject({ state: CardState.Review, due: today + 90, deckId: filtered.id, odid: parent.id, odue: today + 90 });
    expect(card(1800000000008)).toMatchObject({ buried: 1, buriedDay: today, due: today + 50 });
    expect(card(1800000000009)).toMatchObject({ buried: 2, buriedDay: today, due: today + 60 });
    expect(card(1800000000010)).toMatchObject({ state: CardState.Learning, due: dayStart(today + 2, 4), step: 0 });
    expect(card(1800000000011)).toMatchObject({ state: CardState.Relearning, due: learnDue, step: 0, ivl: 7 });
    expect(card(1800000000011).ease).toBeCloseTo(2.0);
    // No revlog for this card: lastReview comes back through `lrt` in card data.
    expect(card(1800000000012)).toMatchObject({ state: CardState.Review, due: today + 30, lastReview: lrtOnly });
    expect(card(1800000000013)).toMatchObject({ state: CardState.New, due: 4 });

    expect(target.notes.get(1700000000001)).toMatchObject({ tags: ['foo', 'bar'], fields: ['Q new', 'A new'] });
    expect(target.notes.get(1700000000003)?.fields).toEqual(['Q review', 'A review <img src="pic.png">']);
    expect(target.notes.get(1700000000005)?.notetypeId).toBe(NT_CLOZE);
    expect(target.notetypes.get(NT_BASIC)?.templates[0].qfmt).toBe('{{Front}}');

    const cfg = target.configs.get(parent.configId)!;
    expect(cfg).toMatchObject({
      name: 'Custom', newPerDay: 5, revPerDay: 77, learnSteps: [1, 5, 15], relearnSteps: [10, 20],
      graduatingIvl: 2, easyIvl: 6, maxIvl: 1000, minIvl: 2, leechThreshold: 4, leechAction: 'suspend',
      desiredRetention: 0.85, historicalRetention: 0.88,
    });
    expect(cfg.startingEase).toBeCloseTo(2.3);
    expect(cfg.easyBonus).toBeCloseTo(1.4);
    expect(cfg.hardFactor).toBeCloseTo(1.1);
    expect(cfg.ivlModifier).toBeCloseTo(0.95);
    expect(cfg.lapseMult).toBeCloseTo(0.5);
    expect(cfg.fsrsParams).toEqual(FSRS21);
    const childCfg = target.configs.get(child.configId)!;
    expect(childCfg.fsrsParams).toEqual(FSRS17);

    expect(target.revlog.get(1750000001000)).toMatchObject({
      cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 10, factor: 2350, time: 4000, type: 1,
    });

    expect(target.mediaNames.has('pic.png')).toBe(true);
    expect(target.mediaNames.has('audio.mp3')).toBe(true);
    expect(target.mediaNames.has('unused.png')).toBe(false);
    expect([...new Uint8Array(await (await target.getMedia('pic.png'))!.arrayBuffer())]).toEqual([137, 80, 78, 71]);
    expect([...new Uint8Array(await (await target.getMedia('audio.mp3'))!.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
    expect(nowSec).toBeGreaterThan(0);
  });

  it('exports 1,000 cards without error', async () => {
    const col = await freshCol();
    const deck = col.getOrCreateDeck('Big');
    col.bulk('seed', (api) => {
      for (let i = 0; i < 1000; i++) {
        const nid = 1700000010001 + i;
        api.putNote(mkNote({ id: nid, guid: `g-big-${i}`, notetypeId: NT_BASIC, fields: [`Q ${i}`, `A ${i}`] }));
        api.putCard(mkCard({ id: 1800000010001 + i, noteId: nid, deckId: deck.id, ord: 0, state: CardState.New, due: i + 1 }));
      }
    });
    const res = await exportApkg(col, deck.id);
    expect(res).toMatchObject({ notes: 1000, cards: 1000, revlog: 0, media: 0 });
    expect(res.bytes.length).toBeGreaterThan(0);
    const { db } = await openExportedDb(res.bytes);
    try {
      expect(rows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM notes')[0].n).toBe(1000);
      expect(rows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM cards')[0].n).toBe(1000);
    } finally {
      db.close();
    }
  }, 30000);

  it('rejects an unknown deck', async () => {
    const col = await freshCol();
    await expect(exportApkg(col, 9999999999999)).rejects.toThrow(/deck not found/i);
  });
});

describe('exporter helpers', () => {
  it('strips HTML for the sort field, keeping media filenames', () => {
    expect(stripHtmlPreservingMedia('<b>Bold</b> <img src="pic.png"> &amp; [sound:x.mp3]')).toBe(
      'Bold  pic.png  & [sound:x.mp3]',
    );
    expect(stripHtmlPreservingMedia('plain text')).toBe('plain text');
    expect(stripHtmlPreservingMedia('<style>.x{}</style>kept')).toBe('kept');
  });

  it('finds only local media references in note fields', () => {
    const notes = [
      mkNote({
        id: 1, guid: 'g', notetypeId: NT_BASIC,
        fields: ['<img src="a.png"> [sound:b.mp3]', 'see https://example.com/c.png and <img src="data:image/png;base64,xx">'],
      }),
    ];
    expect([...referencedMediaNames(notes)].sort()).toEqual(['a.png', 'b.mp3']);
  });
});
