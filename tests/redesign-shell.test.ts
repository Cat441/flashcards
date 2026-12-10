/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { h, render } from 'preact';
import { NavBar } from '../src/ui/components';
import { useAddCardSheet } from '../src/ui/state';

// Redesign PR 1 (shell): design tokens, solid tab bar, navbar behaviour,
// desktop sidebar, in-flow storage note, motion. Source-level pins plus a
// live render test for the NavBar scroll behaviour, which CSS alone cannot
// prove.
// Note: this file runs under jsdom, where import.meta.url is not a file:
// URL, so source files are read relative to the project root instead.
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const css = read('src/styles.css');
const app = read('src/ui/App.tsx');
const components = read('src/ui/components.tsx');
const decks = read('src/ui/DeckList.tsx');

// Preact schedules effects on requestAnimationFrame; a plain microtask tick
// is not enough for them to flush in jsdom.
const tick = () => new Promise<void>((r) => setTimeout(r, 50));

function setScrollY(y: number) {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
  window.dispatchEvent(new window.Event('scroll'));
}

// jsdom reports scrollHeight 0 for an empty document, which the NavBar
// reads as "page cannot scroll". Set the page geometry explicitly so each
// rendered test controls whether the page is scrollable.
function setPageHeight(scrollHeight: number, innerHeight = 844) {
  Object.defineProperty(document.documentElement, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
}

describe('redesign shell tokens', () => {
  it('uses the spec accent and surface tokens', () => {
    expect(css).toContain('--accent: #4b49c8;');
    expect(css).toContain('--accent: #8b89ff;');
    expect(css).toContain('--accent-bright: #5856d6;');
    expect(css).toContain('--accent-bright: #6c6af0;');
    expect(css).toContain('--accent-tint: #ececff;');
    expect(css).toContain('--tabbar: rgba(249, 249, 251, .97);');
    expect(css).toContain('--tabbar: rgba(24, 24, 27, .97);');
    expect(css).toContain('--navbar: rgba(242, 242, 247, .86);');
    expect(css).toContain('--navbar: rgba(10, 10, 12, .84);');
    expect(css).toContain('--shadow-card: 0 1px 2px rgba(16, 16, 40, .05), 0 10px 30px rgba(16, 16, 40, .06);');
    expect(css).toContain('--shadow-card: 0 1px 2px rgba(0, 0, 0, .4);');
    expect(css).toContain('--radius: 24px;');
  });

  it('drops the old accent values', () => {
    expect(css).not.toContain('--accent: #2563eb;');
    expect(css).not.toContain('--accent: #4d8dff;');
    expect(css).not.toContain('--radius: 12px;');
  });
});

describe('redesign shell tab bar', () => {
  it('has four tabs, no Add tab, and a due badge with a tap pop', () => {
    expect(app).toContain("{ path: '', icon: 'decks', label: 'Decks' }");
    expect(app).toContain("{ path: 'browse', icon: 'browse', label: 'Browse' }");
    expect(app).toContain("{ path: 'stats', icon: 'stats', label: 'Stats' }");
    expect(app).toContain("{ path: 'settings', icon: 'settings', label: 'Settings' }");
    expect(app).not.toContain("icon: 'add'");
    expect(app).toContain('tab-badge');
    expect(app).toContain("classList.add('pop')");
  });

  it('gives the tab bar a solid background, blur and hairline (#109)', () => {
    expect(css).toContain('background: var(--tabbar);');
    expect(css).toContain('backdrop-filter: blur(30px) saturate(190%);');
    expect(css).toContain('box-shadow: 0 -1px 0 var(--sep);');
    expect(css).toContain('padding: 6px 14px calc(21px + var(--safe-bottom));');
    expect(css).toContain('@keyframes tab-pop');
  });
});

describe('redesign shell navbar', () => {
  it('fades the title in once the page scrolls past 36px', () => {
    expect(components).toContain('window.scrollY > 36');
    expect(components).toContain('document.documentElement.scrollHeight');
    expect(components).toContain('window.innerHeight + 36');
    expect(components).toContain('ResizeObserver');
    expect(components).toContain("'resize'");
    expect(components).toContain("' scrolled'");
    expect(css).toContain('.screen > .navbar.scrolled');
    expect(css).toContain('background: var(--navbar);');
  });

  it('puts Add in the navbar instead of the tab bar', () => {
    expect(components).toContain('class="nav-add"');
    expect(components).toContain('aria-label="Add card"');
    expect(components).toContain('New card');
    expect(css).toContain('.nav-add {');
  });
});

describe('redesign shell desktop sidebar', () => {
  it('renders a sidebar with sections, deck rows and a sync card', () => {
    expect(app).toContain('class="sidebar"');
    expect(app).toContain('side-brand');
    expect(app).toContain('side-search');
    expect(app).toContain('⌘K');
    expect(app).toContain('side-item');
    expect(app).toContain('side-deck');
    expect(app).toContain('Your decks');
    expect(app).toContain('sync-card');
  });

  it('switches to the desktop shell at 760px via a container query', () => {
    expect(css).toContain('@container (min-width: 760px)');
    expect(css).toContain('width: 266px;');
    expect(css).toContain('.tabbar { display: none; }');
    expect(css).toContain('min-height: 66px;');
    expect(css).toContain('padding: 26px 38px 44px;');
  });
});

describe('redesign shell motion', () => {
  it('fades screens in, shrinks buttons on tap, and honours reduced motion', () => {
    expect(css).toContain('@keyframes screen-in');
    expect(css).toContain('animation: screen-in .38s ease;');
    expect(css).toContain('transform: scale(.97);');
    expect(css).toContain('outline: 3px solid color-mix(in srgb, var(--accent) 55%, transparent);');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('animation-duration: .01ms !important;');
  });

  it('screen-in carries no fill mode, so sheets are not trapped under the tab bar', () => {
    // #131: the fill-both animation left a computed transform
    // (matrix(1,0,0,1,0,0), not none) on .screen, making it a stacking
    // context: the fixed backdrop of the New deck prompt sheet was
    // trapped inside it and the phone tab bar painted over the sheet's
    // Create deck button at 390px. With no fill mode the animation ends
    // at the natural state and the sheet paints above the tab bar.
    // Same class as the push-in fix in PR #122.
    const rule = css.match(/\.screen \{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('animation: screen-in');
    expect(rule).not.toContain('both');
    expect(rule).not.toContain('forwards');
    expect(rule).not.toContain('backwards');
  });
});

describe('NavBar (rendered)', () => {
  it('shows the nav-add by default and hides the title until scrolled', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    setPageHeight(2000);
    setScrollY(0);
    render(h(NavBar, { title: 'Decks' }), root);
    await tick();
    const header = root.querySelector('header')!;
    expect(header.className).toBe('navbar');
    const add = root.querySelector('.nav-add') as HTMLButtonElement;
    expect(add.getAttribute('aria-label')).toBe('Add card');
    expect(add.textContent).toContain('New card');

    setScrollY(100);
    await tick();
    expect(header.className).toBe('navbar scrolled');
    setScrollY(0);
    await tick();
    expect(header.className).toBe('navbar');

    render(null, root);
    root.remove();
  });

  it('shows the title on a page that cannot scroll (#119 review blocker)', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    // The reviewer's exact measurement: scrollHeight == innerHeight == 844.
    setPageHeight(844, 844);
    setScrollY(0);
    render(h(NavBar, { title: 'Note Types' }), root);
    await tick();
    const header = root.querySelector('header')!;
    expect(header.className).toBe('navbar scrolled');

    // Becoming scrollable again (e.g. content loading in) re-hides it.
    setPageHeight(2000, 844);
    window.dispatchEvent(new window.Event('resize'));
    await tick();
    expect(header.className).toBe('navbar');

    render(null, root);
    root.remove();
  });

  it('treats a few pixels of settling overshoot as unscrolled (854 vs 844)', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    // A real render reads scrollHeight 854 for the first ~400ms before it
    // settles to 844; the page can never scroll past 36px either way.
    setPageHeight(854, 844);
    setScrollY(0);
    render(h(NavBar, { title: 'Note Types' }), root);
    await tick();
    expect(root.querySelector('header')!.className).toBe('navbar scrolled');

    render(null, root);
    root.remove();
  });

  it('opens the Add-card sheet when the nav-add is tapped (redesign PR 4)', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    // Probe the sheet bus the App renders from: the tap must open the
    // sheet, not navigate to the full editor route.
    function Probe() {
      const [s] = useAddCardSheet();
      return h('div', { id: 'probe' }, s ? 'open' : 'closed');
    }
    location.hash = '#/';
    render(
      h('div', null, h(NavBar, { title: 'Decks' }), h(Probe, null)),
      root,
    );
    await tick();
    expect(root.querySelector('#probe')?.textContent).toBe('closed');
    (root.querySelector('.nav-add') as HTMLButtonElement).click();
    await tick();
    expect(root.querySelector('#probe')?.textContent).toBe('open');
    expect(location.hash).toBe('#/');
    render(null, root);
    root.remove();
  });

  it('omits the nav-add when the screen supplies its own actions or opts out', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    render(h(NavBar, { title: 'Edit', right: h('button', null, 'Save') }), root);
    await tick();
    expect(root.querySelector('.nav-add')).toBeNull();
    expect(root.querySelector('.right')!.textContent).toBe('Save');

    render(h(NavBar, { title: 'Sign in', add: false }), root);
    await tick();
    expect(root.querySelector('.nav-add')).toBeNull();

    render(null, root);
    root.remove();
  });
});

describe('redesign shell nav-add scope', () => {
  it('omits the nav-add on secondary screens', () => {
    for (const p of [
      'src/ui/Import.tsx',
      'src/ui/Manage.tsx',
      'src/ui/CardInfo.tsx',
      'src/ui/DeckOptions.tsx',
      'src/ui/Filtered.tsx',
      'src/ui/Browse.tsx',
    ]) {
      expect(read(p)).toContain('add={false}');
    }
  });

  it('does not hijack Cmd/Ctrl+K while typing', () => {
    expect(app).toContain("t.tagName === 'INPUT'");
    expect(app).toContain("t.tagName === 'TEXTAREA'");
    expect(app).toContain('t.isContentEditable');
  });
});

describe('redesign shell storage note', () => {
  it('lives in flow below the deck list, not in the app shell', () => {
    expect(decks).toContain('class="storage-note"');
    expect(app).not.toContain('storage-note');
    expect(css).toContain('.storage-note {');
  });
});
