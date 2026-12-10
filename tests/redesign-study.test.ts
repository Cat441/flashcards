/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { useToast } from '../src/ui/state';
import { Study } from '../src/ui/Study';
import { col } from '../src/ui/state';
import { NT_BASIC } from '../src/core/notetypes';

// Redesign PR 3 (Study screen): spec sections 5, 10 (Study), 11 and the
// audit mapping in 12 for #110 and #111. Source-level pins plus live
// render tests against the session collection.
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const css = read('src/styles.css');
const study = read('src/ui/Study.tsx');
const cardView = read('src/ui/CardView.tsx');

// Preact schedules effects on requestAnimationFrame; a plain microtask tick
// is not enough for them to flush in jsdom.
const tick = () => new Promise<void>((r) => setTimeout(r, 50));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const T0 = new Date(2026, 9, 29, 12, 0, 0).getTime();

let root: HTMLElement;
let now = T0;
let toasts: string[] = [];

function ToastSpy() {
  const [state] = useToast();
  if (state) toasts.push(state.msg);
  return null;
}

beforeEach(async () => {
  await col.wipe();
  now = T0;
  col.clock = () => now;
  col.saveSettings({ tutorialSeen: true });
  location.hash = '#/';
  toasts = [];
  root = document.createElement('div');
  document.body.appendChild(root);
  // ToastSpy needs a live mount; attach it to the body instead.
  const spyRoot = document.createElement('div');
  spyRoot.id = 'toast-spy';
  document.body.appendChild(spyRoot);
  render(h(ToastSpy, {}), spyRoot);
});

afterEach(() => {
  render(null, root);
  root.remove();
  document.querySelector('#toast-spy')?.remove();
  document.body.querySelectorAll('.backdrop').forEach((el) => el.remove());
  document.body.querySelectorAll('.tour-bubble, .tour-spotlight, .tour-blocker').forEach((el) => el.remove());
  stubCardHeight = null;
  vi.unstubAllGlobals();
});

function seedDeck(name: string, fronts: string[]) {
  const deck = col.getOrCreateDeck(name);
  for (const f of fronts) col.addNote(NT_BASIC, [f, `back of ${f}`], [], deck.id);
  return deck;
}

function mount(deckId: number) {
  render(h(Study, { deckId }), root);
}

function pressKey(key: string) {
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function pointer(el: Element, type: string, x: number, y: number) {
  el.dispatchEvent(new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true }));
}

// jsdom has no layout, so getBoundingClientRect() reports 0 for every
// element, and CardView rebuilds its shadow .card whenever its props
// change (the reveal flips the back face's autoplay), so an own-property
// stub on one .card element is discarded on the next render. Stub the
// prototype instead: while set, every shadow .card reports the stubbed
// height; otherwise the original runs untouched. Reset in afterEach.
let stubCardHeight: number | null = null;
const origGetRect = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function (this: Element) {
  if (stubCardHeight !== null && this instanceof HTMLElement && this.classList.contains('card')) {
    const h = stubCardHeight;
    return { height: h, width: 0, x: 0, y: 0, top: 0, left: 0, bottom: h, right: 0, toJSON: () => ({}) } as DOMRect;
  }
  return origGetRect.call(this);
};

function gradeButtons() {
  return [...root.querySelectorAll('.grade-btn')] as HTMLButtonElement[];
}

function grade(name: string) {
  const btn = gradeButtons().find((b) => b.textContent?.includes(name));
  expect(btn, `grade button ${name}`).toBeDefined();
  btn!.click();
}

async function reveal() {
  const show = root.querySelector('.show-answer') as HTMLButtonElement;
  expect(show, 'Show answer button').not.toBeNull();
  show.click();
  await tick();
  await tick();
}

