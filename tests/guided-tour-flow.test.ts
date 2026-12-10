/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { useState } from 'preact/hooks';
import { GuidedTour, TOUR_STEPS } from '../src/ui/GuidedTour';
import { Study } from '../src/ui/Study';
import { col } from '../src/ui/state';
import { NT_BASIC } from '../src/core/notetypes';

// Preact schedules effects on requestAnimationFrame; a plain microtask
// tick is not enough for them to flush in jsdom.
const tick = () => new Promise<void>((r) => setTimeout(r, 50));
// CardView autoplays 50ms after its effect runs; wait past that so an
// unexpected play has time to happen (and be caught) before asserting.
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Distinct rects per tour target so spotlight/bubble geometry is exercised. */
const RECTS: Record<string, { x: number; y: number; width: number; height: number }> = {
  card: { x: 20, y: 60, width: 350, height: 500 },
  showAnswer: { x: 20, y: 770, width: 350, height: 58 },
  gradeRow: { x: 20, y: 770, width: 350, height: 58 },
  counts: { x: 150, y: 5, width: 90, height: 24 },
  headerActions: { x: 300, y: 5, width: 80, height: 40 },
};

let origRect: typeof Element.prototype.getBoundingClientRect;
let origOffsetWidth: PropertyDescriptor | undefined;
let origOffsetHeight: PropertyDescriptor | undefined;

function stubLayout() {
  origRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const t = this.getAttribute?.('data-tour');
    if (t && RECTS[t]) {
      const r = RECTS[t];
      return {
        ...r,
        top: r.y,
        left: r.x,
        right: r.x + r.width,
        bottom: r.y + r.height,
        toJSON: () => r,
      } as DOMRect;
    }
    return origRect.call(this);
  };
  // jsdom reports 0 for offset sizes; the bubble needs a size to lay out.
  origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 360 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 200 });
}

function restoreLayout() {
  Element.prototype.getBoundingClientRect = origRect;
  if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth);
  if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
}

function makeTargets() {
  const els: HTMLElement[] = [];
  for (const t of ['card', 'showAnswer', 'gradeRow', 'counts', 'headerActions']) {
    const el = document.createElement('div');
    el.setAttribute('data-tour', t);
    document.body.appendChild(el);
    els.push(el);
  }
  return els;
}

function bubble() {
  return document.querySelector('.tour-bubble') as HTMLElement;
}

function bubbleTitle() {
  return document.getElementById('tour-title')?.textContent ?? '';
}

function clickButton(label: string) {
  const btns = [...document.querySelectorAll('.tour-bubble button')];
  const btn = btns.find((b) => b.textContent?.trim().startsWith(label)) as HTMLButtonElement | undefined;
  expect(btn, `button ${label}`).toBeDefined();
  btn!.click();
}

function clickDot(i: number) {
  const dots = document.querySelectorAll('.tour-dot');
  (dots[i] as HTMLButtonElement).click();
}

