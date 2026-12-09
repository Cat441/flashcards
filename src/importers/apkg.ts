import { unzipSync } from 'fflate';
import { Decompress, decompress } from 'fzstd';
import type { Database } from 'sql.js';
import type { Collection } from '../core/collection';
import { DEFAULT_CONFIG_ID, DEFAULT_DECK_ID } from '../core/collection';
import { DEFAULT_CONFIG } from '../core/scheduler';
import { formatBytes } from '../core/storage';
import { dayOf, dayStart } from '../core/time';
import {
  type Card,
  type CardTemplate,
  CardState,
  type Deck,
  type DeckConfig,
  type FilteredOrder,
  type FilteredSpec,
  type Note,
  type Notetype,
  type Revlog,
  type RevlogType,
  SCHEMA_VERSION,
  newUuid,
} from '../core/types';
import {
  IMPORT_LIMITS,
  ImportLimitError,
  SkipLog,
  checkFileSize,
  inspectZip,
  mediaMimeType,
  unsafeMediaNameReason,
  type ImportLimits,
} from './limits';
import { countRows, openDatabase, rows, type ImportNotice, type ImportResult, tableNames } from './sqljs';

export type { ImportResult } from './sqljs';

// ---------- protobuf (just enough for Anki's notetype/template/deck/media blobs) ----------

export interface ProtoField {
  field: number;
  /** 0 varint, 1 fixed64, 2 length-delimited, 5 fixed32 */
  wire: number;
  /** Varints as numbers (exact up to 2^53); length-delimited as bytes; fixed as raw bytes. */
  value: number | Uint8Array;
}

