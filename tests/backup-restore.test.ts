import { describe, expect, it } from 'vitest';
import { Collection, DEFAULT_DECK_ID } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { NT_BASIC } from '../src/core/notetypes';
import { makeBackup, restoreBackup } from '../src/importers/backup';

describe('backup review-event preservation', () => {
  it('exports and restores review events with the collection', async () => {
    const source = new Collection(new MemoryPersistence());
    source.clock = () => 1_700_000_000_000;
    await source.load();
    const note = source.addNote(NT_BASIC, ['front', 'back'], [], DEFAULT_DECK_ID);
    const card = source.cardsOfNote(note.id)[0];
    await source.answer(card.id, 3, 900);
    const backup = await makeBackup(source);
    expect(backup.events).toHaveLength(1);

    const target = new Collection(new MemoryPersistence());
    target.clock = () => 1_700_000_100_000;
    await target.load();
    await restoreBackup(target, backup, true);
    expect(target.events.size).toBe(1);
    expect([...target.events.values()][0]).toEqual(backup.events![0]);
  });

  it('accepts older version-1 backups without an events field', async () => {
    const source = new Collection(new MemoryPersistence());
    source.clock = () => 1_700_000_000_000;
    await source.load();
    source.addNote(NT_BASIC, ['front', 'back'], [], DEFAULT_DECK_ID);
    const backup = await makeBackup(source);
    delete backup.events;

    const target = new Collection(new MemoryPersistence());
    target.clock = () => 1_700_000_100_000;
    await target.load();
    await expect(restoreBackup(target, backup, true)).resolves.toBeDefined();
    expect(target.events.size).toBe(0);
  });
});

describe('atomic JSON backup replacement', () => {
  it('keeps the existing collection when backup media is corrupt', async () => {
    const persistence = new MemoryPersistence();
    const live = new Collection(persistence);
    live.clock = () => 1_700_000_000_000;
    await live.load();
    const existing = live.addNote(NT_BASIC, ['existing', 'keep'], [], DEFAULT_DECK_ID);
    await live.flush();

    const source = new Collection(new MemoryPersistence());
    source.clock = () => 1_700_000_100_000;
    await source.load();
    source.addNote(NT_BASIC, ['replacement', 'data'], [], DEFAULT_DECK_ID);
    await source.flush();
    const backup = await makeBackup(source);
    backup.media = [{ name: 'broken.png', type: 'image/png', base64: 'not-base64' }];

    await expect(restoreBackup(live, backup, true)).rejects.toThrow('invalid base64 data');
    await expect(restoreBackup(live, backup, false)).rejects.toThrow('invalid base64 data');
    expect(live.notes.has(existing.id)).toBe(true);
    expect(live.notes.size).toBe(1);

    const reloaded = new Collection(persistence);
    await reloaded.load();
    expect(reloaded.notes.has(existing.id)).toBe(true);
  });

  it('keeps the old persisted collection when the atomic replacement transaction fails', async () => {
    class FailingReplacePersistence extends MemoryPersistence {
      override async replaceAll(puts: Parameters<MemoryPersistence['replaceAll']>[0]): Promise<void> {
        void puts;
        throw new Error('simulated atomic replace failure');
      }
    }

    const persistence = new FailingReplacePersistence();
    const live = new Collection(persistence);
    live.clock = () => 1_700_000_000_000;
    await live.load();
    const existing = live.addNote(NT_BASIC, ['existing', 'keep'], [], DEFAULT_DECK_ID);
    await live.flush();

    const source = new Collection(new MemoryPersistence());
    source.clock = () => 1_700_000_100_000;
    await source.load();
    source.addNote(NT_BASIC, ['replacement', 'data'], [], DEFAULT_DECK_ID);
    await source.flush();
    const backup = await makeBackup(source);

    await expect(restoreBackup(live, backup, true)).rejects.toThrow('simulated atomic replace failure');
    expect(live.notes.has(existing.id)).toBe(true);

    const reloaded = new Collection(persistence);
    await reloaded.load();
    expect(reloaded.notes.has(existing.id)).toBe(true);
  });

  it('replaces records and media together and survives reload', async () => {
    const persistence = new MemoryPersistence();
    const live = new Collection(persistence);
    live.clock = () => 1_700_000_000_000;
    await live.load();
    const existing = live.addNote(NT_BASIC, ['old', 'collection'], [], DEFAULT_DECK_ID);
    await live.putMedia('old.png', new Blob(['old image'], { type: 'image/png' }));
    await live.flush();

    const source = new Collection(new MemoryPersistence());
    source.clock = () => 1_700_000_100_000;
    await source.load();
    const replacement = source.addNote(NT_BASIC, ['front', 'test.png'], [], DEFAULT_DECK_ID);
    await source.putMedia('test.png', new Blob(['image bytes'], { type: 'image/png' }));
    await source.flush();
    const backup = await makeBackup(source);

    const result = await restoreBackup(live, backup, true);
    expect(result.media).toBe(1);
    expect(live.notes.has(existing.id)).toBe(false);
    expect(live.notes.has(replacement.id)).toBe(true);
    expect(live.mediaNames.has('test.png')).toBe(true);
    expect(live.mediaNames.has('old.png')).toBe(false);
    expect(await (await live.getMedia('test.png'))?.text()).toBe('image bytes');

    const reloaded = new Collection(persistence);
    await reloaded.load();
    expect(reloaded.notes.has(existing.id)).toBe(false);
    expect(reloaded.notes.has(replacement.id)).toBe(true);
    expect(reloaded.mediaNames.has('test.png')).toBe(true);
    expect(await (await reloaded.getMedia('test.png'))?.text()).toBe('image bytes');
  });
});
