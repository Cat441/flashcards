import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { NT_BASIC, NT_CLOZE_TEXT } from '../src/core/notetypes';
import { importApkg, parseMediaManifest, readProtoStrict } from '../src/importers/apkg';
import { importCsv } from '../src/importers/csv';
import {
  SkipLog,
  checkFileSize,
  inspectZip,
  mediaMimeType,
  unsafeMediaNameReason,
} from '../src/importers/limits';
import { getSql, openDatabase } from '../src/importers/sqljs';

const BASIC_ID = 1111111111111;
const UNKNOWN_MID = 9999999999999;
const MB = 1024 * 1024;

/**
 * Builds a minimal valid zstd frame holding `content` verbatim in a single
 * raw block: magic, single-segment descriptor (0x20, 1-byte content size),
 * the size, then one last raw block. fzstd is decompression-only, so tests
 * hand-roll frames instead of compressing (RFC 8878).
 */
function zstdRaw(content: Uint8Array): Uint8Array<ArrayBuffer> {
  if (content.length > 255) throw new Error('zstdRaw only supports contents up to 255 bytes');
  const out = new Uint8Array(9 + content.length);
  out.set([0x28, 0xb5, 0x2f, 0xfd, 0x20, content.length], 0);
  const header = (content.length << 3) | 1; // last block, raw type, size
  out[6] = header & 0xff;
  out[7] = (header >> 8) & 0xff;
  out[8] = (header >> 16) & 0xff;
  out.set(content, 9);
  return out;
}

async function freshCol() {
  const persistence = new MemoryPersistence();
  const col = new Collection(persistence);
  await col.load();
  return { col, persistence };
}

interface FixtureOpts {
  /** Raw col.models JSON (string) to inject; a malformed string tests strict parsing. */
  models?: string;
  /** Manifest entry -> filename; null omits the manifest entirely. */
  media?: Record<string, string> | null;
  /** Zip entry -> bytes for media files. */
  mediaFiles?: Record<string, Uint8Array>;
  /** Notes to insert: [id, guid, mid, front, back]. */
  notes?: [number, string, number, string, string][];
  /** Cards to insert: [id, nid, ord]. */
  cards?: [number, number, number][];
  /** Revlog rows to insert: [id, cid]. */
  revlog?: [number, number][];
}