describe('Study screen structure', () => {
  it('has the top row, progress bar, deck name, centred card stage and bottom', () => {
    expect(study).toContain('class="study-top"');
    expect(study).toContain('class="study-done"');
    expect(study).toContain('class="study-progress"');
    expect(study).toContain('class="study-deck-name"');
    expect(study).toContain('class="card-stage"');
    expect(study).toContain('class="study-bottom"');
    expect(study).toContain('show-answer');
    expect(study).toContain('grade-row');
    expect(study).toContain('class="key-hints"');
    expect(study).toContain('Done for now');
    expect(study).toContain('Back to decks');
  });

  it('labels every count with a coloured dot (#112, study pills)', () => {
    expect(study).toContain('count-pill new');
    expect(study).toContain('count-pill learning');
    expect(study).toContain('count-pill review');
    expect(study).toContain('{counts.new} new');
    expect(study).toContain('{counts.learn} learning');
    expect(study).toContain('{counts.review} review');
    expect(css).toContain('.count-pill.new { color: var(--blue); background: var(--blue-tint); }');
    expect(css).toContain('.count-pill.learning { color: var(--orange); background: var(--orange-tint); }');
    expect(css).toContain('.count-pill.review { color: var(--green); background: var(--green-tint); }');
  });

  it('styles the card, flip, grades and finished state to the mockup', () => {
    expect(css).toContain('.study-card {');
    expect(css).toContain('max-width: 560px; height: min(460px, 100%); min-height: 330px;');
    expect(css).toContain('border-radius: 32px;');
    expect(css).toContain('.card-inner {');
    expect(css).toContain('transition: transform .62s cubic-bezier(.32,.72,0,1);');
    expect(css).toContain('.study-card.flipped .card-inner { transform: rotateY(180deg); }');
    expect(css).toContain('.grade-btn {');
    expect(css).toContain('min-height: 68px; border-radius: 19px;');
    expect(css).toContain('.grade-row { display: grid; grid-template-columns: repeat(4, 1fr);');
    expect(css).toContain('.grade-btn.again { color: var(--red); background: var(--red-tint); }');
    expect(css).toContain('.grade-btn.hard { color: var(--orange); background: var(--orange-tint); }');
    expect(css).toContain('.grade-btn.good { color: var(--green); background: var(--green-tint); }');
    expect(css).toContain('.grade-btn.easy { color: var(--teal); background: var(--teal-tint); }');
    expect(css).toContain('.study-progress { height: 5px;');
    expect(css).toContain('.finished .done-ring {');
    expect(css).toContain('width: 92px; height: 92px;');
    expect(css).toContain('.finished h3 { font-size: 30px;');
    expect(css).toContain('.study-card { max-width: 640px; height: min(480px, 100%);');
    expect(css).toContain('.key-hints { display: flex;');
  });

  it('keeps the highlight rule: focus rings only on real controls', () => {
    expect(css).toContain('.study :focus:not(:focus-visible) { outline: none; }');
    expect(css).toContain('.study, .study * { -webkit-tap-highlight-color: transparent; }');
    expect(css).toContain('.study-card:focus-visible');
    // No tabindex on the non-interactive chrome: only the card itself.
    const tabIndexes = [...study.matchAll(/tabIndex=\{0\}/g)].length;
    expect(tabIndexes).toBe(1);
  });

  it('the vertical-swipe guard measures the shadow .card content, not the host scrollHeight', () => {
    // The face is overflow:hidden with a flex-constrained child, so its
    // scrollHeight always equals its clientHeight and a guard measured on
    // it would be dead; the real scroller is the .card-host inside it.
    // The host's own scrollHeight is not trusted either: the shadow .card
    // carries min-height:100% plus 62px of vertical padding, so with
    // content-box sizing the host always reported 62px of phantom scroll
    // and a guard on the host alone was true for every card. The guard
    // measures the shadow .card's height minus its own vertical padding
    // against the host's height, and falls back to the host metrics only
    // when there is no shadow card to measure.
    expect(study).toContain("face?.querySelector('.card-host')");
    expect(study).toContain("host.shadowRoot?.querySelector('.card')");
    expect(study).toContain('getBoundingClientRect().height');
    expect(study).toContain('host.scrollHeight > host.clientHeight');
    expect(study).toContain('function hostIsScrollable');
    expect(study).toContain('hostIsScrollable(host)');
    expect(study).not.toContain('face.scrollHeight');
    // The phantom scroll is also removed at the source: the shadow .card
    // is border-box, so min-height:100% fills the host exactly instead of
    // overflowing by its padding. Without this a touch drag on a short
    // card is captured as a scroll and the grade never fires, whatever
    // the guard measures.
    expect(cardView).toContain('box-sizing: border-box');
    // The host is the touch target, so its touch-action decides whether
    // a touch drag reaches pointerup or is claimed as a scroll: a
    // scrollable host gets pan-y, a short one gets none, kept right by
    // a ResizeObserver when the content grows after render.
    expect(study).toContain('host.style.touchAction');
    expect(study).toContain("hostIsScrollable(host) ? 'pan-y' : 'none'");
    expect(study).toContain('ResizeObserver');
  });

  it('swipe tags reflect the configured swipe actions, only after the reveal', () => {
    // Before the reveal a swipe only reveals, and a non-grade action has
    // no tag, so the tags are rendered only when the swipe would grade.
    expect(study).toContain('RATING_VALUE[col.settings.swipe.left]');
    expect(study).toContain('RATING_VALUE[col.settings.swipe.right]');
    expect(study).toContain('showAnswer && leftSwipeRating !== undefined');
    expect(study).toContain('showAnswer && rightSwipeRating !== undefined');
    expect(study).not.toContain('class="swipe-tag again"');
    expect(study).not.toContain('class="swipe-tag good"');
    expect(css).toContain('.swipe-tag.left { left: 22px;');
    expect(css).toContain('.swipe-tag.right { right: 22px;');
    expect(css).toContain('.swipe-tag.hard { color: var(--orange); background: var(--orange-tint); }');
    expect(css).toContain('.swipe-tag.easy { color: var(--teal); background: var(--teal-tint); }');
  });

  it('grades from real scheduler intervals, never hard-coded ones', () => {
    expect(study).toContain('formatInterval(previews[r].secs)');
    expect(study).not.toContain('<10 min');
    expect(study).not.toContain('10 min</small>');
    expect(study).not.toContain('4 days');
  });
});

