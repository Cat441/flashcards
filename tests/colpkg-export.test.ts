import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { NT_BASIC, NT_CLOZE } from '../src/core/notetypes';
import { DEFAULT_CONFIG } from '../src/core/scheduler';
import { dayStart } from '../src/core/time';
import { CardState, type Card, type DeckConfig, type Note, type Revlog } from '../src/core/types';
import { exportColpkg } from '../src/exporters/apkg';
import { importApkg } from '../src/importers/apkg';
import { getSql, rows } from '../src/importers/sqljs';

const PARENT = 4000000000001;
const CHILD = 4000000000002;
const FILTERED = 4000000000003;
const SECOND = 4000000000004;
const EMPTY = 4000000000005;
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
 * Seeds a whole collection: two top-level decks (one with a subdeck), a
 * filtered deck, an empty deck, three deck configs (21-, 19- and
 * 17-weight FSRS vectors, with non-default buryInterday/newMix/newGather/
 * reviewSort on the first two), Basic + Cloze notes across every card
 * state, revlog, tags, and media (one image, one sound, one stored but
 * unreferenced file).
 */
async function seedSource() {
  const col = await freshCol();
  const today = col.today;
  const nowSec = Math.floor(Date.now() / 1000);
  const learnDue = (nowSec + 600) * 1000; // whole seconds, 10 minutes out
  const lastReview = 1750000002000;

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
    api.putDeck({
      id: EMPTY, uid: testUid(), rev: 1, v: 1, name: 'Empty', configId: CFG21, mod: 1700000000000,
    });

    api.putNote(mkNote({ id: 1700000000001, guid: 'g-new', notetypeId: NT_BASIC, fields: ['Q new', 'A new'], tags: ['foo', 'bar'] }));
    api.putNote(mkNote({ id: 1700000000002, guid: 'g-learn', notetypeId: NT_BASIC, fields: ['Q learn', 'A learn'] }));
    api.putNote(mkNote({ id: 1700000000003, guid: 'g-review', notetypeId: NT_BASIC, fields: ['Q review', 'A review <img src="pic.png">'], tags: ['leech'] }));
    api.putNote(mkNote({ id: 1700000000004, guid: 'g-susp', notetypeId: NT_BASIC, fields: ['Q susp', 'A susp'] }));
    api.putNote(mkNote({ id: 1700000000005, guid: 'g-cloze', notetypeId: NT_CLOZE, fields: ['{{c1::one}} and {{c2::two}}', 'extra'] }));
    api.putNote(mkNote({ id: 1700000000006, guid: 'g-filt', notetypeId: NT_BASIC, fields: ['Q filt', 'A filt'] }));
    api.putNote(mkNote({ id: 1700000000007, guid: 'g-second', notetypeId: NT_BASIC, fields: ['Q second', 'A second [sound:audio.mp3]'] }));
    api.putNote(mkNote({ id: 1700000000008, guid: 'g-daylearn', notetypeId: NT_BASIC, fields: ['Q daylearn', 'A daylearn'] }));
    api.putNote(mkNote({ id: 1700000000009, guid: 'g-relearn', notetypeId: NT_BASIC, fields: ['Q relearn', 'A relearn'] }));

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
    api.putCard(mkCard({ id: 1800000000008, noteId: 1700000000007, deckId: SECOND, ord: 0, state: CardState.Review, due: today + 40, ivl: 8, ease: 2.5 }));
    api.putCard(mkCard({ id: 1800000000009, noteId: 1700000000008, deckId: CHILD, ord: 0, state: CardState.Learning, due: dayStart(today + 2, 4), step: 0 }));
    api.putCard(mkCard({ id: 1800000000010, noteId: 1700000000009, deckId: CHILD, ord: 0, state: CardState.Relearning, due: learnDue, step: 0, ivl: 7, ease: 2.0 }));

    api.putRevlog(mkRevlog({ id: 1750000001000, cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 10, factor: 2350, time: 4000, type: 1 }));
    api.putRevlog(mkRevlog({ id: 1750000002000, cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 21, factor: 2350, time: 3000, type: 1 }));
    api.putRevlog(mkRevlog({ id: 1750000004000, cardId: 1800000000002, ease: 1, ivl: -60, lastIvl: 0, factor: 0, time: 2000, type: 0 }));
    api.putRevlog(mkRevlog({ id: 1750000005000, cardId: 1800000000010, ease: 3, ivl: 7, lastIvl: 5, factor: 2100, time: 2500, type: 2 }));
  });

  await col.putMedia('pic.png', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }));
  await col.putMedia('audio.mp3', new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'audio/mpeg' }));
  await col.putMedia('unused.png', new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' }));
  await col.flush();
  return { col, today, nowSec, learnDue, lastReview };
}

async function openExportedDb(bytes: Uint8Array) {
  const files = unzipSync(bytes);
  const SQL = await getSql();
  const db = new SQL.Database(files['collection.anki2']);
  return { files, db };
}