async function buildApkg(opts: FixtureOpts = {}): Promise<Uint8Array> {
  const SQL = await getSql();
  const db = new SQL.Database();
  db.run(`CREATE TABLE col (id integer primary key, crt integer, mod integer, scm integer, ver integer, dty integer, usn integer, ls integer, conf text, models text, decks text, dconf text, tags text);
CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, usn integer, tags text, flds text, sfld integer, csum integer, flags integer, data text);
CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, mod integer, usn integer, type integer, queue integer, due integer, ivl integer, factor integer, reps integer, lapses integer, left integer, odue integer, odid integer, flags integer, data text);
CREATE TABLE revlog (id integer primary key, cid integer, usn integer, ease integer, ivl integer, lastIvl integer, factor integer, time integer, type integer);
CREATE TABLE graves (usn integer, oid integer, type integer);`);

  const models =
    opts.models ??
    JSON.stringify({
      [BASIC_ID]: {
        id: BASIC_ID,
        name: 'Basic Test',
        type: 0,
        flds: [
          { name: 'Front', ord: 0 },
          { name: 'Back', ord: 1 },
        ],
        tmpls: [{ name: 'Card 1', ord: 0, qfmt: '{{Front}}', afmt: '{{FrontSide}}' }],
        css: '',
        sortf: 0,
      },
    });
  const decks = { '1': { id: 1, name: 'Default', conf: 1, dyn: 0 } };
  db.run('INSERT INTO col VALUES (1, 1700000000, 0, 0, 11, 0, 0, 0, "{}", ?, ?, "{}", "{}")', [
    models,
    JSON.stringify(decks),
  ]);

  const notes: [number, string, number, string, string][] = opts.notes ?? [
    [1700000000001, 'g-good', BASIC_ID, 'Q good', 'A good'],
    [1700000000002, 'g-unknown-nt', UNKNOWN_MID, 'Q unknown', 'A unknown'],
    [1700000000003, 'g-media', BASIC_ID, 'Q <img src="pic.png">', 'A media'],
  ];
  for (const [id, guid, mid, front, back] of notes) {
    db.run('INSERT INTO notes VALUES (?, ?, ?, 1700000000, 0, "", ?, 0, 0, 0, "")', [id, guid, mid, `${front}\x1f${back}`]);
  }
  const cards: [number, number, number][] = opts.cards ?? [
    [1800000000001, 1700000000001, 0],
    [1800000000002, 1700000000001, 5], // template 5 does not exist on a 1-template note type
    [1800000000003, 1700000000002, 0], // note with an unknown note type
    [1800000000004, 1700000000003, 0],
  ];
  for (const [id, nid, ord] of cards) {
    db.run('INSERT INTO cards VALUES (?, ?, 1, ?, 1700000000, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, "")', [id, nid, ord]);
  }
  const revlog: [number, number][] = opts.revlog ?? [
    [1750000001000, 1800000000001],
    [1750000002000, 1800000000003], // review of a card that is skipped
  ];
  for (const [id, cid] of revlog) {
    db.run('INSERT INTO revlog VALUES (?, ?, 0, 3, 0, 0, 0, 1000, 1)', [id, cid]);
  }
  const dbBytes = db.export();
  db.close();

  const entries: Record<string, Uint8Array> = { 'collection.anki2': dbBytes };
  const media = opts.media === undefined ? { '0': 'pic.png', '1': '../evil.png', '2': 'gone.mp3', '3': 'run.exe' } : opts.media;
  if (media) entries['media'] = new TextEncoder().encode(JSON.stringify(media));
  for (const [entry, bytes] of Object.entries(opts.mediaFiles ?? { '0': new Uint8Array([137, 80, 78, 71]) })) {
    entries[entry] = bytes;
  }
  return zipSync(entries);
}

/** A clean fixture: one good note, card, review and media file. */
async function buildCleanApkg(): Promise<Uint8Array> {
  return buildApkg({
    notes: [[1700000000001, 'g-good', BASIC_ID, 'Q good', 'A good']],
    cards: [[1800000000001, 1700000000001, 0]],
    revlog: [[1750000001000, 1800000000001]],
    media: { '0': 'pic.png', '1': 'sound.mp3' },
    mediaFiles: { '0': new Uint8Array([137, 80, 78, 71]), '1': new Uint8Array([73, 68, 51]) },
  });
}

async function buildDbBytes(): Promise<Uint8Array> {
  const SQL = await getSql();
  const db = new SQL.Database();
  db.run('CREATE TABLE col (id integer primary key, crt integer, models text, decks text, dconf text)');
  db.run('INSERT INTO col VALUES (1, 1700000000, "{}", "{}", "{}")');
  db.run('CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, tags text, flds text)');
  db.run('CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, mod integer, type integer, queue integer, due integer, ivl integer, factor integer, reps integer, lapses integer, left integer, odue integer, odid integer, flags integer, data text)');
  db.run('CREATE TABLE revlog (id integer primary key, cid integer, ease integer, ivl integer, lastIvl integer, factor integer, time integer, type integer)');
  const out = db.export();
  db.close();
  return out;
}

describe('file-size gate', () => {
  it('rejects packages over 500 MB and text files over 100 MB before parsing', () => {
    expect(() => checkFileSize('deck.apkg', 500 * MB + 1)).toThrow(/over the 500 MB/);
    expect(() => checkFileSize('deck.colpkg', 500 * MB + 1)).toThrow(/over the 500 MB/);
    expect(() => checkFileSize('collection.anki2', 500 * MB + 1)).toThrow(/over the 500 MB/);
    expect(() => checkFileSize('store.db', 500 * MB + 1)).toThrow(/over the 500 MB/);
    expect(() => checkFileSize('notes.csv', 100 * MB + 1)).toThrow(/over the 100 MB/);
    expect(() => checkFileSize('notes.txt', 100 * MB + 1)).toThrow(/over the 100 MB/);
    expect(() => checkFileSize('backup.json', 100 * MB + 1)).toThrow(/over the 100 MB/);
    expect(() => checkFileSize('deck.apkg', 500 * MB)).not.toThrow();
    expect(() => checkFileSize('notes.csv', 100 * MB)).not.toThrow();
  });

  it('rejects an over-cap file in importApkg without writing anything', async () => {
    const { col } = await freshCol();
    const apkg = await buildCleanApkg();
    await expect(importApkg(col, apkg, { limits: { maxFileBytes: 100 } })).rejects.toThrow(/over the 100 B/);
    expect(col.notes.size).toBe(0);
    expect(col.cards.size).toBe(0);
  });
});

