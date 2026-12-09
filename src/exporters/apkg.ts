// .apkg deck export: the writer side of src/importers/apkg.ts.
//
// Format (verified against ankitects/anki @ c0067b0c):
// - a schema-11 SQLite database (`collection.anki2`): tables and indexes
//   exactly as rslib/src/storage/schema11.sql, col row ver=11;
// - a legacy JSON media manifest (`media`): {"0": "pic.png", ...};
// - the media files as numbered zip entries ("0", "1", ...);
// - all three zipped with fflate (rslib/src/import_export/package/
//   colpkg/export.rs write_media_map/write_media_files; the app's own
//   importer reads the same shape in src/importers/apkg.ts
//   parseMediaEntries).
//
// The writer is the mirror image of the importer: every conversion here
// inverts one in importApkg, so export -> import round-trips exactly.
// `buildAnki2` takes plain records so issue #31 (.colpkg, whole
// collection) can reuse it by passing the full collection instead of one
// deck's subtree.

import { zipSync } from 'fflate';
import type { Collection } from '../core/collection';
import { DEFAULT_CONFIG_ID } from '../core/collection';
import { DEFAULT_CONFIG } from '../core/scheduler';
import { dayOf, dayStart } from '../core/time';
import {
  CardState,
  type Card,
  type Deck,
  type DeckConfig,
  type FilteredOrder,
  type Note,
  type Notetype,
  type Revlog,
} from '../core/types';
import { getSql } from '../importers/sqljs';

export interface ApkgMediaFile {
  name: string;
  bytes: Uint8Array;
}

export interface ApkgRecords {
  notes: Note[];
  cards: Card[];
  revlog: Revlog[];
  decks: Deck[];
  configs: DeckConfig[];
  notetypes: Notetype[];
  media: ApkgMediaFile[];
}

export interface BuiltApkg {
  /** The `collection.anki2` bytes. */
  dbBytes: Uint8Array;
  /** Legacy JSON manifest: zip entry number -> filename. */
  mediaManifest: Record<string, string>;
  /** Media files, sorted by name (same order as the manifest). */
  media: ApkgMediaFile[];
  /** Collection creation stamp written to col.crt, in seconds. */
  crt: number;
  /** Day number `crt` falls on, in the export's rollover. */
  crtDay: number;
}

export interface ApkgExportResult {
  bytes: Uint8Array;
  filename: string;
  deckName: string;
  notes: number;
  cards: number;
  revlog: number;
  media: number;
  mediaNames: string[];
}

export interface ColpkgExportResult {
  bytes: Uint8Array;
  filename: string;
  decks: number;
  configs: number;
  notes: number;
  cards: number;
  revlog: number;
  media: number;
  mediaNames: string[];
}

/** Zips a built database in the legacy package shape (#30): `collection.anki2` plus the JSON media manifest and numbered media entries. */
function zipPackage(built: BuiltApkg): Uint8Array {
  const entries: Record<string, Uint8Array> = { 'collection.anki2': built.dbBytes };
  if (built.media.length) {
    entries['media'] = new TextEncoder().encode(JSON.stringify(built.mediaManifest));
    built.media.forEach((m, i) => {
      entries[String(i)] = m.bytes;
    });
  }
  return zipSync(entries);
}

/** Media referenced by `notes`, loaded from the collection (same rule as the deck export). */
async function loadReferencedMedia(col: Collection, notes: Note[]): Promise<ApkgMediaFile[]> {
  const refs = referencedMediaNames(notes);
  const media: ApkgMediaFile[] = [];
  for (const name of [...refs].sort()) {
    if (!col.mediaNames.has(name)) continue;
    const blob = await col.getMedia(name);
    if (!blob) continue;
    media.push({ name, bytes: new Uint8Array(await blob.arrayBuffer()) });
  }
  return media;
}