function pressKey(key: string) {
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

describe('GuidedTour flow', () => {
  let targets: HTMLElement[] = [];
  let container: HTMLElement;

  beforeEach(() => {
    stubLayout();
    targets = makeTargets();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    for (const el of targets) el.remove();
    document.querySelector('.tour-bubble')?.remove();
    document.querySelector('.tour-spotlight')?.remove();
    document.querySelector('.tour-blocker')?.remove();
    restoreLayout();
  });

  function mountTour(onDone: (reason: 'finished' | 'skipped') => void) {
    function Harness() {
      const [step, setStep] = useState(0);
      return h(GuidedTour, { step, onStep: setStep, onDone });
    }
    render(h(Harness, {}), container);
  }

  it('advances and goes back with Next and Back', async () => {
    const done: string[] = [];
    mountTour((r) => done.push(r));
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[0].title);
    clickButton('Next');
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[1].title);
    clickButton('Back');
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[0].title);
    expect(done).toEqual([]);
  });

  it('keeps the dots on their own row so Next cannot overflow on a phone', async () => {
    // Regression test for #102: the controls used to be one flex row
    // (Skip + 7 dots + Back + Next, ~354px) inside ~322px of bubble content
    // on a 390px phone, so Next was clipped whenever Back was shown.
    // The dots now live in their own row and the buttons in .tour-actions,
    // so neither row can exceed the bubble width. jsdom does no layout,
    // so this pins the structure that makes the overflow impossible by
    // construction; the narrow-viewport screenshots verify the render.
    const done: string[] = [];
    mountTour((r) => done.push(r));
    await tick();
    await tick();
    clickButton('Next');
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[1].title);
    const controls = bubble().querySelector('.tour-controls');
    expect(controls).not.toBeNull();
    const dots = controls!.querySelector(':scope > .tour-dots');
    const actions = controls!.querySelector(':scope > .tour-actions');
    expect(dots).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(dots!.querySelectorAll('.tour-dot').length).toBe(TOUR_STEPS.length);
    expect(dots!.querySelector('.tour-skip, .btn')).toBeNull();
    const labels = [...actions!.querySelectorAll('button')].map((b) => b.textContent?.trim());
    expect(labels).toEqual(['Skip', 'Back', 'Next']);
    expect(done).toEqual([]);
  });

  it('jumps with the clickable dots and hides Skip on the last step', async () => {
    const done: string[] = [];
    mountTour((r) => done.push(r));
    await tick();
    await tick();
    clickDot(6);
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[6].title);
    expect(bubble()?.textContent).toContain('Start studying');
    expect(bubble()?.textContent).not.toContain('Skip');
    clickDot(2);
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[2].title);
    expect(done).toEqual([]);
  });

  it('finishes with Start studying and skips with Skip', async () => {
    const done: string[] = [];
    mountTour((r) => done.push(r));
    await tick();
    await tick();
    clickDot(6);
    await tick();
    await tick();
    clickButton('Start studying');
    await tick();
    expect(done).toEqual(['finished']);

    const done2: string[] = [];
    render(null, container);
    mountTour((r) => done2.push(r));
    await tick();
    await tick();
    clickButton('Skip');
    await tick();
    expect(done2).toEqual(['skipped']);
  });

  it('answers ArrowRight, ArrowLeft and Escape', async () => {
    const done: string[] = [];
    mountTour((r) => done.push(r));
    await tick();
    await tick();
    pressKey('ArrowRight');
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[1].title);
    pressKey('ArrowLeft');
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[0].title);
    pressKey('Escape');
    await tick();
    expect(done).toEqual(['skipped']);
  });
});