function readProtoImpl(buf: Uint8Array, strict: boolean, label: string): ProtoField[] {
  const fail = (why: string): never => {
    throw new Error(`${label}: truncated or malformed protobuf data (${why})`);
  };
  const out: ProtoField[] = [];
  let pos = 0;
  const varint = (): number | null => {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      if (pos >= buf.length) return null;
      const b = buf[pos++];
      result += (b & 0x7f) * mul;
      if (!(b & 0x80)) return result;
      mul *= 128;
    }
    return null;
  };
  while (pos < buf.length) {
    const tag = varint();
    if (tag === null) {
      if (strict) fail('truncated tag or varint');
      break;
    }
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (strict && field === 0) fail('field number 0 is invalid');
    if (wire === 0) {
      const v = varint();
      if (v === null) {
        if (strict) fail('truncated varint');
        break;
      }
      out.push({ field, wire, value: v });
    } else if (wire === 2) {
      const len = varint();
      if (len === null || pos + len > buf.length) {
        if (strict) fail('truncated length-delimited field');
        break;
      }
      out.push({ field, wire, value: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      if (pos + n > buf.length) {
        if (strict) fail('truncated fixed field');
        break;
      }
      out.push({ field, wire, value: buf.subarray(pos, pos + n) });
      pos += n;
    } else {
      if (strict) fail(`unsupported wire type ${wire}`);
      break; // groups / unknown wire types: give up
    }
  }
  return out;
}

/** Reads all top-level fields of a protobuf message. Stops quietly on truncated input. */
export function readProto(buf: Uint8Array): ProtoField[] {
  return readProtoImpl(buf, false, '');
}

/**
 * Strict protobuf reader: throws on truncated or malformed input instead of
 * stopping quietly. Used for data that decides what gets imported, so a
 * corrupt package fails with a clear error rather than importing a wrong
 * collection.
 */
export function readProtoStrict(buf: Uint8Array, label: string): ProtoField[] {
  return readProtoImpl(buf, true, label);
}

const utf8 = new TextDecoder();

export function protoString(fields: ProtoField[], field: number): string {
  const f = fields.find((x) => x.field === field && x.wire === 2);
  return f ? utf8.decode(f.value as Uint8Array) : '';
}

export function protoVarint(fields: ProtoField[], field: number): number {
  const f = fields.find((x) => x.field === field && x.wire === 0);
  return f ? (f.value as number) : 0;
}

function float32At(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getFloat32(0, true);
}

/** Reads a fixed32 (wire 5) float field, or undefined when the field is absent. */
export function protoFloat(fields: ProtoField[], field: number): number | undefined {
  const f = fields.find((x) => x.field === field && x.wire === 5);
  return f ? float32At(f.value as Uint8Array, 0) : undefined;
}

/**
 * Reads a repeated float field, accepting both the packed (wire 2) form
 * Anki writes and the unpacked (wire 5) form.
 */
export function protoFloatList(fields: ProtoField[], field: number): number[] {
  const out: number[] = [];
  for (const f of fields) {
    if (f.field !== field) continue;
    if (f.wire === 5) {
      out.push(float32At(f.value as Uint8Array, 0));
    } else if (f.wire === 2) {
      const b = f.value as Uint8Array;
      if (b.length % 4 !== 0) {
        // A packed float field holds whole 4-byte values; a trailing
        // partial value means the data was cut off, so fail with a clear
        // error instead of silently dropping it (and the steps or
        // weights after it).
        throw new Error('Truncated protobuf data: a packed float field has a partial trailing value');
      }
      for (let i = 0; i + 4 <= b.length; i += 4) out.push(float32At(b, i));
    }
  }
  return out;
}

/** Anki's new deck table separates hierarchy levels with 0x1f; ours uses `::`. */
export function deckNameFromAnki(name: string): string {
  return name
    .split(/\x1f|::/)
    .map((p) => p.trim())
    .filter(Boolean)
    .join('::');
}

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

export function isZstd(b: Uint8Array): boolean {
  return b.length >= 4 && ZSTD_MAGIC.every((m, i) => b[i] === m);
}

/** Parses the new-format `media` manifest: MediaEntries { repeated MediaEntry entries = 1 { string name = 1 } }. */
export function parseMediaManifest(raw: Uint8Array): string[] {
  const names: string[] = [];
  for (const e of readProtoStrict(raw, 'The media list in this package')) {
    if (e.field === 1 && e.wire === 2) names.push(protoString(readProtoStrict(e.value as Uint8Array, 'The media list in this package'), 1));
  }
  return names;
}

// ---------- parsed Anki collection ----------

interface AnkiNotetype {
  id: number;
  name: string;
  cloze: boolean;
  fields: string[];
  templates: { name: string; qfmt: string; afmt: string }[];
  css: string;
  sortField: number;
}

interface AnkiDeck {
  id: number;
  name: string;
  filtered: boolean;
  /** Deck-config id, if known (legacy `dconf` id or modern `Normal.config_id`). */
  conf?: number;
  /**
   * The filtered-deck spec, when one could be read (modern `Filtered`
   * message or legacy schema-11 `terms`). Absent for filtered decks whose
   * spec could not be read; those decks are left out and reported.
   */
  filteredSpec?: FilteredSpec;
  /** Approximations made mapping Anki's spec to FilteredSpec, for the import log. */
  specNotes?: string[];
}

/**
 * A modern deck config: the `deck_config` row id/name plus the decoded
 * `DeckConfig.config` fields (proto/anki/deck_config.proto in ankitects/anki).
 */
interface ModernDeckConfig {
  id: number;
  name: string;
  cfg: ProtoField[];
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function parseJson(s: unknown): Json {
  if (typeof s !== 'string' || !s.trim()) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * Strict JSON reader for blobs that decide what gets imported (the col
 * models/decks/config, the legacy media manifest). Malformed JSON fails the
 * import with a clear error instead of degrading to `{}` and importing a
 * wrong collection. Per-card `data` blobs keep the lenient parseJson: they
 * only carry optional scheduling extras.
 */
function parseJsonStrict(s: unknown, label: string): Json {
  if (typeof s !== 'string' || !s.trim()) return {};
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    throw new Error(`${label} is malformed JSON and could not be read; the import was stopped`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error(`${label} is not the JSON object this package should contain; the import was stopped`);
  }
  return v as Json;
}

function readLegacy(db: Database): { notetypes: AnkiNotetype[]; decks: AnkiDeck[]; dconf: Json; crt: number } {
  const col = rows<{ crt: number; models: string; decks: string; dconf: string }>(
    db,
    'SELECT crt, models, decks, dconf FROM col LIMIT 1',
  )[0];
  if (!col) throw new Error('Not an Anki collection: col table is empty');
  const models = parseJsonStrict(col.models, 'The note types in this collection');
  const notetypes: AnkiNotetype[] = Object.values<Json>(models).map((m) => ({
    id: Number(m.id),
    name: String(m.name ?? 'Imported'),
    cloze: m.type === 1,
    fields: [...(m.flds ?? [])].sort((a: Json, b: Json) => a.ord - b.ord).map((f: Json) => String(f.name)),
    templates: [...(m.tmpls ?? [])]
      .sort((a: Json, b: Json) => a.ord - b.ord)
      .map((t: Json) => ({ name: String(t.name), qfmt: String(t.qfmt ?? ''), afmt: String(t.afmt ?? '') })),
    css: String(m.css ?? ''),
    sortField: Number(m.sortf ?? 0) || 0,
  }));
  const decks: AnkiDeck[] = Object.values<Json>(parseJsonStrict(col.decks, 'The decks in this collection')).map((d) => {
    const filtered = !!d.dyn;
    let filteredSpec: FilteredSpec | undefined;
    let specNotes: string[] | undefined;
    if (filtered) {
      // Legacy schema-11 filtered decks (rslib/src/decks/schema11.rs):
      // `resched` and `terms: [[search, limit, order], ...]`.
      // `FilteredSearchTermSchema11` derives `Serialize_tuple`, so each
      // term is a positional array, not an object.
      const terms = Array.isArray(d.terms) ? d.terms.map(parseLegacySearchTerm) : [];
      const built = filteredSpecFromTerms(terms, !!d.resched);
      filteredSpec = built.spec;
      if (built.notes.length) specNotes = built.notes;
    }
    return {
      id: Number(d.id),
      name: deckNameFromAnki(String(d.name ?? '')),
      filtered,
      conf: d.conf !== undefined ? Number(d.conf) : undefined,
      filteredSpec,
      specNotes,
    };
  });
  return { notetypes, decks, dconf: parseJsonStrict(col.dconf, 'The deck options in this collection'), crt: Number(col.crt) };
}

function readModern(
  db: Database,
  hasDeckConfig: boolean,
): { notetypes: AnkiNotetype[]; decks: AnkiDeck[]; configs: ModernDeckConfig[]; crt: number } {
  const col = rows<{ crt: number }>(db, 'SELECT crt FROM col LIMIT 1')[0];
  if (!col) throw new Error('Not an Anki collection: col table is empty');
  const fieldRows = rows<{ ntid: number; ord: number; name: string }>(db, 'SELECT ntid, ord, name FROM fields ORDER BY ntid, ord');
  const tmplRows = rows<{ ntid: number; ord: number; name: string; config: Uint8Array }>(
    db,
    'SELECT ntid, ord, name, config FROM templates ORDER BY ntid, ord',
  );
  const notetypes: AnkiNotetype[] = rows<{ id: number; name: string; config: Uint8Array }>(
    db,
    'SELECT id, name, config FROM notetypes',
  ).map((n) => {
    const cfg = readProtoStrict(n.config ?? new Uint8Array(), `The config of note type "${n.name}"`);
    return {
      id: Number(n.id),
      name: n.name,
      cloze: protoVarint(cfg, 1) === 1,
      fields: fieldRows.filter((f) => f.ntid === n.id).map((f) => f.name),
      templates: tmplRows
        .filter((t) => t.ntid === n.id)
        .map((t) => {
          const tc = readProtoStrict(t.config ?? new Uint8Array(), `A template config of note type "${n.name}"`);
          return { name: t.name, qfmt: protoString(tc, 1), afmt: protoString(tc, 2) };
        }),
      css: protoString(cfg, 3),
      sortField: protoVarint(cfg, 2),
    };
  });
  const decks: AnkiDeck[] = rows<{ id: number; name: string; kind: Uint8Array | null }>(
    db,
    'SELECT id, name, kind FROM decks',
  ).map((d) => {
    // DeckKind oneof: normal = 1, filtered = 2. A normal deck carries its
    // deck-config id in Normal.config_id (field 1 of the nested message).
    // A filtered deck carries its spec in Filtered (field 2):
    // reschedule = 1, search_terms = 2 (SearchTerm: search = 1,
    // limit = 2, order = 3); see proto/anki/decks.proto.
    const kind = d.kind ? readProtoStrict(d.kind, `The kind of deck "${d.name}"`) : [];
    const normal = kind.find((f) => f.field === 1 && f.wire === 2);
    const conf = normal
      ? protoVarint(readProtoStrict(normal.value as Uint8Array, `The kind of deck "${d.name}"`), 1)
      : undefined;
    const filteredMsg = kind.find((f) => f.field === 2 && f.wire === 2);
    let filteredSpec: FilteredSpec | undefined;
    let specNotes: string[] | undefined;
    if (filteredMsg) {
      const ff = readProtoStrict(filteredMsg.value as Uint8Array, `The kind of deck "${d.name}"`);
      const terms = ff
        .filter((x) => x.field === 2 && x.wire === 2)
        .map((t) => {
          const tf = readProtoStrict(t.value as Uint8Array, `The kind of deck "${d.name}"`);
          return { search: protoString(tf, 1), limit: protoVarint(tf, 2), order: protoVarint(tf, 3) };
        });
      const built = filteredSpecFromTerms(terms, protoVarint(ff, 1) !== 0);
      filteredSpec = built.spec;
      if (built.notes.length) specNotes = built.notes;
    }
    return {
      id: Number(d.id),
      name: deckNameFromAnki(d.name),
      filtered: !!filteredMsg,
      conf,
      filteredSpec,
      specNotes,
    };
  });
  // Deck configs live in the `deck_config` table (schema 14+, so in both
  // .anki21 and .anki21b); each row's `config` blob is a DeckConfig message
  // whose field 5 holds the Config message (proto/anki/deck_config.proto).
  const configs: ModernDeckConfig[] = hasDeckConfig
    ? rows<{ id: number; name: string; config: Uint8Array }>(db, 'SELECT id, name, config FROM deck_config').map((r) => {
        const outer = readProtoStrict(r.config ?? new Uint8Array(), `The deck options "${r.name}"`);
        const inner = outer.find((f) => f.field === 5 && f.wire === 2);
        return {
          id: Number(r.id),
          name: r.name,
          cfg: inner ? readProtoStrict(inner.value as Uint8Array, `The deck options "${r.name}"`) : [],
        };
      })
    : [];
  return { notetypes, decks, configs, crt: Number(col.crt) };
}

/**
 * Maps an Anki filtered-deck SearchTerm order (proto/anki/decks.proto,
 * `Filtered.SearchTerm.Order`, same enum in legacy schema-11 `terms`) to
 * our FilteredOrder. Orders with no exact home fall back to the closest
 * one and are reported in `notes`, so the import summary says what was
 * approximated instead of silently changing the deck's gathering order.
 */
export function mapFilteredOrder(order: number, notes: string[]): FilteredOrder {
  switch (order) {
    case 1:
      return 'random';
    case 2:
      return 'ivlAsc';
    case 3:
      return 'ivlDesc';
    case 4:
      return 'lapses';
    case 5:
      return 'added';
    case 6:
      return 'due';
    case 8:
      return 'retrievability';
    case 0:
      notes.push('order "Oldest reviewed first" is not supported; using "due" instead');
      return 'due';
    case 7:
      notes.push('order "Reverse added" is not supported; using "added" instead');
      return 'added';
    case 9:
      notes.push('order "Retrievability descending" is not supported; using "retrievability" (ascending) instead');
      return 'retrievability';
    case 10:
      notes.push('order "Relative overdueness" is not supported; using "due" instead');
      return 'due';
    default:
      notes.push(`order ${order} is not a known Anki filtered-deck order; using "due" instead`);
      return 'due';
  }
}

/**
 * Coerces a JSON number or numeric string to a finite number, falling back
 * otherwise. Schema-11 accepts `limit` as a numeric string
 * (`deserialize_number_from_string` in rslib/src/decks/schema11.rs), so a
 * strict number check would drop a real value; `order` is coerced the
 * same way for symmetry.
 */
function numCoerce(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

/**
 * Parses one legacy schema-11 search term. Real packages store terms
 * positionally — `[search, limit, order]` — because
 * `FilteredSearchTermSchema11` derives `Serialize_tuple`
 * (rslib/src/decks/schema11.rs); `pylib/anki/decks.py` `new_deck_legacy`
 * indexes them the same way (`deck["terms"][0][0]`, `[0][2]`). The
 * object form `{search, limit, order}` is tolerated as well, for
 * hand-built packages. Missing fields fall back to an empty search, a
 * 0 limit (gathers nothing), and order 6 (`due`).
 */
export function parseLegacySearchTerm(t: unknown): { search: string; limit: number; order: number } {
  if (Array.isArray(t)) {
    return { search: String(t[0] ?? ''), limit: numCoerce(t[1], 0), order: numCoerce(t[2], 6) };
  }
  const o = (t && typeof t === 'object' ? t : {}) as Json;
  return { search: String(o.search ?? ''), limit: numCoerce(o.limit, 0), order: numCoerce(o.order, 6) };
}

/**
 * Builds our FilteredSpec from Anki's search terms. FilteredSpec holds a
 * single search, so only the first term is carried over; extra terms are
 * reported, not dropped silently. A deck with no terms gathers nothing
 * (limit 0), matching Anki, where a term-less filtered deck is empty.
 *
 * Fields with no home in FilteredSpec are not carried over: `delays`
 * (v1 scheduler only), `preview_delay`, and the `preview_*_secs` hold
 * times (this app's preview decks hold an Again answer for a fixed 60s).
 */
export function filteredSpecFromTerms(
  terms: { search: string; limit: number; order: number }[],
  reschedule: boolean,
): { spec: FilteredSpec; notes: string[] } {
  const notes: string[] = [];
  if (!terms.length) return { spec: { search: '', limit: 0, order: 'due', reschedule }, notes };
  const [first, ...rest] = terms;
  if (rest.length) notes.push(`${rest.length} more search term${rest.length === 1 ? '' : 's'} not carried over`);
  return {
    spec: {
      search: first.search,
      limit: Math.max(0, Math.floor(first.limit)),
      order: mapFilteredOrder(first.order, notes),
      reschedule,
    },
    notes,
  };
}

// ---------- config mapping (legacy JSON) ----------

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function numList(v: unknown, fallback: number[]): number[] {
  return Array.isArray(v) && v.length && v.every((x) => typeof x === 'number') ? (v as number[]) : fallback;
}

function mapConfig(c: Json, id: number, now: number): DeckConfig {
  const D = DEFAULT_CONFIG;
  // FSRS weights: prefer the FSRS-6 vector, then FSRS-5, then FSRS-4.5 —
  // the same slots the exporter writes, so a 19-weight vector survives
  // re-import instead of being silently dropped (#31).
  const fsrsSlot = [c.fsrsParams6, c.fsrsParams5, c.fsrsWeights].find(
    (v) => Array.isArray(v) && v.length,
  );
  const params: unknown = fsrsSlot;
  const gather = num(c.newGatherPriority, 0);
  const mix = num(c.newMix, 0);
  return {
    ...structuredClone(D),
    id,
    uid: newUuid(),
    rev: 1,
    v: SCHEMA_VERSION,
    name: String(c.name ?? 'Imported'),
    newPerDay: num(c.new?.perDay, D.newPerDay),
    revPerDay: num(c.rev?.perDay, D.revPerDay),
    learnSteps: numList(c.new?.delays, D.learnSteps),
    relearnSteps: Array.isArray(c.lapse?.delays) ? numList(c.lapse.delays, []) : D.relearnSteps,
    graduatingIvl: num(c.new?.ints?.[0], D.graduatingIvl),
    easyIvl: num(c.new?.ints?.[1], D.easyIvl),
    startingEase: c.new?.initialFactor ? num(c.new.initialFactor, 2500) / 1000 : D.startingEase,
    easyBonus: num(c.rev?.ease4, D.easyBonus),
    hardFactor: num(c.rev?.hardFactor, D.hardFactor),
    ivlModifier: num(c.rev?.ivlFct, D.ivlModifier),
    maxIvl: num(c.rev?.maxIvl, D.maxIvl),
    lapseMult: num(c.lapse?.mult, D.lapseMult),
    minIvl: num(c.lapse?.minInt, D.minIvl),
    leechThreshold: num(c.lapse?.leechFails, D.leechThreshold),
    leechAction: c.lapse?.leechAction === 0 ? 'suspend' : 'tag',
    buryNew: c.new?.bury === undefined ? D.buryNew : !!c.new.bury,
    buryReview: c.rev?.bury === undefined ? D.buryReview : !!c.rev.bury,
    buryInterday: c.buryInterdayLearning === undefined ? D.buryInterday : !!c.buryInterdayLearning,
    newOrder: c.new?.order === 0 ? 'random' : 'due',
    // Gather priorities 3 (random notes) and 4 (random cards) shuffle the
    // pool; the rest (deck, position) take cards in order. Review order 8
    // is random; the rest (day, deck, interval, ease, ...) are ordered.
    // Same mapping as mapModernConfig.
    newGather: gather === 3 || gather === 4 ? 'random' : 'deck',
    reviewSort: num(c.reviewOrder, 0) === 8 ? 'random' : 'due',
    newMix: mix === 1 ? 'after' : mix === 2 ? 'before' : 'mix',
    desiredRetention: num(c.desiredRetention, D.desiredRetention),
    historicalRetention: num(c.historicalRetention, D.historicalRetention),
    fsrsParams: Array.isArray(params) && params.every((x) => typeof x === 'number') ? (params as number[]) : [],
    mod: now,
  };
}

/**
 * Maps a modern protobuf DeckConfig to our DeckConfig. Field numbers are
 * from proto/anki/deck_config.proto (ankitects/anki): learn_steps 1,
 * relearn_steps 2, fsrs_params_4 3, fsrs_params_5 5, fsrs_params_6 6,
 * new_per_day 9, reviews_per_day 10, initial_ease 11, easy_multiplier 12,
 * hard_multiplier 13, lapse_multiplier 14, interval_multiplier 15,
 * maximum_review_interval 16, minimum_lapse_interval 17,
 * graduating_interval_good 18, graduating_interval_easy 19,
 * new_card_insert_order 20, leech_action 21, leech_threshold 22,
 * bury_new 27, bury_reviews 28, bury_interday_learning 29, new_mix 30,
 * new_card_sort_order 32, review_order 33, new_card_gather_priority 34,
 * desired_retention 37, historical_retention 40.
 *
 * Absent scalar fields read as their proto3 zero value (0 / false / []),
 * which is what Anki itself sees when it reads the blob back — so a
 * per-day limit of 0 or an empty step list is preserved as such. The only
 * exceptions are fields where 0 is not a usable value (intervals, ease,
 * multipliers, retention), which fall back to our defaults. Fields with no
 * home in our DeckConfig (interday_learning_mix, new_per_day_minimum,
 * autoplay/timer options, easy-days, ignore_revlogs_before_date) are not
 * carried over, and neither is a deck-level desired-retention override
 * (Deck.Normal field 10).
 */
function mapModernConfig(c: ModernDeckConfig, now: number): DeckConfig {
  const D = DEFAULT_CONFIG;
  const f = c.cfg;
  // FSRS weights: prefer the FSRS-6 vector, then FSRS-5, then FSRS-4.5.
  const fsrsParams = [6, 5, 3].map((n) => protoFloatList(f, n)).find((l) => l.length) ?? [];
  /** 0 is not a usable value here, so fall back to the default. */
  const pos = (v: number, fallback: number) => (v > 0 ? v : fallback);
  const posFloat = (v: number | undefined, fallback: number) => (v !== undefined && v > 0 ? v : fallback);
  const gather = protoVarint(f, 34);
  const mix = protoVarint(f, 30);
  return {
    ...structuredClone(D),
    id: c.id,
    uid: newUuid(),
    rev: 1,
    v: SCHEMA_VERSION,
    name: c.name || 'Imported',
    newPerDay: protoVarint(f, 9),
    revPerDay: protoVarint(f, 10),
    learnSteps: protoFloatList(f, 1),
    relearnSteps: protoFloatList(f, 2),
    graduatingIvl: pos(protoVarint(f, 18), D.graduatingIvl),
    easyIvl: pos(protoVarint(f, 19), D.easyIvl),
    startingEase: posFloat(protoFloat(f, 11), D.startingEase),
    easyBonus: posFloat(protoFloat(f, 12), D.easyBonus),
    hardFactor: posFloat(protoFloat(f, 13), D.hardFactor),
    ivlModifier: posFloat(protoFloat(f, 15), D.ivlModifier),
    maxIvl: pos(protoVarint(f, 16), D.maxIvl),
    lapseMult: protoFloat(f, 14) ?? D.lapseMult,
    minIvl: pos(protoVarint(f, 17), D.minIvl),
    leechThreshold: protoVarint(f, 22),
    leechAction: protoVarint(f, 21) === 0 ? 'suspend' : 'tag',
    buryNew: protoVarint(f, 27) !== 0,
    buryReview: protoVarint(f, 28) !== 0,
    buryInterday: protoVarint(f, 29) !== 0,
    newOrder: protoVarint(f, 20) === 1 ? 'random' : 'due',
    // Gather priorities 3 (random notes) and 4 (random cards) shuffle the
    // pool; the rest (deck, position) take cards in order. Review order 8
    // is random; the rest (day, deck, interval, ease, ...) are ordered.
    newGather: gather === 3 || gather === 4 ? 'random' : 'deck',
    reviewSort: protoVarint(f, 33) === 8 ? 'random' : 'due',
    newMix: mix === 1 ? 'after' : mix === 2 ? 'before' : 'mix',
    desiredRetention: posFloat(protoFloat(f, 37), D.desiredRetention),
    historicalRetention: posFloat(protoFloat(f, 40), D.historicalRetention),
    fsrsParams,
    mod: now,
  };
}

// ---------- row types ----------

interface NoteRow {
  id: number;
  guid: string;
  mid: number;
  mod: number;
  tags: string;
  flds: string;
}
interface CardRow {
  id: number;
  nid: number;
  did: number;
  ord: number;
  mod: number;
  type: number;
  queue: number;
  due: number;
  ivl: number;
  factor: number;
  reps: number;
  lapses: number;
  left: number;
  odue: number;
  odid: number;
  flags: number;
  data: string;
}
interface RevlogRow {
  id: number;
  cid: number;
  ease: number;
  ivl: number;
  lastIvl: number;
  factor: number;
  time: number;
  type: number;
}

function sameFields(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function sameTemplates(a: CardTemplate[], b: CardTemplate[]): boolean {
  return a.length === b.length && a.every((t, i) => t.name === b[i].name && t.qfmt === b[i].qfmt && t.afmt === b[i].afmt);
}

/**
 * Compares two deck configs ignoring the bookkeeping fields that change on
 * every write (uid, rev, schema version, mod), so a re-import of the same
 * package compares equal while a changed definition does not.
 */
function sameDeckConfig(a: DeckConfig, b: DeckConfig): boolean {
  const strip = (c: DeckConfig): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...c };
    delete copy.uid;
    delete copy.rev;
    delete copy.v;
    delete copy.mod;
    return copy;
  };
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/**
 * Names the parts of a notetype definition that differ between the stored
 * local notetype and an incoming one; empty when the definitions match.
 * The incoming definition is compared as it would be stored (with the
 * same empty-fields/templates and sort-field fallbacks the import applies
 * below), so re-importing the same package still reuses instead of
 * duplicating. (#28: the old rule reused the local notetype on a
 * name+fields match — or whenever `id > 5` — silently discarding template
 * and CSS changes.)
 */
function notetypeDifferences(existing: Notetype, incoming: AnkiNotetype): string[] {
  const diffs: string[] = [];
  const fields = incoming.fields.length ? incoming.fields : ['Front', 'Back'];
  const templates = incoming.templates.length
    ? incoming.templates
    : [{ name: 'Card 1', qfmt: '{{Front}}', afmt: '{{FrontSide}}' }];
  const sortField = incoming.sortField < incoming.fields.length ? incoming.sortField : 0;
  if (existing.name !== incoming.name) diffs.push('name');
  if (existing.kind !== (incoming.cloze ? 'cloze' : 'standard')) diffs.push('type');
  if (!sameFields(existing.fields, fields)) diffs.push('fields');
  if (!sameTemplates(existing.templates, templates)) diffs.push('templates');
  if (existing.css !== incoming.css) diffs.push('styling');
  if (existing.sortField !== sortField) diffs.push('sort field');
  return diffs;
}

/**
 * Decompresses zstd data with the output size bounded. fzstd's `decompress`
 * takes an optional output buffer but assumes it is big enough and returns
 * the whole buffer, so the cap cannot be enforced through it: instead the
 * frame header's declared content size is read first (Anki's zstd blobs
 * always declare it) and the data is only decompressed when it fits. A
 * frame that declares no size is decoded through the streaming API with a
 * running total, so it is stopped as soon as it exceeds the cap.
 */
function decompressBounded(bytes: Uint8Array, maxBytes: number, label: string): Uint8Array {
  const declared = zstdDeclaredSize(bytes);
  if (declared !== null) {
    if (declared > maxBytes) {
      throw new ImportLimitError(`${label} expands to over ${formatBytes(maxBytes)}; the import was stopped`);
    }
    let out: Uint8Array;
    try {
      out = decompress(bytes);
    } catch {
      throw new Error(`${label} could not be decompressed (corrupt compressed data)`);
    }
    // A lying header can still produce more than declared; check the real size.
    if (out.length > maxBytes) {
      throw new ImportLimitError(`${label} expands to over ${formatBytes(maxBytes)}; the import was stopped`);
    }
    return out;
  }
  return decompressStreamCapped(bytes, maxBytes, label);
}

/**
 * Total declared decompressed size of all zstd frames in `bytes`, or null
 * when any frame does not declare its size (streaming frames), is
 * truncated, or is not a zstd frame at all. Walks frame headers and block
 * headers only; nothing is decompressed. Returns a number above any cap
 * (Number.MAX_SAFE_INTEGER) when a declared size is astronomically large.
 */
function zstdDeclaredSize(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  let total = 0;
  while (pos < bytes.length) {
    if (pos + 4 > bytes.length) return null;
    const magic = view.getUint32(pos, true);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      // Skippable frame: 4-byte size follows the magic.
      if (pos + 8 > bytes.length) return null;
      pos += 8 + view.getUint32(pos + 4, true);
      continue;
    }
    if (magic !== 0xfd2fb528) return null;
    if (pos + 5 > bytes.length) return null;
    const fhd = bytes[pos + 4];
    if (fhd & 0x08) return null; // reserved bit set: not a valid frame
    const fcsFlag = fhd >> 6;
    const singleSegment = (fhd & 0x20) !== 0;
    const checksum = (fhd & 0x04) !== 0;
    const dictFlag = fhd & 0x03;
    let p = pos + 5;
    if (!singleSegment) p += 1; // window descriptor
    p += [0, 1, 2, 4][dictFlag]; // dictionary id
    let fcs: number | null;
    if (fcsFlag === 0) {
      if (!singleSegment) return null;
      if (p + 1 > bytes.length) return null;
      fcs = bytes[p];
      p += 1;
    } else if (fcsFlag === 1) {
      if (p + 2 > bytes.length) return null;
      fcs = view.getUint16(p, true) + 256;
      p += 2;
    } else if (fcsFlag === 2) {
      if (p + 4 > bytes.length) return null;
      fcs = view.getUint32(p, true);
      p += 4;
    } else {
      if (p + 8 > bytes.length) return null;
      // Any size with a nonzero high word is over 4 GB, past every cap.
      fcs = view.getUint32(p + 4, true) > 0 ? Number.MAX_SAFE_INTEGER : view.getUint32(p, true);
      p += 8;
    }
    // Walk the blocks to the end of this frame (wire sizes are in the headers).
    for (;;) {
      if (p + 3 > bytes.length) return null;
      const header = bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16);
      const last = header & 1;
      const type = (header >> 1) & 3;
      const size = header >> 3;
      if (type === 3) return null;
      p += 3 + (type === 1 ? 1 : size); // RLE blocks store one byte on the wire
      if (p > bytes.length) return null;
      if (last) break;
    }
    if (checksum) p += 4;
    if (p > bytes.length) return null;
    total += fcs;
    if (total > Number.MAX_SAFE_INTEGER / 2) return Number.MAX_SAFE_INTEGER;
    pos = p;
  }
  return total;
}

/** Streaming decompression that stops as soon as the output passes the cap. */
function decompressStreamCapped(bytes: Uint8Array, maxBytes: number, label: string): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let overCap = false;
  const stream = new Decompress((chunk) => {
    total += chunk.length;
    if (total > maxBytes) {
      overCap = true;
      throw new ImportLimitError(`${label} expands to over ${formatBytes(maxBytes)}; the import was stopped`);
    }
    chunks.push(chunk);
  });
  try {
    stream.push(bytes, true);
  } catch (e) {
    if (e instanceof ImportLimitError) throw e;
    if (overCap) throw new ImportLimitError(`${label} expands to over ${formatBytes(maxBytes)}; the import was stopped`);
    throw new Error(`${label} could not be decompressed (corrupt compressed data)`);
  }
  if (overCap) throw new ImportLimitError(`${label} expands to over ${formatBytes(maxBytes)}; the import was stopped`);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// ---------- main entry ----------

export async function importApkg(
  col: Collection,
  data: Uint8Array,
  opts: { onProgress?: (msg: string) => void; limits?: Partial<ImportLimits> } = {},
): Promise<ImportResult> {
  const lim: ImportLimits = { ...IMPORT_LIMITS, ...opts.limits };
  const log = new SkipLog(lim.maxSkippedReported);
  // Non-skipped notices (a diverged note type imported as a separate type):
  // shown in the summary, but nothing was skipped, so they never feed
  // `partial` or `skippedTotal`.
  const notices: ImportNotice[] = [];
  // Per-item notices (broken media references, extra note fields) are
  // capped like the skipped log, so a hostile package cannot grow the
  // summary without bound; anything past the cap is reported as one
  // summary line at the end. The notetype-divergence notices above are
  // one per note type, so they are not capped.
  let noticesOverflow = 0;
  const addNotice = (label: string, reason: string): void => {
    if (notices.length < lim.maxSkippedReported) notices.push({ label, reason });
    else noticesOverflow++;
  };
  const progress = (m: string) => opts.onProgress?.(m);

  // Gate 1: file size, before anything is unzipped or parsed.
  checkFileSize('package.apkg', data.length, lim);

  progress('Unzipping package');
  // Gate 2: zip pre-check (entry count, total size, compression ratio) reads
  // the central directory only, so a ZIP bomb is stopped before decompression.
  inspectZip(data, lim);
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(data);
  } catch {
    throw new Error('Could not unzip this package (corrupt or unsupported zip file)');
  }

  let format: string;
  let dbBytes: Uint8Array;
  if (files['collection.anki21b']) {
    format = 'anki21b';
    dbBytes = decompressBounded(files['collection.anki21b'], lim.maxDbBytes, 'The collection database in this package');
  } else if (files['collection.anki21']) {
    format = 'anki21';
    dbBytes = isZstd(files['collection.anki21'])
      ? decompressBounded(files['collection.anki21'], lim.maxDbBytes, 'The collection database in this package')
      : files['collection.anki21'];
  } else if (files['collection.anki2']) {
    format = 'anki2';
    dbBytes = files['collection.anki2'];
  } else {
    throw new Error('No Anki collection found in this package');
  }
  if (dbBytes.length > lim.maxDbBytes) {
    throw new ImportLimitError(
      `The collection database is ${formatBytes(dbBytes.length)}, over the ${formatBytes(lim.maxDbBytes)} limit.`,
    );
  }

  progress('Reading collection');
  const db = await openDatabase(dbBytes);
  try {
    const tables = tableNames(db);
    if (!tables.has('col')) throw new Error('Not an Anki collection: the col table is missing');
    for (const t of ['notes', 'cards', 'revlog']) {
      if (!tables.has(t)) throw new Error(`Not an Anki collection: the ${t} table is missing`);
    }
    // Gate 3: row counts, before any row is loaded into memory.
    const noteCount = countRows(db, 'notes');
    const cardCount = countRows(db, 'cards');
    const revlogCount = countRows(db, 'revlog');
    if (noteCount > lim.maxNotes) {
      throw new ImportLimitError(`This package has ${noteCount.toLocaleString()} notes, over the ${lim.maxNotes.toLocaleString()}-note limit.`);
    }
    if (cardCount > lim.maxCards) {
      throw new ImportLimitError(`This package has ${cardCount.toLocaleString()} cards, over the ${lim.maxCards.toLocaleString()}-card limit.`);
    }
    if (revlogCount > lim.maxRevlog) {
      throw new ImportLimitError(
        `This package has ${revlogCount.toLocaleString()} review history entries, over the ${lim.maxRevlog.toLocaleString()}-entry limit.`,
      );
    }

    const modern = tables.has('notetypes');
    const parsed = modern
      ? { ...readModern(db, tables.has('deck_config')), dconf: {} as Json }
      : { ...readLegacy(db), configs: [] as ModernDeckConfig[] };
    if (modern && !tables.has('deck_config')) {
      log.add('deck', 'Deck options', 'This package has no deck options table, so all decks use the default options');
    }
    const rollover = col.settings.rolloverHour;
    const crtDay = dayOf(parsed.crt * 1000, rollover);

    const noteRows = rows<NoteRow>(db, 'SELECT id, guid, mid, mod, tags, flds FROM notes');
    const cardRows = rows<CardRow>(
      db,
      'SELECT id, nid, did, ord, mod, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data FROM cards ORDER BY id',
    );
    const revlogRows = rows<RevlogRow>(
      db,
      'SELECT id, cid, ease, ivl, lastIvl, factor, time, type FROM revlog ORDER BY id',
    );

    // The media manifest is parsed and validated before any record is
    // written, so a malformed manifest fails the import cleanly instead of
    // leaving notes and cards imported with no media.
    const mediaEntries = parseMediaEntries(files, lim);

    // Decks that actually hold cards (through odid for filtered decks).
    const usedDecks = new Set<number>();
    for (const c of cardRows) usedDecks.add(c.odid ? c.odid : c.did);

    // Filtered decks are imported with their spec when one could be read
    // (modern and schema-11 packages); a filtered deck with no readable
    // spec is left out and reported, never silently flattened.
    const ankiDecks = parsed.decks.filter((d) => (!d.filtered || d.filteredSpec) && !(d.id === 1 && !usedDecks.has(1)));
    for (const d of parsed.decks) {
      if (d.filtered && !d.filteredSpec) {
        log.add('deck', d.name || `deck ${d.id}`, 'its filtered-deck spec could not be read, so it was not imported');
      } else if (d.filtered && d.specNotes?.length) {
        log.add('deck', d.name || `deck ${d.id}`, d.specNotes.join('; '));
      }
    }
    const deckById = new Map<number, Deck>();
    const newDeckIds = new Set<number>();
    for (const d of ankiDecks) {
      let name = d.name || 'Default';
      if (d.filtered) {
        // A filtered deck must not take over a normal deck of the same name
        // (its cards would land in the wrong deck); suffix until the name
        // is free or already belongs to a filtered deck.
        let n = 2;
        let clash = col.deckByName(name);
        while (clash && !clash.dyn) {
          name = `${d.name || 'Default'} ${n++}`;
          clash = col.deckByName(name);
        }
        if (name !== (d.name || 'Default')) {
          log.add('deck', d.name || `deck ${d.id}`, `imported as "${name}" because a deck with that name already exists`);
        }
      }
      const existed = col.deckByName(name);
      const deck = col.getOrCreateDeck(name);
      if (!existed) newDeckIds.add(deck.id);
      deckById.set(d.id, deck);
    }
    // Default (id 1) may be used by cards even if it was skipped above for being empty; map it lazily.
    const fallbackDeck = () => deckById.get(1) ?? col.decks.get(DEFAULT_DECK_ID)!;

    const result: ImportResult = {
      format,
      notesAdded: 0,
      notesUpdated: 0,
      cards: 0,
      decks: ankiDecks.length,
      revlog: 0,
      media: 0,
      skipped: log.entries,
      skippedTotal: 0,
      partial: false,
      notices,
    };

    // Latest review per card, for lastReview.
    const lastReviewByCard = new Map<number, number>();
    for (const r of revlogRows) {
      if (r.ease > 0 && r.type !== 4) lastReviewByCard.set(r.cid, r.id); // sorted ascending: last wins
    }

    progress('Importing notes and cards');
    // Notes whose stored note type no longer matches the incoming
    // definition, counted per note type for one notice each (below).
    const staleNotetypeNotes = new Map<number, { name: string; count: number }>();
    col.bulk('Import', (api) => {
      const now = col.clock();

      // --- deck configs ---
      const configMap = new Map<number, number>(); // dconf id -> our config id
      for (const [key, c] of Object.entries(parsed.dconf)) {
        const aid = Number(key);
        if (aid === 1) {
          configMap.set(aid, DEFAULT_CONFIG_ID);
          continue;
        }
        const cfg = mapConfig(c as Json, aid, now);
        const existingSameId = col.configs.get(aid);
        if (existingSameId) {
          // Re-import keeps the stored options: say so when the package
          // carries different ones, instead of silently discarding the
          // change (same rule as the note-type staleness below).
          if (!sameDeckConfig(existingSameId, cfg)) {
            addNotice(cfg.name, 'the deck options in this package differ from the stored options, so the stored options were kept');
          }
          configMap.set(aid, existingSameId.id);
          continue;
        }
        api.putConfig(cfg);
        configMap.set(aid, cfg.id);
      }
      // Modern configs from the deck_config table, wired the same way:
      // Anki's default config (id 1) maps to our default config.
      for (const mc of parsed.configs) {
        if (mc.id === 1) {
          configMap.set(mc.id, DEFAULT_CONFIG_ID);
          continue;
        }
        const cfg = mapModernConfig(mc, now);
        const existingSameId = col.configs.get(mc.id);
        if (existingSameId) {
          if (!sameDeckConfig(existingSameId, cfg)) {
            addNotice(cfg.name, 'the deck options in this package differ from the stored options, so the stored options were kept');
          }
          configMap.set(mc.id, existingSameId.id);
          continue;
        }
        api.putConfig(cfg);
        configMap.set(mc.id, cfg.id);
      }
      for (const d of ankiDecks) {
        const deck = deckById.get(d.id)!;
        const cid = d.conf !== undefined ? configMap.get(d.conf) : undefined;
        let updated = deck;
        if (newDeckIds.has(deck.id) && cid !== undefined && cid !== deck.configId) {
          updated = { ...updated, configId: cid, mod: now };
        } else if (newDeckIds.has(deck.id) && d.conf !== undefined && cid === undefined) {
          log.add('deck', d.name || `deck ${d.id}`, 'its deck options were not found in this package; using the default options');
        }
        // An existing deck keeps the deck options it already has, even
        // when the package assigns different ones; say so instead of
        // silently keeping the stale assignment.
        if (!newDeckIds.has(deck.id) && cid !== undefined && deck.configId !== cid) {
          addNotice(d.name || `deck ${d.id}`, 'kept its current deck options instead of the options in this package');
        }
        // A filtered deck is created with its spec; a deck that already
        // exists keeps the spec it has (re-import does not overwrite it).
        if (d.filteredSpec && newDeckIds.has(deck.id) && !updated.dyn) {
          updated = { ...updated, dyn: d.filteredSpec, mod: now };
        }
        if (updated !== deck) {
          api.putDeck(updated);
          deckById.set(d.id, updated);
        }
      }

      // --- notetypes ---
      // Reuse the local notetype only when the complete definition matches
      // (name, kind, fields, templates, CSS, sort field). When it differs,
      // import the incoming definition as a separate notetype (new id) so
      // its templates and styling survive, and say so in the import summary
      // instead of silently discarding the changes (#28).
      const ntMap = new Map<number, Notetype>();
      for (const a of parsed.notetypes) {
        const existing = col.notetypes.get(a.id);
        if (existing) {
          const diffs = notetypeDifferences(existing, a);
          if (diffs.length === 0) {
            ntMap.set(a.id, existing);
            continue;
          }
          // A diverged definition is a notice, not a skip: the note type
          // was imported (as a separate type), so nothing was skipped and
          // the import still completes in full.
          notices.push({
            label: a.name,
            reason: `its ${diffs.join(', ')} differ from the existing note type, so it was imported as a separate note type`,
          });
        }
        const nt: Notetype = {
          id: existing ? api.newId() : a.id,
          uid: newUuid(),
          rev: 1,
          v: SCHEMA_VERSION,
          name: a.name,
          kind: a.cloze ? 'cloze' : 'standard',
          fields: a.fields.length ? a.fields : ['Front', 'Back'],
          templates: a.templates.length ? a.templates : [{ name: 'Card 1', qfmt: '{{Front}}', afmt: '{{FrontSide}}' }],
          css: a.css,
          sortField: a.sortField < a.fields.length ? a.sortField : 0,
          mod: now,
        };
        api.putNotetype(nt);
        ntMap.set(a.id, nt);
      }

      // --- notes ---
      const noteMap = new Map<number, Note>(); // anki nid -> our note (new notes only)
      const updatedNotes = new Map<number, Note>(); // anki nid -> existing note, updated in place
      for (const n of noteRows) {
        const nt = ntMap.get(n.mid);
        if (!nt) {
          log.add('note', `note ${n.id}`, `its note type (id ${n.mid}) is not in this package`);
          continue;
        }
        const fields = String(n.flds ?? '').split('\x1f');
        while (fields.length < nt.fields.length) fields.push('');
        if (fields.length > nt.fields.length) {
          // Extra fields have no home in the note type: dropping them
          // silently would lose data, so say so in the summary.
          const extra = fields.length - nt.fields.length;
          addNotice(
            `note ${n.id}`,
            `had ${fields.length} fields but its note type "${nt.name}" has ${nt.fields.length}; ${extra} extra field${extra === 1 ? '' : 's'} dropped`,
          );
          fields.length = nt.fields.length;
        }
        const tags = String(n.tags ?? '')
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        const existing = col.noteByGuid(n.guid);
        if (existing) {
          // Re-import updates only the fields, tags and mod: the note
          // keeps its existing note type even when the package carries a
          // different definition for it. Switching the note type here
          // could strand its cards (their ordinals belong to the old
          // templates), so the old type is kept deliberately — but the
          // staleness is reported, not hidden. Delete the note and
          // re-import to adopt the package's definition.
          if (existing.notetypeId !== nt.id) {
            const entry = staleNotetypeNotes.get(nt.id) ?? { name: nt.name, count: 0 };
            entry.count++;
            staleNotetypeNotes.set(nt.id, entry);
          }
          api.putNote({ ...existing, fields, tags, mod: now });
          updatedNotes.set(n.id, existing);
          result.notesUpdated++;
          continue;
        }
        const note: Note = {
          id: col.notes.has(n.id) ? api.newId() : n.id,
          uid: newUuid(),
          rev: 1,
          v: SCHEMA_VERSION,
          guid: n.guid,
          notetypeId: nt.id,
          fields,
          tags,
          mod: n.mod * 1000,
        };
        api.putNote(note);
        noteMap.set(n.id, note);
        result.notesAdded++;
      }

      // --- cards ---
      const cardMap = new Map<number, number>(); // anki cid -> our card id
      const newBase = col.nextNewPosition();
      const configFor = (deck: Deck) => col.configs.get(deck.configId) ?? col.configs.get(DEFAULT_CONFIG_ID);
      for (const c of cardRows) {
        const note = noteMap.get(c.nid) ?? updatedNotes.get(c.nid);
        if (!note) {
          log.add('card', `card ${c.id}`, 'its note was skipped or is missing from this package');
          continue;
        }
        const nt = col.notetypes.get(note.notetypeId)!;
        if (nt.kind === 'standard' && c.ord >= nt.templates.length) {
          log.add('card', `card ${c.id}`, `template ${c.ord} does not exist on note type "${nt.name}"`);
          continue;
        }
        // Re-import: the card is already in the collection, so there is
        // nothing to do (and re-creating it would duplicate it). This is not
        // a drop, so it is not reported as skipped.
        if (updatedNotes.has(c.nid) && col.cards.has(c.id)) continue;

        const homeId = c.odid ? c.odid : c.did;
        const homeDeck = deckById.get(homeId) ?? fallbackDeck();
        // A card whose home deck is elsewhere sits in the filtered deck it
        // was exported from; if that deck was not imported, the card falls
        // back to its home deck, as before.
        let deck = homeDeck;
        let inFiltered = false;
        if (c.odid) {
          const filteredDeck = deckById.get(c.did);
          if (filteredDeck?.dyn) {
            deck = filteredDeck;
            inFiltered = true;
          }
        }
        const rawDue = c.odid ? c.odue : c.due;
        // Scheduling options come from the home deck, not the filtered deck.
        const cfg = configFor(homeDeck);

        const state = ([CardState.New, CardState.Learning, CardState.Review, CardState.Relearning] as const)[c.type] ?? CardState.New;
        // A card in the new queue can have a stale type; trust type 0 only for the New state.
        let due: number;
        let step = 0;
        let ease = 0;
        if (state === CardState.New) {
          due = newBase + rawDue;
        } else if (state === CardState.Review) {
          due = crtDay + rawDue;
          ease = c.factor ? c.factor / 1000 : 2.5;
        } else {
          const isDayLearn = c.queue === 3 || rawDue < 1e9;
          due = isDayLearn ? dayStart(crtDay + rawDue, rollover) : rawDue * 1000;
          const total = (state === CardState.Learning ? cfg?.learnSteps.length : cfg?.relearnSteps.length) ?? 0;
          const remaining = c.left % 1000;
          step = total > 0 ? Math.min(total - 1, Math.max(0, total - remaining)) : 0;
          ease = c.factor ? c.factor / 1000 : state === CardState.Relearning ? 2.5 : 0;
        }

        const extra = parseJson(c.data);
        const lastReview = lastReviewByCard.get(c.id) ?? (typeof extra.lrt === 'number' ? extra.lrt * 1000 : undefined);

        const card: Card = {
          id: col.cards.has(c.id) ? api.newId() : c.id,
          uid: newUuid(),
          rev: 1,
          v: SCHEMA_VERSION,
          noteId: note.id,
          deckId: deck.id,
          ord: c.ord,
          state,
          due,
          ivl: state === CardState.New ? 0 : Math.max(0, c.ivl),
          ease,
          reps: c.reps,
          lapses: c.lapses,
          step,
          suspended: c.queue === -1,
          // Anki queue: -2 sibling-buried, -3 manually buried.
          buried: c.queue === -2 ? 1 : c.queue === -3 ? 2 : 0,
          flag: c.flags & 7,
          mod: c.mod * 1000,
        };
        if (card.buried) {
          // Burying updates the card's mod in Anki, so the day of the last
          // modification is the day it was buried. But a stale package can
          // carry a mod from days ago, and checkDayRollover() (on load and
          // at the start of a study session) unburies anything with a
          // buriedDay before today — the card would be silently unburied
          // at the next load even though Anki's own rollover may not have
          // passed. Clamp to today, so a buried card stays buried until
          // the next local rollover after import, as in Anki.
          card.buriedDay = Math.max(dayOf(card.mod, rollover), col.today);
        }
        if (inFiltered) {
          // odue is the due the card had before entering the filtered
          // deck, in this collection's day numbering — the same value
          // `due` was computed from above, matching how the app stores
          // the cards of its own filtered decks.
          card.odid = homeDeck.id;
          card.odue = card.due;
        }
        if (typeof extra.s === 'number') card.stability = extra.s;
        if (typeof extra.d === 'number') card.difficulty = extra.d;
        if (lastReview !== undefined) card.lastReview = lastReview;
        api.putCard(card);
        cardMap.set(c.id, card.id);
        result.cards++;
      }

      // --- revlog ---
      for (const r of revlogRows) {
        const cardId = cardMap.get(r.cid);
        if (cardId === undefined || col.revlog.has(r.id)) {
          log.add(
            'revlog',
            `review ${r.id}`,
            cardId === undefined ? 'its card was skipped or is missing from this package' : 'it was already imported',
          );
          continue;
        }
        const entry: Revlog = {
          id: r.id,
          eventId: `legacy-${r.id}`,
          v: SCHEMA_VERSION,
          cardId,
          ease: Math.max(0, Math.min(4, r.ease)) as Revlog['ease'],
          ivl: r.ivl,
          lastIvl: r.lastIvl,
          factor: r.factor,
          time: r.time,
          type: r.type as RevlogType,
        };
        api.putRevlog(entry);
        result.revlog++;
      }
    });

    for (const { name, count } of staleNotetypeNotes.values()) {
      addNotice(
        name,
        `${count} re-imported note${count === 1 ? '' : 's'} kept ${count === 1 ? 'its' : 'their'} existing note type instead of switching to the updated definition in this package`,
      );
    }

    // --- media ---
    progress('Importing media');
    const mediaResult = await importMedia(col, files, mediaEntries, progress, lim, log);
    result.media = mediaResult.count;
    checkBrokenMediaRefs(col, noteRows, mediaEntries, mediaResult.imported, addNotice);

    if (noticesOverflow > 0) {
      notices.push({
        label: 'More notes',
        reason: `…and ${noticesOverflow} more notice${noticesOverflow === 1 ? '' : 's'} not listed`,
      });
    }

    progress('Saving');
    await col.flush();
    result.skippedTotal = log.total;
    result.partial = log.partial;
    return result;
  } finally {
    db.close();
  }
}

/**
 * Parses and validates the media manifest before any record is written.
 * Returns the zip-entry -> filename map and whether media blobs are
 * individually zstd-compressed (modern packages).
 */
function parseMediaEntries(
  files: Record<string, Uint8Array>,
  lim: ImportLimits,
): { names: Map<string, string>; modern: boolean } {
  const manifest = files['media'];
  if (!manifest || !manifest.length) return { names: new Map(), modern: false };
  let modern = false;
  let names: Map<string, string>;
  if (isZstd(manifest)) {
    modern = true;
    const raw = decompressBounded(manifest, lim.maxMediaManifestBytes, 'The media list in this package');
    names = new Map(parseMediaManifest(raw).map((n, i) => [String(i), n]));
  } else {
    const j = parseJsonStrict(utf8.decode(manifest), 'The media list in this package');
    names = new Map(Object.entries(j).map(([k, v]) => [k, String(v)]));
  }
  if (names.size > lim.maxMediaFiles) {
    throw new ImportLimitError(
      `This package lists ${names.size.toLocaleString()} media files, over the ${lim.maxMediaFiles.toLocaleString()}-file limit.`,
    );
  }
  return { names, modern };
}

/**
 * Warns for media references in imported note fields that point at files
 * the package did not supply (or that were skipped during import): those
 * images and sounds render as nothing, with no warning, today. Only the
 * referenced names are checked — no extra I/O. Notes the package skipped
 * (unknown note type) are not scanned: their loss is already reported.
 */
function checkBrokenMediaRefs(
  col: Collection,
  noteRows: NoteRow[],
  manifest: { names: Map<string, string> },
  imported: Set<string>,
  addNotice: (label: string, reason: string) => void,
): void {
  const manifestNames = new Set(manifest.names.values());
  const seen = new Set<string>();
  for (const n of noteRows) {
    const stored = col.noteByGuid(n.guid);
    if (!stored) continue;
    const fieldNames = col.notetypes.get(stored.notetypeId)?.fields ?? [];
    stored.fields.forEach((value, i) => {
      const fieldName = fieldNames[i] ?? `field ${i + 1}`;
      const refs: string[] = [];
      for (const m of value.matchAll(/<(?:img|audio|source|video)\b[^>]*?\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
        refs.push(m[1] ?? m[2] ?? m[3]);
      }
      for (const m of value.matchAll(/\[sound:([^\]]+)\]/g)) refs.push(m[1]);
      for (const ref of refs) {
        const name = ref.trim();
        if (!name || /^(?:https?:|data:|blob:)/i.test(name)) continue;
        if (imported.has(name)) continue;
        const key = `${n.id}|${i}|${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        addNotice(
          `note ${n.id} (${fieldName})`,
          manifestNames.has(name)
            ? `refers to media "${name}", which was listed in this package but was not imported (see Skipped above)`
            : `refers to media "${name}", which is not in this package`,
        );
      }
    });
  }
}

async function importMedia(
  col: Collection,
  files: Record<string, Uint8Array>,
  manifest: { names: Map<string, string>; modern: boolean },
  progress: (m: string) => void,
  lim: ImportLimits,
  log: SkipLog,
): Promise<{ count: number; imported: Set<string> }> {
  const { names, modern } = manifest;
  let count = 0;
  const imported = new Set<string>();
  let totalBytes = 0;
  const total = names.size;
  for (const [entry, name] of names) {
    const unsafe = unsafeMediaNameReason(name);
    if (unsafe) {
      log.add('media', name, `skipped: ${unsafe}`);
      continue;
    }
    const mime = mediaMimeType(name);
    if (!mime) {
      const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '(no extension)';
      log.add('media', name, `skipped: ".${ext}" files are not supported (images and audio only)`);
      continue;
    }
    const bytes = files[entry];
    if (!bytes) {
      log.add('media', name, 'skipped: listed in the media list but missing from the package');
      continue;
    }
    let content: Uint8Array;
    try {
      content =
        modern && isZstd(bytes)
          ? decompressBounded(bytes, lim.maxMediaFileBytes, `Media file "${name}"`)
          : bytes;
    } catch {
      log.add('media', name, 'skipped: could not be decompressed, or it expands past the per-file media limit');
      continue;
    }
    if (content.length > lim.maxMediaFileBytes) {
      log.add('media', name, `skipped: ${formatBytes(content.length)} is over the ${formatBytes(lim.maxMediaFileBytes)} per-file media limit`);
      continue;
    }
    if (totalBytes + content.length > lim.maxMediaTotalBytes) {
      // Every remaining file is reported by name; SkipLog caps how many are
      // listed, while the total is always counted.
      log.add('media', name, `skipped: total media size is over the ${formatBytes(lim.maxMediaTotalBytes)} limit`);
      continue;
    }
    totalBytes += content.length;
    await col.putMedia(name, new Blob([content as BlobPart], { type: mime }));
    imported.add(name);
    count++;
    if (count % 200 === 0) progress(`Importing media (${count}/${total})`);
  }
  return { count, imported };
}