describe('zip pre-check', () => {
  it('aborts a high-ratio zip (ZIP bomb) before decompressing it', async () => {
    const { col } = await freshCol();
    const bomb = zipSync({
      'collection.anki2': await buildDbBytes(),
      big: new Uint8Array(5_000_000), // zeros: ~1000:1 compression
    });
    await expect(importApkg(col, bomb, { limits: { maxZipCompressionRatio: 10 } })).rejects.toThrow(/ZIP bomb/);
    expect(col.notes.size).toBe(0);
  });

  it('aborts a zip whose total uncompressed size is over the cap', async () => {
    const { col } = await freshCol();
    const big = zipSync({
      'collection.anki2': await buildDbBytes(),
      big: new Uint8Array(5_000_000),
    });
    await expect(importApkg(col, big, { limits: { maxZipUncompressedBytes: 1_000_000 } })).rejects.toThrow(/expands to/);
    expect(col.notes.size).toBe(0);
  });

  it('aborts a zip with too many entries', async () => {
    const { col } = await freshCol();
    const entries: Record<string, Uint8Array> = { 'collection.anki2': await buildDbBytes() };
    for (let i = 0; i < 150; i++) entries[`f${i}`] = new Uint8Array([i]);
    await expect(importApkg(col, zipSync(entries), { limits: { maxZipEntries: 100 } })).rejects.toThrow(/151 files/);
  });

  it('reads the declared sizes from the central directory without decompressing', async () => {
    const zipped = zipSync({ 'collection.anki2': await buildDbBytes() });
    // Find the end-of-central-directory record and patch the first central
    // entry's declared uncompressed size to 600 MB.
    const view = new DataView(zipped.buffer, zipped.byteOffset, zipped.byteLength);
    let eocd = -1;
    for (let i = zipped.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    expect(eocd).toBeGreaterThan(0);
    const cdOffset = view.getUint32(eocd + 16, true);
    const patched = new Uint8Array(zipped);
    new DataView(patched.buffer).setUint32(cdOffset + 24, 600_000_000, true);
    expect(() => inspectZip(patched)).toThrow(/per-file/);
  });
});

describe('malformed input fails loudly', () => {
  it('rejects a truncated protobuf instead of stopping quietly', () => {
    expect(() => readProtoStrict(new Uint8Array([0x0a, 10, 1, 2]), 'test')).toThrow(/truncated or malformed/);
    expect(() => parseMediaManifest(new Uint8Array([0x0a, 10, 1, 2]))).toThrow(/media list/);
    expect(() => readProtoStrict(new Uint8Array([0x0f]), 'test')).toThrow(/malformed/); // wire type 7
  });

  it('rejects bytes that are not a SQLite database', async () => {
    await expect(openDatabase(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]))).rejects.toThrow(
      /Not a valid SQLite database/,
    );
    const { col } = await freshCol();
    const bad = zipSync({ 'collection.anki2': new TextEncoder().encode('this is not sqlite at all........') });
    await expect(importApkg(col, bad)).rejects.toThrow(/Not a valid SQLite database/);
    expect(col.notes.size).toBe(0);
  });

  it('rejects malformed JSON in the collection blobs instead of degrading to {}', async () => {
    const { col } = await freshCol();
    const apkg = await buildApkg({ models: '{not json', media: null });
    await expect(importApkg(col, apkg)).rejects.toThrow(/malformed JSON/);
    expect(col.notes.size).toBe(0);
  });

  it('rejects a truncated modern media manifest instead of importing without media', async () => {
    const { col } = await freshCol();
    // A valid zstd blob of a truncated protobuf manifest.
    const manifest = zstdRaw(new Uint8Array([0x0a, 10, 1, 2]));
    const files = unzipSync(await buildCleanApkg());
    files['media'] = manifest;
    const apkg = zipSync(files);
    await expect(importApkg(col, apkg)).rejects.toThrow(/media list/);
    expect(col.notes.size).toBe(0);
  });

  it('rejects a package over the row-count caps before writing anything', async () => {
    const { col } = await freshCol();
    const apkg = await buildApkg();
    await expect(importApkg(col, apkg, { limits: { maxNotes: 1 } })).rejects.toThrow(/3 notes/);
    expect(col.notes.size).toBe(0);
    expect(col.cards.size).toBe(0);
  });
});