describe('Study tour integration', () => {
  let container: HTMLElement;

  beforeEach(async () => {
    stubLayout();
    container = document.createElement('div');
    document.body.appendChild(container);
    await col.wipe();
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    document.querySelector('.tour-bubble')?.remove();
    document.querySelector('.tour-spotlight')?.remove();
    document.querySelector('.tour-blocker')?.remove();
    restoreLayout();
  });

  async function makeDeckWithCard() {
    const deck = col.getOrCreateDeck('Tour Test');
    col.addNote(NT_BASIC, ['Front?', 'Back!'], [], deck.id);
    return deck;
  }

  it('auto-starts on the first study session and marks the tutorial seen on finish', async () => {
    const deck = await makeDeckWithCard();
    expect(col.settings.tutorialSeen).toBe(false);
    render(h(Study, { deckId: deck.id }), container);
    await tick();
    await tick();
    expect(bubble()).not.toBeNull();
    expect(bubbleTitle()).toBe(TOUR_STEPS[0].title);
    expect(col.settings.tutorialSeen).toBe(false);
    // Step 1 shows the question: the Show Answer button is on screen.
    expect(container.querySelector('[data-tour="showAnswer"]')).not.toBeNull();
    clickDot(6);
    await tick();
    await tick();
    clickButton('Start studying');
    await tick();
    await tick();
    expect(document.querySelector('.tour-bubble')).toBeNull();
    expect(col.settings.tutorialSeen).toBe(true);
    // The study screen is usable again: the card is back on its front.
    expect(container.querySelector('[data-tour="showAnswer"]')).not.toBeNull();
  });

  it('drives the card face: answer shown on the grading steps', async () => {
    const deck = await makeDeckWithCard();
    render(h(Study, { deckId: deck.id }), container);
    await tick();
    await tick();
    clickDot(2);
    await tick();
    await tick();
    expect(bubbleTitle()).toBe(TOUR_STEPS[2].title);
    expect(container.querySelectorAll('.grade-btn').length).toBe(4);
    clickDot(0);
    await tick();
    await tick();
    expect(container.querySelector('[data-tour="showAnswer"]')).not.toBeNull();
  });

  it('does not autoplay card audio while the tour jumps across the front/back boundary, and resumes after the tour ends', async () => {
    const deck = col.getOrCreateDeck('Tour Audio Test');
    col.addNote(NT_BASIC, ['Front? [sound:word.mp3]', 'Back!'], [], deck.id);
    // jsdom has no media playback; count play() calls instead.
    const play = vi.spyOn(window.HTMLAudioElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    try {
      render(h(Study, { deckId: deck.id }), container);
      await tick();
      await tick();
      expect(bubble()).not.toBeNull();
      // The tour auto-starts on the front: the word must not speak.
      await wait(150);
      expect(play).not.toHaveBeenCalled();
      // Each dot jump across the front/back boundary flips the card face,
      // which used to replay the word's audio on every flip.
      clickDot(2);
      await tick();
      await tick();
      await wait(150);
      expect(bubbleTitle()).toBe(TOUR_STEPS[2].title);
      clickDot(0);
      await tick();
      await tick();
      await wait(150);
      expect(bubbleTitle()).toBe(TOUR_STEPS[0].title);
      clickDot(3);
      await tick();
      await tick();
      await wait(150);
      expect(play).not.toHaveBeenCalled();
      // Finishing the tour restores normal autoplay for the real session:
      // the word plays once, on the front of the card.
      clickDot(6);
      await tick();
      await tick();
      clickButton('Start studying');
      await tick();
      await tick();
      await wait(150);
      expect(document.querySelector('.tour-bubble')).toBeNull();
      expect(play).toHaveBeenCalledTimes(1);
    } finally {
      play.mockRestore();
    }
  });

  it('does not auto-start once the tutorial was seen', async () => {
    col.saveSettings({ tutorialSeen: true });
    const deck = await makeDeckWithCard();
    render(h(Study, { deckId: deck.id }), container);
    await tick();
    await tick();
    expect(document.querySelector('.tour-bubble')).toBeNull();
  });

  it('replays on a nonce request, consumes it, and reports tour activity', async () => {
    const deck = await makeDeckWithCard();
    col.saveSettings({ tutorialSeen: true });
    const consumed: number[] = [];
    const active: boolean[] = [];
    // Models App: the nonce lives above Study, so it survives Study
    // unmounting; consuming it (setNonce(0)) is what stops a reopened
    // deck from replaying the tour on its own.
    const ctl: { toggle?: (v: boolean) => void; nonce?: () => number } = {};
    function AppHarness() {
      const [nonce, setNonce] = useState(1);
      const [show, setShow] = useState(true);
      ctl.toggle = setShow;
      ctl.nonce = () => nonce;
      return show
        ? h(Study, {
            deckId: deck.id,
            tourNonce: nonce,
            onTourConsumed: () => {
              consumed.push(1);
              setNonce(0);
            },
            onTourActiveChange: (a: boolean) => active.push(a),
          })
        : h('div', { id: 'away' }, 'away');
    }
    render(h(AppHarness, {}), container);
    await tick();
    await tick();
    expect(bubble()).not.toBeNull();
    expect(consumed).toEqual([1]);
    expect(ctl.nonce!()).toBe(0);
    expect(active).toContain(true);
    pressKey('Escape');
    await tick();
    await tick();
    expect(document.querySelector('.tour-bubble')).toBeNull();
    expect(active[active.length - 1]).toBe(false);
    // Leave the study screen and come back: the consumed nonce must not
    // start the tour again on its own.
    ctl.toggle!(false);
    await tick();
    ctl.toggle!(true);
    await tick();
    await tick();
    expect(document.querySelector('.tour-bubble')).toBeNull();
  });

  it('does not start a replay when the deck has no card, and still consumes it', async () => {
    const deck = col.getOrCreateDeck('Empty Tour Deck');
    const consumed: number[] = [];
    render(h(Study, { deckId: deck.id, tourNonce: 1, onTourConsumed: () => consumed.push(1) }), container);
    await tick();
    await tick();
    expect(document.querySelector('.tour-bubble')).toBeNull();
    expect(consumed).toEqual([1]);
  });

  it('Escape skips the tour without leaving the study screen', async () => {
    const deck = await makeDeckWithCard();
    render(h(Study, { deckId: deck.id }), container);
    await tick();
    await tick();
    expect(bubble()).not.toBeNull();
    expect(location.hash).toBe('');
    pressKey('Escape');
    await tick();
    await tick();
    expect(document.querySelector('.tour-bubble')).toBeNull();
    // Still studying: the card and its Show Answer button are on screen,
    // and the study screen's own Escape handler did not navigate home.
    expect(container.querySelector('[data-tour="showAnswer"]')).not.toBeNull();
    expect(location.hash).toBe('');
  });
});