// Tables and indexes verbatim from rslib/src/storage/schema11.sql
// (the INSERT INTO col default row is omitted; buildAnki2 writes its own).
const SCHEMA_11_SQL = `
CREATE TABLE col (
  id integer PRIMARY KEY,
  crt integer NOT NULL,
  mod integer NOT NULL,
  scm integer NOT NULL,
  ver integer NOT NULL,
  dty integer NOT NULL,
  usn integer NOT NULL,
  ls integer NOT NULL,
  conf text NOT NULL,
  models text NOT NULL,
  decks text NOT NULL,
  dconf text NOT NULL,
  tags text NOT NULL
);
CREATE TABLE notes (
  id integer primary key,
  guid text,
  mid integer,
  mod integer,
  usn integer,
  tags text,
  flds text,
  sfld integer,
  csum integer,
  flags integer,
  data text
);
CREATE TABLE cards (
  id integer primary key,
  nid integer,
  did integer,
  ord integer,
  mod integer,
  usn integer,
  type integer,
  queue integer,
  due integer,
  ivl integer,
  factor integer,
  reps integer,
  lapses integer,
  left integer,
  odue integer,
  odid integer,
  flags integer,
  data text
);
CREATE TABLE revlog (
  id integer primary key,
  cid integer,
  usn integer,
  ease integer,
  ivl integer,
  lastIvl integer,
  factor integer,
  time integer,
  type integer
);
CREATE TABLE graves (
  usn integer,
  oid integer,
  type integer
);
CREATE INDEX ix_notes_usn ON notes (usn);
CREATE INDEX ix_cards_usn ON cards (usn);
CREATE INDEX ix_revlog_usn ON revlog (usn);
CREATE INDEX ix_cards_nid ON cards (nid);
CREATE INDEX ix_cards_sched ON cards (did, queue, due);
CREATE INDEX ix_revlog_cid ON revlog (cid);
CREATE INDEX ix_notes_csum ON notes (csum);
`;

// ---------- SHA-1 (sync, for notes.csum) ----------

/**
 * Minimal synchronous SHA-1 (FIPS 180-1). The app has no SHA-1 helper and
 * crypto.subtle is async; the writer is sync over the database build, so
 * the hash is computed here. `fieldChecksum` is the only caller.
 */
