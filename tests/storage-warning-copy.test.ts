import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Issue #108: the storage warning was said three times in different words
// (the top banner, the Settings Sync row, the Settings Storage row). It is
// now said once, in plain words, in the banner; the Settings rows keep only
// the facts that are not the warning (local-only sync state, storage usage).
// These tests pin the copy so a future edit cannot silently re-add a repeat.
const app = readFileSync(new URL('../src/ui/App.tsx', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../src/ui/Settings.tsx', import.meta.url), 'utf8');

function count(src: string, phrase: string): number {
  return src.split(phrase).length - 1;
}

describe('storage warning copy (#108)', () => {
  it('says the warning once, in plain words, in the banner', () => {
    expect(count(app, 'Your cards live in this browser. Back up now and then.')).toBe(1);
    expect(count(settings, 'Your cards live in this browser. Back up now and then.')).toBe(0);
  });

  it('keeps the iPhone storage guide link in the banner', () => {
    expect(app).toContain('docs/ios-storage.md');
    expect(app).toContain('iPhone storage guide');
  });

  it('drops the repeated warning wording from the banner and Settings', () => {
    for (const src of [app, settings]) {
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