describe('exportColpkg structure', () => {
  it('writes the whole collection: every deck, config and note type', async () => {
    const { col } = await seedSource();
    const res = await exportColpkg(col);
    expect(res.filename).toMatch(/^collection-\d{4}-\d{2}-\d{2}\.colpkg$/);
    expect(res).toMatchObject({ decks: 6, configs: 4, notes: 9, cards: 10, revlog: 4, media: 2 });
    expect(res.mediaNames).toEqual(['audio.mp3', 'pic.png']);

    const { files, db } = await openExportedDb(res.bytes);
    try {
      expect(Object.keys(files).sort()).toEqual(['0', '1', 'collection.anki2', 'media']);
      expect(JSON.parse(new TextDecoder().decode(files['media']))).toEqual({ '0': 'audio.mp3', '1': 'pic.png' });

      const colRow = rows<{ models: string; decks: string; dconf: string }>(db, 'SELECT models, decks, dconf FROM col')[0];
      const models = JSON.parse(colRow.models) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      const decks = JSON.parse(colRow.decks) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      const dconf = JSON.parse(colRow.dconf) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      // Every note type, deck and config in the source is in the package —
      // including the empty deck, the second top-level deck, and note
      // types with no notes in the export.
      expect(Object.keys(models).length).toBe(col.notetypes.size);
      expect(Object.keys(decks).length).toBe(col.decks.size);
      expect(Object.keys(dconf).length).toBe(col.configs.size);
      expect(decks[String(EMPTY)]).toMatchObject({ name: 'Empty', conf: CFG21, dyn: 0 });
      expect(decks[String(SECOND)]).toMatchObject({ name: 'Second', conf: CFG19 });
      expect(decks[String(FILTERED)]).toMatchObject({ dyn: 1, resched: true, terms: [['deck:Parent', 25, 6]] });
      // 19 weights go in the FSRS-5 slot; 21 in FSRS-6, 17 in FSRS-4.5.
      expect(dconf[String(CFG19)].fsrsParams5).toHaveLength(19);
      expect(dconf[String(CFG19)].fsrsParams6).toBeUndefined();
      expect(dconf[String(CFG21)].fsrsParams6).toHaveLength(21);
      expect(dconf[String(CFG17)].fsrsWeights).toHaveLength(17);
      // The row counts are the whole collection, not one deck's subtree.
      expect(rows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM notes')[0].n).toBe(9);
      expect(rows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM cards')[0].n).toBe(10);
      expect(rows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM revlog')[0].n).toBe(4);
    } finally {
      db.close();
    }
  });
});

describe('exportColpkg round-trip', () => {
  it('exports and re-imports the whole collection with scheduling, history and media intact', async () => {
    const { col, today, learnDue, lastReview } = await seedSource();
    const res = await exportColpkg(col);

    const target = await freshCol();
    const imported = await importApkg(target, res.bytes);
    expect(imported).toMatchObject({ format: 'anki2', notesAdded: 9, notesUpdated: 0, cards: 10, decks: 5, revlog: 4, media: 2 });
    expect(imported.partial).toBe(false);
    expect(imported.skipped).toEqual([]);
    expect(target.notes.size).toBe(9);
    expect(target.cards.size).toBe(10);
    expect(target.revlog.size).toBe(4);
    // 6 decks in the source; the Default deck already exists in the fresh
    // target, so the import reports the 5 it created.
    expect(target.decks.size).toBe(6);
    expect(target.configs.size).toBe(4);
    expect(target.notetypes.size).toBe(col.notetypes.size);

    const parent = target.deckByName('Parent')!;
    const child = target.deckByName('Parent::Child')!;
    const filtered = target.deckByName('Filtered')!;
    const second = target.deckByName('Second')!;
    expect(target.deckByName('Empty')).toBeDefined();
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
    expect(card(1800000000008)).toMatchObject({ state: CardState.Review, due: today + 40, deckId: second.id });
    expect(card(1800000000009)).toMatchObject({ state: CardState.Learning, due: dayStart(today + 2, 4), step: 0 });
    expect(card(1800000000010)).toMatchObject({ state: CardState.Relearning, due: learnDue, step: 0, ivl: 7 });
    expect(card(1800000000010).ease).toBeCloseTo(2.0);

    expect(target.notes.get(1700000000001)).toMatchObject({ tags: ['foo', 'bar'], fields: ['Q new', 'A new'] });
    expect(target.notes.get(1700000000003)?.fields).toEqual(['Q review', 'A review <img src="pic.png">']);
    expect(target.notes.get(1700000000005)?.notetypeId).toBe(NT_CLOZE);
    expect(target.notes.get(1700000000007)?.fields).toEqual(['Q second', 'A second [sound:audio.mp3]']);

    const cfg = target.configs.get(parent.configId)!;
    expect(cfg).toMatchObject({
      name: 'Custom', newPerDay: 5, revPerDay: 77, learnSteps: [1, 5, 15], relearnSteps: [10, 20],
      graduatingIvl: 2, easyIvl: 6, maxIvl: 1000, minIvl: 2, leechThreshold: 4, leechAction: 'suspend',
      desiredRetention: 0.85, historicalRetention: 0.88,
      buryNew: true, buryReview: false, buryInterday: true,
      newOrder: 'random', newMix: 'after', newGather: 'random', reviewSort: 'random',
    });
    expect(cfg.startingEase).toBeCloseTo(2.3);
    expect(cfg.easyBonus).toBeCloseTo(1.4);
    expect(cfg.hardFactor).toBeCloseTo(1.1);
    expect(cfg.ivlModifier).toBeCloseTo(0.95);
    expect(cfg.lapseMult).toBeCloseTo(0.5);
    expect(cfg.fsrsParams).toEqual(FSRS21);
    // The FSRS-5 vector survives re-import through the fsrsParams5 slot,
    // with its non-default mix/gather/sort settings.
    const secondCfg = target.configs.get(second.configId)!;
    expect(secondCfg).toMatchObject({
      name: 'FSRS5', newPerDay: 20, desiredRetention: 0.92,
      buryInterday: false, newMix: 'before', newGather: 'deck', reviewSort: 'due',
    });
    expect(secondCfg.fsrsParams).toEqual(FSRS19);
    const childCfg = target.configs.get(child.configId)!;
    expect(childCfg.fsrsParams).toEqual(FSRS17);

    expect(target.revlog.get(1750000001000)).toMatchObject({
      cardId: 1800000000003, ease: 3, ivl: 21, lastIvl: 10, factor: 2350, time: 4000, type: 1,
    });
    expect(target.revlog.get(1750000005000)).toMatchObject({ cardId: 1800000000010, ease: 3, type: 2 });

    expect(target.mediaNames.has('pic.png')).toBe(true);
    expect(target.mediaNames.has('audio.mp3')).toBe(true);
    expect(target.mediaNames.has('unused.png')).toBe(false);
    expect([...new Uint8Array(await (await target.getMedia('pic.png'))!.arrayBuffer())]).toEqual([137, 80, 78, 71]);
    expect([...new Uint8Array(await (await target.getMedia('audio.mp3'))!.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
  });

  it('re-importing the same package merges without silently overwriting', async () => {
    const { col } = await seedSource();
    const res = await exportColpkg(col);

    const target = await freshCol();
    const first = await importApkg(target, res.bytes);
    expect(first.partial).toBe(false);

    // Change a stored config and a note in the target, then restore the
    // same package again: the stored config must be kept (with a notice),
    // notes update in place (counted, not silent), and nothing duplicates.
    const custom = target.configs.get(CFG21)!;
    target.saveConfig({ ...custom, newPerDay: 999 });
    const note = target.notes.get(1700000000001)!;
    target.bulk('edit', (api) => {
      api.putNote({ ...note, fields: ['CHANGED', 'A new'] });
    });
    await target.flush();

    const second = await importApkg(target, res.bytes);
    // The 4 revlog rows are already in the collection, so they are
    // reported as skipped (not silently dropped, not duplicated) — that
    // is what makes the re-import partial. Their reason names the card,
    // not the revlog row: re-imported cards are skipped before the
    // card map is built, so the revlog loop sees no card for them.
    expect(second.partial).toBe(true);
    expect(second.skippedTotal).toBe(4);
    expect(
      second.skipped.every(
        (s) => s.kind === 'revlog' && s.reason === 'its card was skipped or is missing from this package',
      ),
    ).toBe(true);
    expect(second.notesAdded).toBe(0);
    expect(second.notesUpdated).toBe(9);
    expect(second.cards).toBe(0);
    expect(second.revlog).toBe(0);
    expect(target.notes.size).toBe(9);
    expect(target.cards.size).toBe(10);
    expect(target.revlog.size).toBe(4);
    expect(target.decks.size).toBe(6);
    expect(target.configs.size).toBe(4);
    // The stored options win over the package's, and the summary says so.
    expect(target.configs.get(CFG21)!.newPerDay).toBe(999);
    expect(second.notices.some((n) => n.reason.includes('stored options were kept'))).toBe(true);
    // The note was updated in place from the package (counted above), not
    // duplicated and not left with the edited text.
    expect(target.notes.get(1700000000001)?.fields).toEqual(['Q new', 'A new']);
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
    const res = await exportColpkg(col);
    expect(res).toMatchObject({ notes: 1000, cards: 1000, revlog: 0, media: 0 });
    expect(res.filename).toMatch(/^collection-\d{4}-\d{2}-\d{2}\.colpkg$/);
    expect(res.bytes.length).toBeGreaterThan(0);
    const { db } = await openExportedDb(res.bytes);
    try {
      expect(rows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM notes')[0].n).toBe(1000);
      expect(rows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM cards')[0].n).toBe(1000);
    } finally {
      db.close();
    }
  }, 30000);
});