function sha1Bytes(data: Uint8Array): Uint8Array {
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const ml = data.length;
  const bitLen = ml * 8;
  const paddedLen = ((ml + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[ml] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const w = new Uint32Array(80);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 80; i++) {
      const v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = ((v << 1) | (v >>> 31)) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = ((((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0) as number;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const oview = new DataView(out.buffer);
  oview.setUint32(0, h0, false);
  oview.setUint32(4, h1, false);
  oview.setUint32(8, h2, false);
  oview.setUint32(12, h3, false);
  oview.setUint32(16, h4, false);
  return out;
}

/**
 * Anki's note checksum (rslib/src/notes/mod.rs `field_checksum`): the
 * first 4 bytes of the SHA-1 of the stripped first field, big-endian.
 * The checksum is computed from field 0, not from the sort field.
 */
function fieldChecksum(text: string): number {
  const digest = sha1Bytes(new TextEncoder().encode(text));
  return (((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0) as number;
}

// ---------- HTML stripping (notes.sfld) ----------

const MEDIA_TAG_RE =
  /<(?:img|audio|video|object|source)\b[^>]*?\s(?:src|data)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi;
const HTML_TAG_RE =
  /<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style>|<script\b[^>]*>[\s\S]*?<\/script>|<[^>]*>/gi;
const ENTITY_RE = /&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi;

/** Single-pass HTML entity decode (one pass, so `&amp;lt;` stays `&lt;`). */
function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(ENTITY_RE, (_m, name: string) => {
    switch (name.toLowerCase()) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      case 'nbsp':
        return ' ';
      default: {
        if (name.startsWith('#x') || name.startsWith('#X')) return String.fromCodePoint(parseInt(name.slice(2), 16));
        if (name.startsWith('#')) return String.fromCodePoint(Number(name.slice(1)));
        return _m;
      }
    }
  });
}

/**
 * Anki's `strip_html_preserving_media_filenames` (rslib/src/text.rs):
 * media tags are replaced by their filename, then every other tag
 * (comments, style/script blocks included) is removed and entities are
 * decoded. `[sound:...]` tags are left as-is: only `html_to_text_line`
 * rewrites those, and `prepare_for_update` does not call it.
 */
export function stripHtmlPreservingMedia(html: string): string {
  const withNames = html.replace(MEDIA_TAG_RE, (_m, d: string, s: string, u: string) => ` ${d ?? s ?? u ?? ''} `);
  return decodeEntities(withNames.replace(HTML_TAG_RE, ''));
}

function noteSortField(note: Note, nt: Notetype): string {
  const idx = nt.sortField < note.fields.length ? nt.sortField : 0;
  return stripHtmlPreservingMedia(note.fields[idx] ?? '');
}

// ---------- due conversion (the inverse of importApkg) ----------

/**
 * Whether a (re)learning due is a day number rather than a timestamp:
 * Anki stores a day-learning due as the day-start timestamp, and the
 * importer reads it back as a day exactly when it equals that day's
 * start, so the test is the same on both sides.
 */
function isDayBasedDue(dueMs: number, rolloverHour: number): boolean {
  return dueMs === dayStart(dayOf(dueMs, rolloverHour), rolloverHour);
}

/**
 * The `crt` day for a package. The app stores no collection creation
 * time, while Anki stores review due as days since the package's `crt`
 * and copies the source collection's crt on export
 * (rslib/src/import_export/package/apkg/export.rs `set_creation_stamp`).
 * Here the crt day is the earliest due day among the exported review
 * cards and day-learning cards, so every review/day-learning raw due is
 * >= 0 — as in a real Anki collection, where due values are never
 * negative — and export -> import reproduces every due exactly.
 * With no review or day-learning card, the export day is used.
 */
function chooseCrtDay(cards: Card[], rolloverHour: number, today: number): number {
  let min = Infinity;
  for (const c of cards) {
    const eff = c.odue ?? c.due;
    if (c.state === CardState.Review) {
      min = Math.min(min, eff);
    } else if (
      (c.state === CardState.Learning || c.state === CardState.Relearning) &&
      isDayBasedDue(eff, rolloverHour)
    ) {
      min = Math.min(min, dayOf(eff, rolloverHour));
    }
  }
  return Number.isFinite(min) ? min : today;
}

/**
 * Converts one card's due to Anki's storage, inverting importApkg:
 * - New: Anki positions are 0-based (`NewState.position`), the app's
 *   are 1-based, so the raw due is `due - 1`; the importer adds its
 *   `newBase` (1 in a fresh collection), so a fresh-collection
 *   round-trip is exact and relative order is always preserved.
 * - Review: raw due is days since crt (`due - crtDay`).
 * - (Re)learning, day-based: raw due is the day number since crt and
 *   the queue is DayLearn (3); sub-day: raw due is a Unix timestamp in
 *   seconds and the queue is Learn (1). This is the exact inverse of
 *   the import's `queue === 3 || rawDue < 1e9` test.
 * Suspended/buried cards keep their type and take queue -1/-2/-3
 * (rslib/src/card/mod.rs `CardQueue`); the importer reads the state
 * from the type, so the due conversion is the same as for a live card.
 * For a card in a filtered deck the caller passes the original due
 * (`odue ?? due`); both `due` and `odue` are written from it, since
 * the importer reads `odue` whenever `odid` is set.
 */
function convertDue(
  card: Card,
  effDue: number,
  crtDay: number,
  rolloverHour: number,
): { rawDue: number; queue: number } {
  const frozen = card.suspended ? -1 : card.buried === 1 ? -2 : card.buried === 2 ? -3 : 0;
  if (card.state === CardState.New) {
    return { rawDue: Math.max(0, effDue - 1), queue: frozen || 0 };
  }
  if (card.state === CardState.Review) {
    return { rawDue: effDue - crtDay, queue: frozen || 2 };
  }
  if (isDayBasedDue(effDue, rolloverHour)) {
    return { rawDue: dayOf(effDue, rolloverHour) - crtDay, queue: frozen || 3 };
  }
  return { rawDue: Math.floor(effDue / 1000), queue: frozen || 1 };
}

/**
 * `cards.left`: the v3 scheduler writes the remaining step count
 * directly (rslib/src/scheduler/answering/learning.rs
 * `apply_learning_state`: `remaining_steps = next.remaining_steps`;
 * the reader takes `left % 1000`). The app stores the step index, so
 * remaining = total steps - step, clamped to [1, total]. New and
 * review cards carry 0.
 */
function cardLeft(card: Card, steps: number[]): number {
  if (card.state !== CardState.Learning && card.state !== CardState.Relearning) return 0;
  const total = steps.length;
  if (total === 0) return 0;
  return Math.min(total, Math.max(1, total - card.step));
}

function roundTo(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

/**
 * Card `data` JSON (rslib/src/storage/card/data.rs `CardData`): `s`
 * stability rounded to 4 places, `d` difficulty to 3, `lrt` last
 * review time in seconds. The app keeps no per-card desired retention
 * or decay, so those keys are omitted.
 */
function cardData(card: Card): string {
  const obj: Record<string, number> = {};
  if (typeof card.stability === 'number') obj.s = roundTo(card.stability, 4);
  if (typeof card.difficulty === 'number') obj.d = roundTo(card.difficulty, 3);
  if (typeof card.lastReview === 'number') obj.lrt = Math.floor(card.lastReview / 1000);
  return Object.keys(obj).length ? JSON.stringify(obj) : '';
}

// ---------- JSON blobs (models / decks / dconf) ----------

const SPECIAL_TEMPLATE_FIELDS = new Set(['FrontSide', 'Tags', 'Type', 'Deck', 'Subdeck', 'Card']);

/**
 * The `req` table for a note type: one [ord, kind, field ords] entry
 * per template. Anki derives it from the fields the question side
 * references (`update_reqs`); a template that can be generated when
 * any referenced field is non-empty is "any", and one referencing no
 * field is "none". Cloze templates always require the first field.
 * The importer ignores `req`, but Anki uses it when adding notes, so
 * it is written correctly rather than left empty.
 */
function templateReqs(nt: Notetype): [number, string, number[]][] {
  if (nt.kind === 'cloze') return [[0, 'any', [0]]];
  return nt.templates.map((t, ord) => {
    const refs = new Set<number>();
    for (const m of t.qfmt.matchAll(/\{\{([^}]+)\}\}/g)) {
      const inner = m[1].trim().replace(/^[#/^]/, '');
      const parts = inner.split(':');
      const name = parts[parts.length - 1].trim();
      if (SPECIAL_TEMPLATE_FIELDS.has(name)) continue;
      const idx = nt.fields.findIndex((f) => f.toLowerCase() === name.toLowerCase());
      if (idx >= 0) refs.add(idx);
    }
    const ords = [...refs].sort((a, b) => a - b);
    return [ord, ords.length ? 'any' : 'none', ords] as [number, string, number[]];
  });
}

/** One models entry (rslib/src/notetype/schema11.rs `NotetypeSchema11`). */
function modelJson(nt: Notetype): Record<string, unknown> {
  return {
    id: nt.id,
    name: nt.name,
    type: nt.kind === 'cloze' ? 1 : 0,
    mod: Math.floor(nt.mod / 1000),
    usn: 0,
    sortf: nt.sortField,
    did: null,
    tmpls: nt.templates.map((t, i) => ({
      name: t.name,
      ord: i,
      qfmt: t.qfmt,
      afmt: t.afmt,
      bqfmt: '',
      bafmt: '',
      did: null,
      bfont: '',
      bsize: 0,
    })),
    flds: nt.fields.map((name, i) => ({
      name,
      ord: i,
      sticky: false,
      rtl: false,
      font: 'Arial',
      size: 20,
      description: '',
      plainText: false,
      collapsed: false,
      excludeFromSearch: false,
    })),
    css: nt.css,
    latexPre: '',
    latexPost: '',
    latexsvg: false,
    req: templateReqs(nt),
  };
}

const FILTERED_ORDER_TO_ANKI: Record<FilteredOrder, number> = {
  random: 1,
  ivlAsc: 2,
  ivlDesc: 3,
  lapses: 4,
  added: 5,
  due: 6,
  retrievability: 8,
};

/** One decks entry (rslib/src/decks/schema11.rs). */
function deckJson(d: Deck): Record<string, unknown> {
  const common: Record<string, unknown> = {
    id: d.id,
    mod: Math.floor(d.mod / 1000),
    // Anki separates hierarchy levels with 0x1f; the app uses `::`.
    name: d.name.split('::').join('\x1f'),
    usn: 0,
    // Today's study counts are transient; a fresh [day, amount] of zero
    // reads as "nothing studied today", which is the safe value here.
    lrnToday: [0, 0],
    revToday: [0, 0],
    newToday: [0, 0],
    timeToday: [0, 0],
    collapsed: !!d.collapsed,
    browserCollapsed: false,
    desc: d.description ?? '',
    dyn: d.dyn ? 1 : 0,
  };
  if (d.dyn) {
    return {
      ...common,
      resched: d.dyn.reschedule,
      terms: [[d.dyn.search, d.dyn.limit, FILTERED_ORDER_TO_ANKI[d.dyn.order]]],
      separate: false,
      delays: null,
      previewDelay: 0,
      previewAgainSecs: 0,
      previewHardSecs: 0,
      previewGoodSecs: 0,
    };
  }
  return { ...common, conf: d.configId, extendNew: 0, extendRev: 0 };
}

/**
 * Which legacy dconf key carries the FSRS weights depends on the vector
 * length (rslib/src/deckconfig/schema11.rs: `fsrsWeights` is the FSRS-4.5
 * vector, `fsrsParams5` the FSRS-5 vector, `fsrsParams6` the FSRS-6
 * vector; Anki keeps one vector per slot). The importer's `mapConfig`
 * reads the same three slots in the same order, so a vector of any
 * length round-trips through the slot it was written to.
 */
function fsrsSlot(params: number[]): { key: string; values: number[] } | null {
  if (!params.length) return null;
  if (params.length === 17) return { key: 'fsrsWeights', values: params };
  if (params.length === 19) return { key: 'fsrsParams5', values: params };
  return { key: 'fsrsParams6', values: params };
}

/** One dconf entry (rslib/src/deckconfig/schema11.rs `DeckConfSchema11`). */
function dconfJson(c: DeckConfig): Record<string, unknown> {
  const slot = fsrsSlot(c.fsrsParams);
  const j: Record<string, unknown> = {
    id: c.id,
    mod: Math.floor(c.mod / 1000),
    name: c.name,
    usn: 0,
    maxTaken: 60,
    autoplay: true,
    timer: 0,
    replayq: true,
    new: {
      bury: c.buryNew,
      delays: c.learnSteps,
      initialFactor: Math.round(c.startingEase * 1000),
      ints: [c.graduatingIvl, c.easyIvl, 0],
      order: c.newOrder === 'random' ? 0 : 1,
      perDay: c.newPerDay,
    },
    rev: {
      bury: c.buryReview,
      ease4: c.easyBonus,
      ivlFct: c.ivlModifier,
      maxIvl: c.maxIvl,
      perDay: c.revPerDay,
      hardFactor: c.hardFactor,
    },
    lapse: {
      delays: c.relearnSteps,
      leechAction: c.leechAction === 'suspend' ? 0 : 1,
      leechFails: c.leechThreshold,
      minInt: c.minIvl,
      mult: c.lapseMult,
    },
    dyn: false,
    newMix: c.newMix === 'after' ? 1 : c.newMix === 'before' ? 2 : 0,
    newPerDayMinimum: 0,
    interdayLearningMix: 0,
    reviewOrder: c.reviewSort === 'random' ? 8 : 0,
    newSortOrder: 0,
    newGatherPriority: c.newGather === 'random' ? 4 : 0,
    buryInterdayLearning: !!c.buryInterday,
    desiredRetention: c.desiredRetention,
    // Anki writes the historical retention as `sm2Retention`; the app's
    // importer reads `historicalRetention`. Both keys carry the same
    // value so the setting survives both readers (Anki keeps unknown
    // keys in the config's `other` map).
    sm2Retention: c.historicalRetention,
    historicalRetention: c.historicalRetention,
    ignoreRevlogsBeforeDate: '',
    easyDaysPercentages: [1, 1, 1, 1, 1, 1, 1],
    stopTimerOnAnswer: false,
    secondsToShowQuestion: 0,
    secondsToShowAnswer: 0,
    questionAction: 0,
    answerAction: 0,
    waitForAudio: true,
    weightSearch: '',
  };
  if (slot) j[slot.key] = slot.values;
  return j;
}

// ---------- media ----------

/**
 * Media filenames referenced by note fields: `<img|audio|source|video
 * src=...>` and `[sound:...]`, the same scan the importer uses to warn
 * about broken references (`checkBrokenMediaRefs`). Remote URLs and
 * data/blob URLs are not local media.
 */
export function referencedMediaNames(notes: Note[]): Set<string> {
  const names = new Set<string>();
  const add = (ref: string | undefined): void => {
    if (!ref) return;
    const name = ref.trim();
    if (!name || /^(?:https?:|data:|blob:)/i.test(name)) return;
    names.add(name);
  };
  for (const n of notes) {
    for (const value of n.fields) {
      for (const m of value.matchAll(
        /<(?:img|audio|source|video)\b[^>]*?\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi,
      )) {
        add(m[1] ?? m[2] ?? m[3]);
      }
      for (const m of value.matchAll(/\[sound:([^\]]+)\]/g)) add(m[1]);
    }
  }
  return names;
}

// ---------- writer ----------

/**
 * Builds a schema-11 `collection.anki2` from plain records. Shared by
 * the deck export (`exportApkg`) and, later, the whole-collection
 * export (#31), which passes the full collection's records instead of
 * one deck's subtree.
 */
export async function buildAnki2(
  records: ApkgRecords,
  opts: { rolloverHour: number; now?: number },
): Promise<BuiltApkg> {
  const nowMs = opts.now ?? Date.now();
  const today = dayOf(nowMs, opts.rolloverHour);
  const crtDay = chooseCrtDay(records.cards, opts.rolloverHour, today);
  const crt = Math.floor(dayStart(crtDay, opts.rolloverHour) / 1000);

  const ntById = new Map(records.notetypes.map((n) => [n.id, n]));
  const deckById = new Map(records.decks.map((d) => [d.id, d]));
  const cfgById = new Map(records.configs.map((c) => [c.id, c]));

  const models: Record<string, unknown> = {};
  for (const nt of records.notetypes) models[String(nt.id)] = modelJson(nt);
  const decks: Record<string, unknown> = {};
  for (const d of records.decks) decks[String(d.id)] = deckJson(d);
  const dconf: Record<string, unknown> = {};
  for (const c of records.configs) dconf[String(c.id)] = dconfJson(c);

  const SQL = await getSql();
  const db = new SQL.Database();
  try {
    db.run(SCHEMA_11_SQL);
    db.run('INSERT INTO col VALUES (1, ?, ?, ?, 11, 0, 0, 0, ?, ?, ?, ?, ?)', [
      crt,
      nowMs,
      nowMs,
      '{}',
      JSON.stringify(models),
      JSON.stringify(decks),
      JSON.stringify(dconf),
      '{}',
    ]);

    for (const n of [...records.notes].sort((a, b) => a.id - b.id)) {
      const nt = ntById.get(n.notetypeId);
      const sfld = nt ? noteSortField(n, nt) : stripHtmlPreservingMedia(n.fields[0] ?? '');
      db.run('INSERT INTO notes VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 0, "")', [
        n.id,
        n.guid,
        n.notetypeId,
        Math.floor(n.mod / 1000),
        n.tags.length ? ` ${n.tags.join(' ')} ` : '',
        n.fields.join('\x1f'),
        sfld,
        fieldChecksum(stripHtmlPreservingMedia(n.fields[0] ?? '')),
      ]);
    }

    for (const card of [...records.cards].sort((a, b) => a.id - b.id)) {
      const homeDeck = deckById.get(card.odid ?? card.deckId);
      const cfg =
        (homeDeck ? cfgById.get(homeDeck.configId) : undefined) ?? cfgById.get(DEFAULT_CONFIG_ID);
      const steps =
        card.state === CardState.Learning
          ? (cfg?.learnSteps ?? DEFAULT_CONFIG.learnSteps)
          : card.state === CardState.Relearning
            ? (cfg?.relearnSteps ?? DEFAULT_CONFIG.relearnSteps)
            : [];
      const effDue = card.odue ?? card.due;
      const { rawDue, queue } = convertDue(card, effDue, crtDay, opts.rolloverHour);
      const inFiltered = card.odid !== undefined;
      db.run('INSERT INTO cards VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        card.id,
        card.noteId,
        card.deckId,
        card.ord,
        Math.floor(card.mod / 1000),
        card.state,
        queue,
        rawDue,
        card.state === CardState.New ? 0 : Math.max(0, card.ivl),
        Math.round(card.ease * 1000),
        card.reps,
        card.lapses,
        cardLeft(card, steps),
        inFiltered ? rawDue : 0,
        inFiltered ? card.odid! : 0,
        card.flag & 7,
        cardData(card),
      ]);
    }

    for (const r of [...records.revlog].sort((a, b) => a.id - b.id)) {
      // The stored factor is already the shifted normalized difficulty
      // x1000 (Phase 1); it is written as-is, never recomputed.
      db.run('INSERT INTO revlog VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)', [
        r.id,
        r.cardId,
        r.ease,
        r.ivl,
        r.lastIvl,
        r.factor,
        r.time,
        r.type,
      ]);
    }

    const media = [...records.media].sort((a, b) => a.name.localeCompare(b.name));
    const mediaManifest: Record<string, string> = {};
    media.forEach((m, i) => {
      mediaManifest[String(i)] = m.name;
    });
    return { dbBytes: db.export(), mediaManifest, media, crt, crtDay };
  } finally {
    db.close();
  }
}

// ---------- deck export ----------

function apkgFilename(deckName: string): string {
  const safe = deckName
    .split('::')
    .join('-')
    .replace(/[\\/:*?"<>|]/g, '')
    .trim();
  return `${safe || 'deck'}.apkg`;
}

/**
 * Exports one deck (plus its subdecks, the same subtree rule as
 * `deckAndChildren`) as a legacy .apkg: notes, cards, scheduling state,
 * FSRS stability/difficulty, revlog, templates/CSS, tags, deck options,
 * and the media the exported notes reference. A filtered deck that
 * holds exported cards is included too, so those cards keep their
 * filtered-deck placement and home deck on import; cards whose home
 * deck is in the subtree but which sit in a filtered deck outside it
 * are returned to their home deck on import instead.
 */
export async function exportApkg(col: Collection, deckId: number): Promise<ApkgExportResult> {
  const deck = col.decks.get(deckId);
  if (!deck) throw new Error('Deck not found');
  const subtree = col.deckAndChildren(deckId);
  const deckIds = new Set(subtree.map((d) => d.id));
  // Same record selection as the JSON backup: cards of the subtree,
  // counting a filtered deck's cards by their home deck.
  const cards = [...col.cards.values()]
    .filter((c) => deckIds.has(c.odid ?? c.deckId) || deckIds.has(c.deckId))
    .filter((c) => col.notes.has(c.noteId));
  const noteIds = new Set(cards.map((c) => c.noteId));
  const notes = [...col.notes.values()].filter((n) => noteIds.has(n.id));
  const ntIds = new Set(notes.map((n) => n.notetypeId));
  const notetypes = [...col.notetypes.values()].filter((n) => ntIds.has(n.id));
  const cardIds = new Set(cards.map((c) => c.id));
  const revlog = [...col.revlog.values()].filter((r) => cardIds.has(r.cardId));
  // Decks: the subtree, plus any filtered deck holding exported cards.
  const extraDeckIds = new Set(cards.map((c) => c.deckId).filter((id) => !deckIds.has(id)));
  const decks = [
    ...subtree,
    ...[...col.decks.values()].filter((d) => extraDeckIds.has(d.id)),
  ];
  const confIds = new Set(decks.map((d) => d.configId));
  if (col.configs.has(DEFAULT_CONFIG_ID)) confIds.add(DEFAULT_CONFIG_ID);
  const configs = [...col.configs.values()].filter((c) => confIds.has(c.id));

  // Only media the exported notes actually reference — not the backup's
  // substring heuristic, and not files that are stored but unreferenced.
  const media = await loadReferencedMedia(col, notes);

  const built = await buildAnki2(
    { notes, cards, revlog, decks, configs, notetypes, media },
    { rolloverHour: col.settings.rolloverHour, now: col.clock() },
  );
  return {
    bytes: zipPackage(built),
    filename: apkgFilename(deck.name),
    deckName: deck.name,
    notes: notes.length,
    cards: cards.length,
    revlog: revlog.length,
    media: media.length,
    mediaNames: media.map((m) => m.name),
  };
}

// ---------- full-collection export (#31) ----------

function colpkgFilename(nowMs: number): string {
  return `collection-${new Date(nowMs).toISOString().slice(0, 10)}.colpkg`;
}

/**
 * Exports the whole collection as a legacy .colpkg: every deck (including
 * subdecks, filtered decks, and empty decks), every deck config, every
 * note type, every note, every card, all revlog for those cards, and the
 * media the notes reference. Same zip shape as the deck export
 * (`collection.anki2` + legacy JSON media manifest + numbered media
 * entries), which Anki Desktop's colpkg import accepts as a Legacy1
 * package (rslib/src/import_export/package/meta.rs `Meta::from_archive`:
 * no `meta` file and no `collection.anki21` means Legacy1, whose
 * collection file is `collection.anki2` and whose schema is V11; the
 * database is then opened and upgraded by `CollectionBuilder` in
 * colpkg/import.rs `check_collection_and_mod_schema`). The restore path
 * is the existing `importApkg`, the same reader as for .apkg files.
 */
export async function exportColpkg(col: Collection): Promise<ColpkgExportResult> {
  const decks = [...col.decks.values()];
  const configs = [...col.configs.values()];
  const notetypes = [...col.notetypes.values()];
  const notes = [...col.notes.values()];
  const cards = [...col.cards.values()].filter((c) => col.notes.has(c.noteId));
  const cardIds = new Set(cards.map((c) => c.id));
  const revlog = [...col.revlog.values()].filter((r) => cardIds.has(r.cardId));
  // Only media the notes actually reference — not files that are stored
  // but unreferenced (same rule as the deck export).
  const media = await loadReferencedMedia(col, notes);

  const built = await buildAnki2(
    { notes, cards, revlog, decks, configs, notetypes, media },
    { rolloverHour: col.settings.rolloverHour, now: col.clock() },
  );
  return {
    bytes: zipPackage(built),
    filename: colpkgFilename(col.clock()),
    decks: decks.length,
    configs: configs.length,
    notes: notes.length,
    cards: cards.length,
    revlog: revlog.length,
    media: media.length,
    mediaNames: media.map((m) => m.name),
  };
}
