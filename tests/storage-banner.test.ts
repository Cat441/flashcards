/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { h, render } from 'preact';
import { App } from '../src/ui/App';
import { col, navigate, refreshStorageStatus } from '../src/ui/state';
import { NT_BASIC } from '../src/core/notetypes';

// Preact schedules effects on requestAnimationFrame; a plain microtask
// tick is not enough for them to flush in jsdom.
const tick = () => new Promise<void>((r) => setTimeout(r, 50));

describe('storage banner placement (#107)', () => {
  let container: HTMLElement;

  beforeEach(async () => {
    // App reads matchMedia in an effect; jsdom does not implement it.
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    await col.wipe();
    // No navigator.storage in jsdom, so storage is not persistent and
    // the warning condition holds.
    await refreshStorageStatus();
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    history.replaceState(null, '', '#/');
  });

  it('shows the banner in normal flow on the Decks screen', async () => {
    history.replaceState(null, '', '#/');
    render(h(App, {}), container);
    await tick();
    await tick();
    expect(container.querySelector('.storage-banner')).not.toBeNull();
  });

  it('does not show the banner on the study screen, so the navbar stays visible', async () => {
    // Regression test for #107: the study screen is `position: fixed;
    // inset: 0`, so a banner rendered above it painted over its navbar
    // (Done, counts, undo) until dismissed. jsdom does no layout, so
    // this pins the structure that makes the overlap impossible: the
    // banner is only rendered on the Decks screen.
    const deck = col.getOrCreateDeck('Banner Test');
    col.addNote(NT_BASIC, ['hola', 'hello'], [], deck.id);
    col.saveSettings({ tutorialSeen: true });
    history.replaceState(null, '', '#/');
    render(h(App, {}), container);
    await tick();
    await tick();
    expect(container.querySelector('.storage-banner')).not.toBeNull();

    navigate(`study/${deck.id}`);
    await tick();
    await tick();
    expect(container.querySelector('.storage-banner')).toBeNull();
    const navbar = container.querySelector('.study .navbar');
    expect(navbar).not.toBeNull();
    expect(navbar!.textContent).toContain('Done');
    const counts = navbar!.querySelectorAll('.study-counts span');
    expect(counts.length).toBe(3);
    expect(navbar!.querySelector('button[aria-label="Undo"]')).not.toBeNull();
    expect(navbar!.querySelector('button[aria-label="More actions"]')).not.toBeNull();
  });
});