describe('media limits and safety', () => {
  it('rejects path-traversal media names and reports them', async () => {
    const { col } = await freshCol();
    const apkg = await buildApkg({
      media: { '0': 'pic.png', '1': '../evil.png', '2': '/abs.png', '3': 'a/b.png', '4': 'sub\\evil.png' },
      mediaFiles: { '0': new Uint8Array([137, 80, 78, 71]) },
    });
    const res = await importApkg(col, apkg);
    expect(res.media).toBe(1);
    expect(res.partial).toBe(true);
    for (const bad of ['../evil.png', '/abs.png', 'a/b.png', 'sub\\evil.png']) {
      expect(col.mediaNames.has(bad)).toBe(false);
      const entry = res.skipped.find((s) => s.kind === 'media' && s.label === bad);
      expect(entry).toBeDefined();
      expect(entry!.reason).toMatch(/path|absolute/i);
    }
    expect(col.mediaNames.has('pic.png')).toBe(true);
  });

  it('reports missing and unsupported media files instead of skipping silently', async () => {
    const { col } = await freshCol();
    const res = await importApkg(col, await buildApkg());
    expect(res.media).toBe(1);
    const gone = res.skipped.find((s) => s.label === 'gone.mp3');
    expect(gone).toBeDefined();
    expect(gone!.reason).toMatch(/missing from the package/);
    const exe = res.skipped.find((s) => s.label === 'run.exe');
    expect(exe).toBeDefined();
    expect(exe!.reason).toMatch(/not supported/);
  });

  it('stores a real MIME type for imported media', async () => {
    const { col, persistence } = await freshCol();
    await importApkg(col, await buildCleanApkg());
    await col.flush();
    const png = persistence.data.get('media')?.get('pic.png') as { data: Blob } | undefined;
    expect(png?.data.type).toBe('image/png');
    const mp3 = persistence.data.get('media')?.get('sound.mp3') as { data: Blob } | undefined;
    expect(mp3?.data.type).toBe('audio/mpeg');
  });

  it('skips a media file over the per-file cap and a total over the total cap', async () => {
    const { col } = await freshCol();
    const big = new Uint8Array(20).fill(7);
    const res = await importApkg(col, await buildApkg({ mediaFiles: { '0': big } }), {
      limits: { maxMediaFileBytes: 10 },
    });
    expect(res.media).toBe(0);
    expect(res.skipped.find((s) => s.label === 'pic.png')?.reason).toMatch(/per-file media limit/);

    const { col: col2 } = await freshCol();
    const res2 = await importApkg(col2, await buildCleanApkg(), { limits: { maxMediaTotalBytes: 4 } });
    expect(res2.media).toBe(1); // the 4-byte png fits; the 3-byte mp3 would push the total over
    expect(res2.skipped.find((s) => s.label === 'sound.mp3')?.reason).toMatch(/total media size/);
  });

  it('skips a zstd media file that expands past the per-file cap', async () => {
    const { col } = await freshCol();
    const te = new TextEncoder();
    const entry = (name: string) => {
      const n = te.encode(name);
      const inner = new Uint8Array([0x0a, n.length, ...n]);
      return new Uint8Array([0x0a, inner.length, ...inner]);
    };
    const cleanFiles = unzipSync(await buildCleanApkg());
    const files: Record<string, Uint8Array> = {
      'collection.anki2': cleanFiles['collection.anki2'],
      media: zstdRaw(entry('big.mp3')),
      '0': zstdRaw(new Uint8Array(200)),
    };
    const res = await importApkg(col, zipSync(files), { limits: { maxMediaFileBytes: 100 } });
    expect(res.media).toBe(0);
    expect(res.skipped.find((s) => s.label === 'big.mp3')?.reason).toMatch(/could not be decompressed/);
  });

  it('classifies media names and MIME types', () => {
    expect(unsafeMediaNameReason('../evil.png')).toMatch(/path separator/);
    expect(unsafeMediaNameReason('/abs.png')).toMatch(/absolute/);
    expect(unsafeMediaNameReason('a\\b.png')).toMatch(/path separator/);
    expect(unsafeMediaNameReason('pic.png')).toBeNull();
    expect(mediaMimeType('pic.png')).toBe('image/png');
    expect(mediaMimeType('song.MP3')).toBe('audio/mpeg');
    expect(mediaMimeType('run.exe')).toBeUndefined();
    expect(mediaMimeType('clip.mp4')).toBeUndefined();
  });
});

