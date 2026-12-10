// Full-collection backup as JSON (notes, cards, review history, decks, presets, note types, settings).
import { Collection } from '../core/collection';
import { MemoryPersistence } from '../core/db';
import type { Card, Deck, DeckConfig, Note, Notetype, Revlog, ReviewEvent, Settings } from '../core/types';
import { formatBytes } from '../core/storage';
import { IMPORT_LIMITS, ImportLimitError, SkipLog, mediaMimeType, unsafeMediaNameReason, type ImportLimits } from './limits';
import type { ImportResult } from './sqljs';

export interface Backup {
  app: 'anki-flashcards-web';
  version: 1;
  exportedAt: string;
  settings: Settings;
  notetypes: Notetype[];
  decks: Deck[];
  configs: DeckConfig[];
  notes: Note[];
  cards: Card[];
  revlog: Revlog[];
  /** Optional for backwards compatibility with version-1 backups created before event logging. */
  events?: ReviewEvent[];
  media?: { name: string; type: string; base64: string }[];
}

export async function makeBackup(col: Collection, opts: { deckIds?: Set<number>; media?: boolean } = {}): Promise<Backup> {
  const deckIds = opts.deckIds;
  const cards = [...col.cards.values()].filter((c) => !deckIds || deckIds.has(c.odid ?? c.deckId) || deckIds.has(c.deckId));
  const noteIds = new Set(cards.map((c) => c.noteId));
  const notes = [...col.notes.values()].filter((n) => noteIds.has(n.id));
  const ntIds = new Set(notes.map((n) => n.notetypeId));
  const cardIds = new Set(cards.map((c) => c.id));
  const cardUids = new Set(cards.map((c) => c.uid));
  const decks = [...col.decks.values()].filter((d) => !deckIds || deckIds.has(d.id));
  const confIds = new Set(decks.map((d) => d.configId));
  const backup: Backup = {
    app: 'anki-flashcards-web',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: col.settings,
    notetypes: [...col.notetypes.values()].filter((n) => !deckIds || ntIds.has(n.id)),
    decks,
    configs: [...col.configs.values()].filter((c) => !deckIds || confIds.has(c.id)),
    notes,
    cards,
    revlog: [...col.revlog.values()].filter((r) => cardIds.has(r.cardId)),
    events: [...col.events.values()].filter((e) => !deckIds || cardUids.has(e.cardUid)),
  };
  if (opts.media !== false && col.mediaNames.size) {
    backup.media = [];
    const allText = notes.map((n) => n.fields.join(' ')).join(' ');
    for (const name of col.mediaNames) {
      if (deckIds && !allText.includes(name)) continue;
      const blob = await col.getMedia(name);
      if (blob) backup.media.push({ name, type: blob.type, base64: await blobToBase64(blob) });
    }
  }
  return backup;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function isBackup(v: unknown): v is Backup {
  return !!v && typeof v === 'object' && (v as Backup).app === 'anki-flashcards-web';
}

/**
 * Restores a backup. With `replace`, the backup is staged separately and
 * committed as one atomic collection replacement; otherwise records are
 * merged (same ids overwrite). Record counts and media are capped, and
 * unsafe or unsupported media names are skipped and reported.
 */
export async function restoreBackup(
  col: Collection,
  b: Backup,
  replace: boolean,
  limits: Partial<ImportLimits> = {},
): Promise<ImportResult> {
  const lim: ImportLimits = { ...IMPORT_LIMITS, ...limits };
  if (b.version !== 1) throw new Error(`Unsupported backup version: ${String(b.version)}`);
  for (const [label, value] of [
    ['note types', b.notetypes],
    ['decks', b.decks],
    ['deck options', b.configs],
    ['notes', b.notes],
    ['cards', b.cards],
    ['review history', b.revlog],
  ] as const) {
    if (!Array.isArray(value)) throw new Error(`This backup has an invalid ${label} list; restore was stopped.`);
  }
  if (!b.settings || typeof b.settings !== 'object' || Array.isArray(b.settings)) {
    throw new Error('This backup has invalid settings; restore was stopped.');
  }
  if (b.media !== undefined && !Array.isArray(b.media)) {
    throw new Error('This backup has an invalid media list; restore was stopped.');
  }
  if (b.events !== undefined && !Array.isArray(b.events)) {
    throw new Error('This backup has an invalid review event list; restore was stopped.');
  }
  if ((b.events?.length ?? 0) > lim.maxRevlog) {
    throw new ImportLimitError(
      `This backup has ${b.events!.length.toLocaleString()} review events, over the ${lim.maxRevlog.toLocaleString()}-event limit.`,
    );
  }
  if (b.notes.length > lim.maxNotes) {
    throw new ImportLimitError(`This backup has ${b.notes.length.toLocaleString()} notes, over the ${lim.maxNotes.toLocaleString()}-note limit.`);
  }
  if (b.cards.length > lim.maxCards) {
    throw new ImportLimitError(`This backup has ${b.cards.length.toLocaleString()} cards, over the ${lim.maxCards.toLocaleString()}-card limit.`);
  }
  if (b.revlog.length > lim.maxRevlog) {
    throw new ImportLimitError(
      `This backup has ${b.revlog.length.toLocaleString()} review history entries, over the ${lim.maxRevlog.toLocaleString()}-entry limit.`,
    );
  }

  const log = new SkipLog(lim.maxSkippedReported);
  const mediaRows = b.media ?? [];
  if (mediaRows.length > lim.maxMediaFiles) {
    throw new ImportLimitError(
      `This backup has ${mediaRows.length.toLocaleString()} media files, over the ${lim.maxMediaFiles.toLocaleString()}-file limit.`,
    );
  }

  // Validate every media entry before mutating either the live collection or
  // the staging collection. Invalid base64 must never fail after records have
  // already been applied.
  const mediaPlan: { name: string; mime: string; base64: string }[] = [];
  let totalMediaBytes = 0;
  for (const item of mediaRows) {
    if (!item || typeof item.name !== 'string' || typeof item.base64 !== 'string') {
      throw new Error('This backup contains a malformed media entry; restore was stopped.');
    }
    const unsafe = unsafeMediaNameReason(item.name);
    if (unsafe) {
      log.add('media', item.name, `skipped: ${unsafe}`);
      continue;
    }
    const mime = mediaMimeType(item.name);
    if (!mime) {
      log.add('media', item.name, 'skipped: this file type is not supported (images and audio only)');
      continue;
    }
    const encoded = item.base64.replace(/\s/g, '');
    const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
    const estimatedSize = Math.floor((encoded.length * 3) / 4) - padding;
    if (estimatedSize > lim.maxMediaFileBytes) {
      log.add('media', item.name, `skipped: ${formatBytes(estimatedSize)} is over the ${formatBytes(lim.maxMediaFileBytes)} per-file media limit`);
      continue;
    }
    let size: number;
    try {
      size = atob(encoded).length;
    } catch {
      throw new Error(`Backup media "${item.name}" contains invalid base64 data; restore was stopped.`);
    }
    if (size > lim.maxMediaFileBytes) {
      log.add('media', item.name, `skipped: ${formatBytes(size)} is over the ${formatBytes(lim.maxMediaFileBytes)} per-file media limit`);
      continue;
    }
    if (totalMediaBytes + size > lim.maxMediaTotalBytes) {
      log.add('media', item.name, `skipped: total media size is over the ${formatBytes(lim.maxMediaTotalBytes)} limit`);
      continue;
    }
    totalMediaBytes += size;
    mediaPlan.push({ name: item.name, mime, base64: encoded });
  }

  // A replacement is built away from the live collection. Its records and
  // media are committed to the live database together in replaceWith().
  const target = replace ? new Collection(new MemoryPersistence(false)) : col;
  if (replace) await target.load();

  target.bulk('Restore', (api) => {
    for (const n of b.notetypes) api.putNotetype(n);
    for (const c of b.configs) api.putConfig(c);
    for (const d of b.decks) api.putDeck(d);
    for (const n of b.notes) api.putNote(n);
    for (const c of b.cards) api.putCard(c);
    for (const r of b.revlog) api.putRevlog(r);
    for (const e of b.events ?? []) api.putEvent(e);
  });
  if (replace) target.saveSettings(b.settings);

  let media = 0;
  for (const item of mediaPlan) {
    const bin = atob(item.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await target.putMedia(item.name, new Blob([bytes], { type: item.mime }));
    media++;
  }

  await target.flush();
  if (replace) await col.replaceWith(target);

  return {
    format: 'Backup (.json)',
    notesAdded: b.notes.length,
    notesUpdated: 0,
    cards: b.cards.length,
    decks: b.decks.length,
    revlog: b.revlog.length,
    media,
    skipped: log.entries,
    skippedTotal: log.total,
    partial: log.partial,
    notices: [],
  };
}
