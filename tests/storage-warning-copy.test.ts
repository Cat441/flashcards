import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Issue #108: the storage warning was said three times in different words
// (the top banner, the Settings Sync row, the Settings Storage row). It is
// now said once, in plain words, in the in-flow note below the deck list
// (redesign PR 1); the Settings rows keep only the facts that are not the
// warning (local-only sync state, storage usage). The old overlay banner is
// gone entirely: it covered the study navbar (#107).
// These tests pin the copy so a future edit cannot silently re-add a repeat.
const app = readFileSync(new URL('../src/ui/App.tsx', import.meta.url), 'utf8');
const decks = readFileSync(new URL('../src/ui/DeckList.tsx', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../src/ui/Settings.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

const NOTE =
  "Your cards are stored on this device. Back up from Settings so a cleared browser can't take them.";

function count(src: string, phrase: string): number {
  return src.split(phrase).length - 1;
}

describe('storage warning copy (#108)', () => {
  it('says the warning once, in plain words, in the in-flow note', () => {
    expect(count(decks, NOTE)).toBe(1);
    expect(count(app, NOTE)).toBe(0);
    expect(count(settings, NOTE)).toBe(0);
  });

  it('has no overlay banner left (#107)', () => {
    expect(app).not.toContain('storage-banner');
    expect(css).not.toContain('storage-banner');
    expect(app).not.toContain('role="alert"');
    // The iPhone storage guide link lived in the banner and went with it.
    expect(app).not.toContain('ios-storage.md');
  });

  it('drops the old banner copy and the repeated warning wording', () => {
    for (const src of [app, decks, settings]) {
      expect(src).not.toContain('Your cards live in this browser. Back up now and then.');
      expect(src).not.toContain('has not granted persistent storage');
      expect(src).not.toContain('Persistent storage was not granted');
      expect(src).not.toContain('may evict local data under storage pressure');
      expect(src).not.toContain('Export backups regularly');
      expect(src).not.toContain('Data lives only in this browser');
    }
  });

  it('keeps the factual Settings rows without the warning', () => {
    // Sync row: still states the local-only sync state.
    expect(settings).toContain('Served without the sync API (static hosting or local dev).');
    expect(settings).toContain('Local only');
    // Storage row: still reports usage, and the granted case still says so.
    expect(settings).toContain('Storage used');
    expect(settings).toContain('Persistent storage is granted.');
  });
});
