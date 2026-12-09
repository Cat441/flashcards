import initSqlJs, { type SqlJsStatic, type Database } from 'sql.js';

let sqlPromise: Promise<SqlJsStatic> | null = null;

/** Loads sql.js once. In the browser the wasm is served as a bundled asset; in Node it is read from node_modules. */
export function getSql(): Promise<SqlJsStatic> {
  if (!sqlPromise) {
    if (typeof window === 'undefined') {
      sqlPromise = initSqlJs();
    } else {
      sqlPromise = import('sql.js/dist/sql-wasm.wasm?url').then((m) =>
        initSqlJs({ locateFile: () => (m as { default: string }).default }),
      );
    }
  }
  return sqlPromise;
}

const SQLITE_HEADER = 'SQLite format 3\0';

/**
 * Opens a SQLite database from bytes. A bad header fails here with a clear
 * message instead of surfacing as a cryptic sql.js error (or, worse, an
 * empty database) later in the import.
 */
export async function openDatabase(bytes: Uint8Array): Promise<Database> {
  const head = new TextDecoder().decode(bytes.slice(0, 16));
  if (bytes.length < 16 || head !== SQLITE_HEADER) {
    throw new Error('Not a valid SQLite database: the file header is missing or corrupt');
  }
  // A truncated file keeps a valid 16-byte header, so check the size the
  // header itself declares: bytes 16-17 are the page size (1 means 65536)
  // and bytes 28-31 are the database size in pages. A file shorter than
  // that was cut off mid-database and must fail here with a clear error,
  // not import a partial collection.
  if (bytes.length >= 100) {
    const pageSizeRaw = (bytes[16] << 8) | bytes[17];
    const pageSize = pageSizeRaw === 1 ? 65536 : pageSizeRaw;
    const pageCount = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(28, false);
    if (pageSize > 0 && pageCount > 0 && bytes.length < pageSize * pageCount) {
      throw new Error('Not a valid SQLite database: the file is truncated (shorter than its header says it should be)');
    }
  }
  const SQL = await getSql();
  return new SQL.Database(bytes);
}

/** Runs a query and returns rows as objects. */
export function rows<T = Record<string, unknown>>(db: Database, sql: string, params: unknown[] = []): T[] {
  const stmt = db.prepare(sql);
  stmt.bind(params as never);
  const out: T[] = [];
  while (stmt.step()) out.push(stmt.getAsObject() as T);
  stmt.free();
  return out;
}

/** Row count for a table, without loading the rows. Used to enforce import row caps. */
export function countRows(db: Database, table: string): number {
  return rows<{ n: number }>(db, `SELECT COUNT(*) AS n FROM "${table}"`)[0]?.n ?? 0;
}

export function tableNames(db: Database): Set<string> {
  return new Set(rows<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type IN ('table','view')").map((r) => r.name));
}

/** One item an import skipped, with the reason, for the import summary. */
export interface ImportSkipped {
  kind: 'note' | 'card' | 'media' | 'notetype' | 'revlog' | 'deck';
  /** What was skipped, e.g. a note id or a media filename. */
  label: string;
  /** Why it was skipped, in plain language. */
  reason: string;
}

export interface ImportResult {
  format: string;
  notesAdded: number;
  notesUpdated: number;
  cards: number;
  decks: number;
  revlog: number;
  media: number;
  /** First skipped items (capped, see SkipLog); the full count is in skippedTotal. */
  skipped: ImportSkipped[];
  /** Total skipped items, including ones beyond the listed entries. */
  skippedTotal: number;
  /** True when anything was skipped: the import completed only in part. */
  partial: boolean;
  /**
   * Non-skipped notices for the import summary: things worth telling the
   * user that did not skip anything (e.g. a note type imported as a
   * separate type because its definition differed). These never set
   * `partial` or `skippedTotal`: an import with only notices completed
   * in full.
   */
  notices: ImportNotice[];
}

/** One non-skipped notice for the import summary, with the reason, in plain language. */
export interface ImportNotice {
  /** What the notice is about, e.g. a note type name. */
  label: string;
  /** Why it is worth noting, in plain language. */
  reason: string;
}
