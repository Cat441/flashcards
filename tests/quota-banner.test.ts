/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { h, render } from 'preact';
import { DeckList } from '../src/ui/DeckList';
import { syncClient } from '../src/ui/sync';
import type { SyncStatus } from '../src/sync/client';

// Preact schedules effects on requestAnimationFrame; a plain microtask
// tick is not enough for them to flush in jsdom.
const tick = () => new Promise<void>((r) => setTimeout(r, 50));

function setSyncStatus(status: SyncStatus) {
  (syncClient as { status: SyncStatus }).status = status;
}

describe('quota note on the deck list (issue #35)', () => {
  it('shows the in-flow quota note when sync is paused for quota, and only then', async () => {
    const container = document.createElement('div');
    try {
      setSyncStatus({ state: 'quota', message: 'Sync paused — the shared free quota is used up for today.' });
      render(h(DeckList, null), container);
      await tick();
      expect(container.textContent).toContain('shared free quota is used up for today');
      expect(container.textContent).toContain('Your reviews are saved on this device and will sync tomorrow');
      // The storage note is still there, said once each, in flow.
      expect(container.textContent).toContain('Back up from Settings');

      // Fresh mount for the idle state: the hook keeps the status it
      // mounted with until the client notifies a change.
      render(null, container);
      setSyncStatus({ state: 'idle', lastSync: Date.now() });
      render(h(DeckList, null), container);
      await tick();
      expect(container.textContent).not.toContain('shared free quota is used up for today');
      expect(container.textContent).toContain('Back up from Settings');
    } finally {
      render(null, container);
      setSyncStatus({ state: 'disabled' });
    }
  });
});
