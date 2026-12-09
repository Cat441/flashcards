// Import resource limits (Phase 1 item 6).
//
// A shared deck is untrusted input: a hostile or corrupt file can expand to
// gigabytes, carry path-traversal media names, or exhaust tab memory. Every
// import path checks these caps *before* doing the expensive work (unzipping,
// opening the database, writing records), and reports what was skipped
// instead of dropping it silently.
//
// Caps are deliberately generous for real decks (the largest starter deck
// linked from the Import screen is ~205 MB) while bounding the worst case a
// single file can cause. Callers may pass a partial override (tests do) via
// the `limits` option on the import functions.

import { formatBytes } from '../core/storage';
import type { ImportSkipped } from './sqljs';

export interface ImportLimits {
  /** Largest single import file: .apkg / .colpkg / .anki2 / .db. */
  maxFileBytes: number;
  /** Largest text import file: .csv / .txt / .json backup. */
  maxTextFileBytes: number;
  /** Most entries a zip may contain. */
  maxZipEntries: number;
  /** Most bytes a zip may expand to in total. */
  maxZipUncompressedBytes: number;
  /** Most bytes any single zip entry may expand to. */
  maxZipEntryBytes: number;
  /** Max uncompressed/compressed ratio for a zip (ZIP-bomb guard). */
  maxZipCompressionRatio: number;
  /** Largest collection database (inside the package, after decompression). */
  maxDbBytes: number;
  /** Most notes / cards / revlog rows processed from one import. */
  maxNotes: number;
  maxCards: number;
  maxRevlog: number;
  /** Most media files listed in one package. */
  maxMediaFiles: number;
  /** Largest single media file (after decompression). */
  maxMediaFileBytes: number;
  /** Largest total media payload (after decompression). */
  maxMediaTotalBytes: number;
  /** Most rows in a .csv / .txt import. */
  maxCsvRows: number;
  /** Largest decompressed media manifest (the name list inside a package). */
  maxMediaManifestBytes: number;
  /** Most skipped items listed in the import summary (the total is always counted). */
  maxSkippedReported: number;
}

export const IMPORT_LIMITS: ImportLimits = {
  maxFileBytes: 500 * 1024 * 1024,
  maxTextFileBytes: 100 * 1024 * 1024,
  maxZipEntries: 100_000,
  maxZipUncompressedBytes: 1024 * 1024 * 1024,
  maxZipEntryBytes: 500 * 1024 * 1024,
  maxZipCompressionRatio: 100,
  maxDbBytes: 500 * 1024 * 1024,
  maxNotes: 1_000_000,
  maxCards: 2_000_000,
  maxRevlog: 5_000_000,
  maxMediaFiles: 100_000,
  maxMediaFileBytes: 50 * 1024 * 1024,
  maxMediaTotalBytes: 500 * 1024 * 1024,
  maxCsvRows: 500_000,
  maxMediaManifestBytes: 16 * 1024 * 1024,
  maxSkippedReported: 200,
};

/** Thrown when an import exceeds a resource limit. The message is user-facing. */
export class ImportLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportLimitError';
  }
}

const TEXT_EXTENSIONS = new Set(['csv', 'txt', 'json']);

/** The file-size cap that applies to a filename, by extension. */
export function fileSizeCap(fileName: string, limits: ImportLimits = IMPORT_LIMITS): number {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  return TEXT_EXTENSIONS.has(ext) ? limits.maxTextFileBytes : limits.maxFileBytes;
}

/** Rejects a file over its size cap before any of it is read or parsed. */
export function checkFileSize(fileName: string, size: number, limits: ImportLimits = IMPORT_LIMITS): void {
  const cap = fileSizeCap(fileName, limits);
  if (size > cap) {
    throw new ImportLimitError(
      `"${fileName}" is ${formatBytes(size)}, over the ${formatBytes(cap)} import limit. Split the deck or export a smaller file and try again.`,
    );
  }
}

// ---------- zip pre-check ----------
//
// fflate's unzipSync decompresses everything at once, so a ZIP bomb would
// exhaust memory before any cap could be checked. Instead the central
// directory is read first: it lists every entry's compressed and
// uncompressed size without decompressing anything, so the entry count,
// total uncompressed size and compression ratio can be enforced up front.

