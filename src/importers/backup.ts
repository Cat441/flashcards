// Full-collection backup as JSON (notes, cards, review history, decks, presets, note types, settings).
import type { Collection } from '../core/collection';
import type { Card, Deck, DeckConfig, Note, Notetype, Revlog, Settings } from '../core/types';
import { formatBytes } from '../core/storage';
import { IMPORT_LIMITS, ImportLimitError, SkipLog, unsafeMediaNameReason, type ImportLimits } from './limits';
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
  media?: { name: string; type: string; base64: string }[];
}

export async function makeBackup(col: Collection, opts: { deckIds?: Set<number>; media?: boolean } = {}): Promise<Backup> {
  const deckIds = opts.deckIds;
  const cards = [...col.cards.values()].filter((c) => !deckIds || deckIds.has(c.odid ?? c.deckId) || deckIds.has(c.deckId));
  const noteIds = new Set(cards.map((c) => c.noteId));
  const notes = [...col.notes.values()].filter((n) => noteIds.has(n.id));
  const ntIds = new Set(notes.map((n) => n.notetypeId));
  const cardIds = new Set(cards.map((c) => c.id));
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
 * Restores a backup. With `replace`, the current collection is wiped first; otherwise records are
 * merged (same ids overwrite). Record counts and media are capped like any
 * other import; unsafe media names are skipped and reported instead of
 * being stored.
 */
export async function restoreBackup(
  col: Collection,
  b: Backup,
  replace: boolean,
  limits: Partial<ImportLimits> = {},
): Promise<ImportResult> {
  const lim: ImportLimits = { ...IMPORT_LIMITS, ...limits };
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
  if (replace) await col.wipe();
  col.bulk('Restore', (api) => {
    for (const n of b.notetypes) api.putNotetype(n);
    for (const c of b.configs) api.putConfig(c);
    for (const d of b.decks) api.putDeck(d);
    for (const n of b.notes) api.putNote(n);
    for (const c of b.cards) api.putCard(c);
    for (const r of b.revlog) api.putRevlog(r);
  });
  if (replace) col.saveSettings(b.settings);
  let media = 0;
  let totalMediaBytes = 0;
  for (const m of b.media ?? []) {
    const unsafe = unsafeMediaNameReason(m.name);
    if (unsafe) {
      log.add('media', m.name, `skipped: ${unsafe}`);
      continue;
    }
    // Base64 is ~4/3 the size of the bytes it carries.
    const size = Math.floor(m.base64.length * 0.75);
    if (size > lim.maxMediaFileBytes) {
      log.add('media', m.name, `skipped: ${formatBytes(size)} is over the ${formatBytes(lim.maxMediaFileBytes)} per-file media limit`);
      continue;
    }
    if (totalMediaBytes + size > lim.maxMediaTotalBytes) {
      log.add('media', m.name, `skipped: total media size is over the ${formatBytes(lim.maxMediaTotalBytes)} limit`);
      continue;
    }
    const bin = atob(m.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await col.putMedia(m.name, new Blob([bytes], { type: m.type }));
    totalMediaBytes += size;
    media++;
  }
  await col.flush();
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