describe('Study screen behaviour', () => {
  it('shows labelled count pills and a progress bar', async () => {
    const deck = seedDeck('Counts', ['q1', 'q2']);
    mount(deck.id);
    await tick();
    await tick();
    const pills = root.querySelector('.study-counts')?.textContent ?? '';
    expect(pills).toContain('2 new');
    expect(pills).toContain('0 learning');
    expect(pills).toContain('0 review');
    expect(root.querySelector('.study-deck-name')?.textContent).toBe('Counts');
    expect((root.querySelector('.study-progress i') as HTMLElement).style.width).toBe('0%');
  });

  it('flips on Show answer, then shows four grades with real intervals', async () => {
    const deck = seedDeck('Flip', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    expect(root.querySelector('.study-card')?.classList.contains('flipped')).toBe(false);
    await reveal();
    expect(root.querySelector('.study-card')?.classList.contains('flipped')).toBe(true);
    expect(gradeButtons().length).toBe(4);
    expect(gradeButtons().map((b) => b.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Again'), expect.stringContaining('Good')]),
    );
    // Intervals come from the scheduler, so each grade shows a time.
    for (const b of gradeButtons()) expect(b.querySelector('small')).not.toBeNull();
  });

  it('flips on Space and Enter, and Space never grades after the reveal', async () => {
    const deck = seedDeck('Keys', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    pressKey(' ');
    await tick();
    await tick();
    expect(root.querySelector('.study-card')?.classList.contains('flipped')).toBe(true);
    expect(gradeButtons().length).toBe(4);
    // Space on the back face must not grade Good: the card stays put.
    pressKey(' ');
    await tick();
    await tick();
    expect(gradeButtons().length).toBe(4);
    expect(root.querySelector('.finished')).toBeNull();
  });

  it('grades with 1-4 only after the reveal', async () => {
    const deck = seedDeck('Grades', ['q1', 'q2']);
    mount(deck.id);
    await tick();
    await tick();
    pressKey('3');
    await tick();
    // Still on the first card: 3 does nothing before the reveal.
    expect(root.querySelector('.show-answer')).not.toBeNull();
    await reveal();
    pressKey('3');
    await tick();
    await tick();
    // Good on a new card moves it to the first learning step (1m, inside
    // the learn-ahead window), so it is back in the queue as learning:
    // 1 answered of 1 + 2 remaining.
    expect(root.querySelector('.show-answer')).not.toBeNull();
    const pills = root.querySelector('.study-counts')?.textContent ?? '';
    expect(pills).toContain('1 new');
    expect(pills).toContain('1 learning');
    expect((root.querySelector('.study-progress i') as HTMLElement).style.width).toBe('33%');
  });

  it('flips on a tap on the card', async () => {
    const deck = seedDeck('Tap', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    const cardEl = root.querySelector('.study-card') as HTMLElement;
    pointer(cardEl, 'pointerdown', 200, 200);
    pointer(cardEl, 'pointerup', 200, 200);
    await tick();
    await tick();
    expect(cardEl.classList.contains('flipped')).toBe(true);
  });

  it('follows a horizontal drag, springs back under the threshold, grades past it', async () => {
    // Learn-ahead is off by default (redesign PR 4, #110); this test
    // expects the 10m learning card to come straight back, so it opts in.
    col.saveSettings({ learnAheadMins: 20 });
    const deck = seedDeck('Swipe', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    await reveal();
    const cardEl = root.querySelector('.study-card') as HTMLElement;
    // Short drag: follows, then springs back; no grade.
    pointer(cardEl, 'pointerdown', 200, 200);
    pointer(cardEl, 'pointermove', 250, 200);
    await tick();
    expect(cardEl.style.transform).toContain('translateX(50px)');
    expect((root.querySelector('.swipe-tag.good') as HTMLElement).style.opacity).not.toBe('0');
    pointer(cardEl, 'pointerup', 250, 200);
    await tick();
    await tick();
    expect(cardEl.style.transform).toBe('');
    expect(gradeButtons().length).toBe(4);
    // Long drag right: Good, with the fly-right exit. A new card's first
    // Good moves it to the 10m learning step, so it comes straight back.
    pointer(cardEl, 'pointerdown', 200, 200);
    pointer(cardEl, 'pointermove', 350, 200);
    await tick();
    pointer(cardEl, 'pointerup', 350, 200);
    await tick();
    expect(cardEl.classList.contains('fly-right')).toBe(true);
    await wait(400);
    await tick();
    await tick();
    expect(root.querySelector('.show-answer')).not.toBeNull();
    expect(root.querySelector('.finished')).toBeNull();
    // Second Good graduates it: now the deck is done.
    await reveal();
    pointer(cardEl, 'pointerdown', 200, 200);
    pointer(cardEl, 'pointermove', 350, 200);
    pointer(cardEl, 'pointerup', 350, 200);
    await wait(400);
    await tick();
    await tick();
    expect(root.querySelector('.finished')).not.toBeNull();
    expect(root.querySelector('.finished')?.textContent).toContain('Done for now');
  });

  it('a vertical drag on a scrollable long card scrolls instead of grading', async () => {
    const deck = col.getOrCreateDeck('Long');
    const longBack = Array.from({ length: 40 }, (_, i) => `answer line ${i + 1}`).join('<br>');
    col.addNote(NT_BASIC, ['q1', longBack], [], deck.id);
    mount(deck.id);
    await tick();
    await tick();
    // jsdom has no layout, so the metrics are stubbed to the values
    // measured in a real browser at 390px on a 40-line card: the host is
    // 1206/392 and the shadow .card is 1206 high, i.e. 1144 of content
    // once its 62px of vertical padding is removed. Stub before the
    // reveal: the touch-action effect runs when the face flips.
    const host = root.querySelector('.back-face .card-host') as HTMLElement;
    expect(host).not.toBeNull();
    Object.defineProperty(host, 'scrollHeight', { value: 1206, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: 392, configurable: true });
    const shadowCard = host.shadowRoot?.querySelector('.card') as HTMLElement;
    expect(shadowCard).not.toBeNull();
    stubCardHeight = 1206;
    await reveal();
    // A scrollable host keeps pan-y, so a touch drag scrolls it instead
    // of reaching the gesture handlers.
    expect(host.style.touchAction).toBe('pan-y');
    const cardEl = root.querySelector('.study-card') as HTMLElement;
    // Vertical drag up: the default up swipe is Easy, which would grade
    // if the guard measured the face instead of the host.
    pointer(cardEl, 'pointerdown', 200, 300);
    pointer(cardEl, 'pointermove', 200, 180);
    pointer(cardEl, 'pointerup', 200, 180);
    await tick();
    await tick();
    // Still on the answer side of the same card: no grade landed, no
    // revlog row written.
    expect(gradeButtons().length).toBe(4);
    expect(root.querySelector('.finished')).toBeNull();
    expect((root.querySelector('.study-progress i') as HTMLElement).style.width).toBe('0%');
  });

  it('a vertical drag on a short card still grades (up is Easy by default)', async () => {
    col.saveSettings({ learnAheadMins: 0 });
    const deck = seedDeck('Short', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    // jsdom has no layout, so the metrics are stubbed to the pre-fix
    // values measured in a real browser at 390px on a 1-line card: the
    // host reported 454/392 and the shadow .card is 454 high — but 62px
    // of that is the card's own padding, so the real content is 392,
    // exactly the host height, and the card does not scroll. A guard on
    // the host's scrollHeight alone would read 454 > 392 and refuse to
    // grade. (With the border-box fix the live host now reports 392/392;
    // the stubbed 454 keeps the test proving the guard measures content,
    // not the host.) Stub before the reveal: the touch-action effect runs
    // when the face flips.
    const host = root.querySelector('.back-face .card-host') as HTMLElement;
    expect(host).not.toBeNull();
    Object.defineProperty(host, 'scrollHeight', { value: 454, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: 392, configurable: true });
    const shadowCard = host.shadowRoot?.querySelector('.card') as HTMLElement;
    expect(shadowCard).not.toBeNull();
    stubCardHeight = 454;
    await reveal();
    // A short host gets touch-action none, so a touch drag reaches the
    // gesture handlers instead of being claimed as a scroll.
    expect(host.style.touchAction).toBe('none');
    const cardEl = root.querySelector('.study-card') as HTMLElement;
    pointer(cardEl, 'pointerdown', 200, 300);
    pointer(cardEl, 'pointermove', 200, 180);
    pointer(cardEl, 'pointerup', 200, 180);
    await tick();
    await tick();
    // Easy graduates the only card with learn-ahead off: finished state.
    expect(root.querySelector('.finished')).not.toBeNull();
  });

  it('swipe tags name the remapped grade and stay hidden before the reveal', async () => {
    col.saveSettings({ swipe: { left: 'hard', right: 'easy', up: 'easy', down: 'hard' } });
    const deck = seedDeck('Remap', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    // Before the reveal a swipe only reveals: no tag at all.
    expect(root.querySelector('.swipe-tag')).toBeNull();
    await reveal();
    const leftTag = root.querySelector('.swipe-tag.left') as HTMLElement;
    const rightTag = root.querySelector('.swipe-tag.right') as HTMLElement;
    expect(leftTag.textContent).toBe('Hard');
    expect(leftTag.classList.contains('hard')).toBe(true);
    expect(rightTag.textContent).toBe('Easy');
    expect(rightTag.classList.contains('easy')).toBe(true);
  });

  it('swiping left grades Again and the card comes back this session', async () => {
    // Learn-ahead is off by default (redesign PR 4, #110); Again requeues
    // as Learning, and only learn-ahead brings it straight back.
    col.saveSettings({ learnAheadMins: 20 });
    const deck = seedDeck('Again', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    await reveal();
    const cardEl = root.querySelector('.study-card') as HTMLElement;
    pointer(cardEl, 'pointerdown', 200, 200);
    pointer(cardEl, 'pointermove', 50, 200);
    pointer(cardEl, 'pointerup', 50, 200);
    await wait(400);
    await tick();
    await tick();
    expect(toasts).toContain("You'll see that one again this session");
    // The card is back on its front: Again requeued it as Learning.
    expect(root.querySelector('.show-answer')).not.toBeNull();
    expect(root.querySelector('.finished')).toBeNull();
  });

  it('shows the finished state with stats and the next review time (#110)', async () => {
    // The first Good puts the card on the 10m learning step; learn-ahead
    // (off by default since redesign PR 4) brings it back for the
    // graduating Good.
    col.saveSettings({ learnAheadMins: 20 });
    const deck = seedDeck('Done', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    // A new card takes two Goods to graduate (learning steps 1m, 10m).
    await reveal();
    grade('Good');
    await tick();
    await tick();
    expect(root.querySelector('.show-answer')).not.toBeNull();
    await reveal();
    grade('Good');
    await tick();
    await tick();
    const fin = root.querySelector('.finished') as HTMLElement;
    expect(fin).not.toBeNull();
    expect(fin.textContent).toContain('Done for now');
    expect(fin.textContent).toContain('Nothing else is due in Done.');
    expect(fin.textContent).toContain('Your next review is in');
    expect(fin.textContent).toContain('reviewed');
    expect(fin.textContent).toContain('recalled');
    expect(fin.textContent).toContain('time');
    const stats = [...fin.querySelectorAll('.fin-stats b')].map((b) => b.textContent);
    expect(stats[0]).toBe('2');
    expect(stats[1]).toBe('100%');
    expect(stats[2]).toMatch(/^\d+:\d\d$/);
    expect(fin.querySelector('.primary-btn')?.textContent).toContain('Back to decks');
  });

  it('shows the wait state with the next learning card time, not a bare done', async () => {
    col.saveSettings({ learnAheadMins: 0 });
    const deck = seedDeck('Wait', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    await reveal();
    grade('Again');
    await tick();
    await tick();
    const fin = root.querySelector('.finished') as HTMLElement;
    expect(fin).not.toBeNull();
    expect(fin.textContent).toContain('Done for now');
    expect(fin.textContent).toContain('Your next review is in 1m');
  });

  it('undo restores the exact snapshot, including recalled', async () => {
    // Learn ahead off, so a Hard grade ends the session instead of
    // requeueing the card inside the learn-ahead window.
    col.saveSettings({ learnAheadMins: 0 });
    const deck = seedDeck('Undo', ['q1']);
    mount(deck.id);
    await tick();
    await tick();
    await reveal();
    grade('Good');
    await tick();
    await tick();
    expect(root.querySelector('.finished')).not.toBeNull();
    const undoBtn = root.querySelector('[aria-label="Undo last grade"]') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(false);
    undoBtn.click();
    await tick();
    await tick();
    // The card is back, ungraded; grading it Hard leaves recalled at 0%.
    expect(root.querySelector('.show-answer')).not.toBeNull();
    await reveal();
    grade('Hard');
    await tick();
    await tick();
    const fin = root.querySelector('.finished') as HTMLElement;
    const stats = [...fin.querySelectorAll('.fin-stats b')].map((b) => b.textContent);
    expect(stats[0]).toBe('1');
    expect(stats[1]).toBe('0%');
  });
});

describe('Listen button', () => {
  it('shows on a Spanish deck and speaks with es-ES at 0.92', async () => {
    const speak = vi.fn();
    const cancel = vi.fn();
    class FakeUtterance {
      text: string;
      lang = '';
      rate = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal('speechSynthesis', { speak, cancel, getVoices: () => [] });
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
    const deck = seedDeck('Spanish', ['Buenos días']);
    mount(deck.id);
    await tick();
    await tick();
    const btn = root.querySelector('.listen-btn') as HTMLButtonElement;
    expect(btn).not.toBeNull();
    btn.click();
    await tick();
    expect(speak).toHaveBeenCalledTimes(1);
    const u = speak.mock.calls[0][0] as FakeUtterance;
    expect(u.text).toBe('Buenos días');
    expect(u.lang).toBe('es-ES');
    expect(u.rate).toBe(0.92);
  });

  it('shows for recorded audio on a non-Spanish deck, and hides otherwise', async () => {
    const deck = seedDeck('Sounds', ['Front? [sound:word.mp3]']);
    mount(deck.id);
    await tick();
    await tick();
    expect(root.querySelector('.listen-btn')).not.toBeNull();
    const plain = seedDeck('Plain', ['Just text']);
    render(null, root);
    mount(plain.id);
    await tick();
    await tick();
    expect(root.querySelector('.listen-btn')).toBeNull();
  });

  it('never renders a native audio player on a study card', async () => {
    const deck = seedDeck('Sounds', ['Front? [sound:word.mp3]']);
    mount(deck.id);
    await tick();
    await tick();
    const hosts = root.querySelectorAll('.card-host');
    expect(hosts.length).toBe(2);
    for (const host of hosts) {
      const audio = (host as HTMLElement).shadowRoot?.querySelector('audio');
      expect(audio).not.toBeNull();
      expect(audio!.hasAttribute('controls')).toBe(false);
    }
  });

  it('autoplays the spoken word when the Settings switch is on', async () => {
    const speak = vi.fn();
    class FakeUtterance {
      text: string;
      lang = '';
      rate = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal('speechSynthesis', { speak, cancel: vi.fn(), getVoices: () => [] });
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
    col.saveSettings({ autoplayAudio: true });
    const deck = seedDeck('Spanish', ['Hola']);
    mount(deck.id);
    await tick();
    await wait(600);
    expect(speak).toHaveBeenCalledTimes(1);
    expect((speak.mock.calls[0][0] as FakeUtterance).text).toBe('Hola');
  });

  it('does not autoplay when the Settings switch is off', async () => {
    const speak = vi.fn();
    class FakeUtterance {
      text: string;
      lang = '';
      rate = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal('speechSynthesis', { speak, cancel: vi.fn(), getVoices: () => [] });
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
    const deck = seedDeck('Spanish', ['Hola']);
    mount(deck.id);
    await tick();
    await wait(600);
    expect(speak).not.toHaveBeenCalled();
  });
});