describe('import summary reports skipped items', () => {
  it('lists skipped notes, cards, revlog and media with reasons, and still imports the good rows', async () => {
    const { col } = await freshCol();
    const res = await importApkg(col, await buildApkg());
    expect(res).toMatchObject({ format: 'anki2', notesAdded: 2, notesUpdated: 0, cards: 2, revlog: 1, media: 1 });
    expect(res.partial).toBe(true);
    expect(res.skippedTotal).toBeGreaterThanOrEqual(6);
    const kinds = res.skipped.map((s) => s.kind);
    for (const kind of ['note', 'card', 'revlog', 'media'] as const) expect(kinds).toContain(kind);
    expect(res.skipped.find((s) => s.kind === 'note')?.reason).toMatch(/note type/);
    expect(res.skipped.find((s) => s.label === 'card 1800000000002')?.reason).toMatch(/template 5/);
    expect(res.skipped.find((s) => s.label === 'card 1800000000003')?.reason).toMatch(/note was skipped/);
    expect(col.notes.size).toBe(2);
    expect(col.cards.size).toBe(2);
    expect(col.revlog.size).toBe(1);
  });

  it('reports a clean import as not partial', async () => {
    const { col } = await freshCol();
    const res = await importApkg(col, await buildCleanApkg());
    expect(res).toMatchObject({ format: 'anki2', notesAdded: 1, notesUpdated: 0, cards: 1, revlog: 1, media: 2 });
    expect(res.partial).toBe(false);
    expect(res.skippedTotal).toBe(0);
    expect(res.skipped).toEqual([]);
  });

  it('caps the listed entries but keeps the full count', () => {
    const log = new SkipLog(3);
    for (let i = 0; i < 5; i++) log.add('note', `note ${i}`, 'test');
    expect(log.entries.length).toBe(3);
    expect(log.total).toBe(5);
    expect(log.partial).toBe(true);
  });
});

describe('csv import limits', () => {
  it('rejects over-cap text and over-cap row counts', async () => {
    const { col } = await freshCol();
    const opts = { deckId: 1, notetypeId: NT_BASIC, html: false, hasHeader: false, tagsColumn: 0, extraTags: [] };
    expect(() => importCsv(col, 'a\tb\n'.repeat(50), { ...opts, limits: { maxTextFileBytes: 10 } })).toThrow(/import limit/);
    expect(() => importCsv(col, 'a\tb\nc\td\n', { ...opts, limits: { maxCsvRows: 1 } })).toThrow(/2 rows/);
  });

  it('reports rows that produce no cards and still imports the good rows', async () => {
    const { col } = await freshCol();
    const res = importCsv(col, '{{c1::cloze}}\textra\nno cloze here\textra\n', {
      deckId: 1,
      notetypeId: NT_CLOZE_TEXT,
      html: false,
      hasHeader: false,
      tagsColumn: 0,
      extraTags: [],
    });
    expect(res.notesAdded).toBe(1);
    expect(res.partial).toBe(true);
    expect(res.skippedTotal).toBe(1);
    expect(res.skipped[0].kind).toBe('note');
    expect(res.skipped[0].reason).toMatch(/no cards/);
  });
});