export interface ZipStats {
  entries: number;
  totalCompressed: number;
  totalUncompressed: number;
  compressionRatio: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;

/** Reads the zip central directory and enforces the zip caps. Throws on a malformed zip. */
export function inspectZip(data: Uint8Array, limits: ImportLimits = IMPORT_LIMITS): ZipStats {
  if (data.length < 22) {
    throw new Error('Not a valid zip file: the file is too small to be a package.');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // The end-of-central-directory record is in the last 64 KiB (+22 bytes),
  // unless the archive uses Zip64, which this pre-check does not support.
  const scanStart = Math.max(0, data.length - 65557);
  let eocd = -1;
  for (let i = data.length - 22; i >= scanStart; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw new Error('Not a valid zip file: the central directory could not be found (Zip64 archives are not supported).');
  }
  const totalEntries = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset + cdSize > data.length || totalEntries === 0xffff) {
    throw new Error('Not a valid zip file: the central directory is out of bounds (Zip64 archives are not supported).');
  }
  if (totalEntries > limits.maxZipEntries) {
    throw new ImportLimitError(
      `This package lists ${totalEntries.toLocaleString()} files, over the ${limits.maxZipEntries.toLocaleString()}-file limit. Split the deck and try again.`,
    );
  }
  let totalCompressed = 0;
  let totalUncompressed = 0;
  let pos = cdOffset;
  for (let n = 0; n < totalEntries; n++) {
    if (pos + 46 > data.length || view.getUint32(pos, true) !== CD_SIG) {
      throw new Error('Not a valid zip file: the central directory is truncated or corrupt.');
    }
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff) {
      throw new Error('This package uses Zip64, which the import pre-check does not support. Split the deck and try again.');
    }
    if (uncompSize > limits.maxZipEntryBytes) {
      throw new ImportLimitError(
        `One file in this package expands to ${formatBytes(uncompSize)}, over the ${formatBytes(limits.maxZipEntryBytes)} per-file limit.`,
      );
    }
    totalCompressed += compSize;
    totalUncompressed += uncompSize;
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (totalUncompressed > limits.maxZipUncompressedBytes) {
    throw new ImportLimitError(
      `This package expands to ${formatBytes(totalUncompressed)}, over the ${formatBytes(limits.maxZipUncompressedBytes)} total limit. Split the deck and try again.`,
    );
  }
  const ratio = totalUncompressed / Math.max(1, data.length);
  if (ratio > limits.maxZipCompressionRatio) {
    throw new ImportLimitError(
      `This package expands to ${formatBytes(totalUncompressed)} from a ${formatBytes(data.length)} file (about ${Math.round(ratio)}:1 compression), over the ${limits.maxZipCompressionRatio}:1 limit. It looks like a ZIP bomb, so the import was stopped.`,
    );
  }
  return { entries: totalEntries, totalCompressed, totalUncompressed, compressionRatio: ratio };
}

// ---------- media ----------

// Extensions the app can actually render: images via <img>, audio via
// <audio>. Anything else (video, documents, executables) is skipped with a
// reason instead of being stored, since it could never be shown.
const MEDIA_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  aac: 'audio/aac',
};

/** The MIME type for a media filename, or undefined when the type is not renderable. */
export function mediaMimeType(name: string): string | undefined {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return MEDIA_MIME_TYPES[ext];
}

/**
 * Returns a reason when a media name is unsafe to store, null when it is a
 * bare filename. Media is keyed by filename in IndexedDB, so any path
 * separator, parent traversal or absolute path is rejected instead of being
 * silently skipped.
 */
export function unsafeMediaNameReason(name: string): string | null {
  if (!name) return 'the media name is empty';
  if (name.includes('\0')) return 'the media name contains a NUL byte';
  if (name.startsWith('/') || name.startsWith('\\')) return 'the media name is an absolute path';
  if (name.includes('/') || name.includes('\\')) return 'the media name contains a path separator';
  if (name.split('/').some((part) => part === '..')) return 'the media name escapes the media folder (..)';
  if (/^[A-Za-z]:/.test(name)) return 'the media name is a Windows absolute path';
  return null;
}

// ---------- skipped-item log ----------

/**
 * Collects skipped items for the import summary. The full count is always
 * kept, but only the first `maxReported` entries are listed, so a hostile
 * file with a million bad rows cannot grow the summary without bound.
 */
export class SkipLog {
  readonly entries: ImportSkipped[] = [];
  total = 0;

  constructor(private maxReported: number = IMPORT_LIMITS.maxSkippedReported) {}

  add(kind: ImportSkipped['kind'], label: string, reason: string): void {
    this.total++;
    if (this.entries.length < this.maxReported) this.entries.push({ kind, label, reason });
  }

  get partial(): boolean {
    return this.total > 0;
  }
}
