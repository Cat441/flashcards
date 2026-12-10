import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computeBubbleLayout, resolveTourStep, TOUR_STEPS, type TourTarget } from '../src/ui/GuidedTour';

describe('guided tour steps', () => {
  it('has the seven approved steps in order', () => {
    expect(TOUR_STEPS.map((s) => s.title)).toEqual([
      'This is your study screen',
      'Reveal the answer',
      'Grade yourself honestly',
      'The time is your next review',
      'What is left today',
      'Undo and deck options',
      'That is the whole loop',
    ]);
  });

  it('keeps the grade-yourself wording from the old welcome sheet', () => {
    const grade = TOUR_STEPS[2];
    expect(grade.body).toContain('Tap Again if you forgot it, Good if you remembered it.');
    expect(grade.body).toContain("Good is the button you'll use most.");
  });

  it('shows the question for steps 1, 2 and 7 and the answer for steps 3-6', () => {
    expect(TOUR_STEPS.map((s) => s.cardState)).toEqual([
      'front',
      'front',
      'back',
      'back',
      'back',
      'back',
      'front',
    ]);
  });

  it('points every step at a real study-screen target with a sane spotlight', () => {
    const targets: TourTarget[] = ['card', 'showAnswer', 'gradeRow', 'counts', 'headerActions'];
    for (const s of TOUR_STEPS) {
      expect(targets).toContain(s.target);
      expect(s.placement === 'above' || s.placement === 'below').toBe(true);
      expect(s.pad).toBeGreaterThan(0);
      expect(s.radius).toBeGreaterThan(0);
      expect(s.body.length).toBeGreaterThan(0);
    }
    expect(new Set(TOUR_STEPS.map((s) => s.id)).size).toBe(TOUR_STEPS.length);
  });

  it('skips steps whose target is missing', () => {
    const present = (t: TourTarget) => t !== 'showAnswer';
    expect(resolveTourStep(1, present)).toBe(2);
    expect(resolveTourStep(0, () => false)).toBe(-1);
    expect(resolveTourStep(6, present)).toBe(6);
  });

  it('has a matching data-tour attribute in Study for every step target', () => {
    // A step whose target string does not match the attribute on the real
    // element is silently skipped at runtime; this pins the two together.
    const study = readFileSync(new URL('../src/ui/Study.tsx', import.meta.url), 'utf8');
    for (const s of TOUR_STEPS) {
      expect(study).toContain(`data-tour="${s.target}"`);
    }
  });

  it('stacks the tour controls on narrow screens so Next cannot overflow (#102)', () => {
    // The controls row used to hold Skip + 7 dots + Back + Next (~354px)
    // in ~322px of bubble content on a 390px phone, clipping Next.
    // The stylesheet must keep the dots on their own row below 480px and
    // only restore the single row once the bubble is wide enough.
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.tour-controls\s*\{[^}]*flex-direction:\s*column/);
    expect(css).toMatch(/\.tour-actions\s*\{[^}]*display:\s*flex/);
    const wide = css.match(/@media\s*\(min-width:\s*480px\)\s*\{([\s\S]*?)\n\}/);
    expect(wide, '480px media query restoring the single row').not.toBeNull();
    expect(wide![1]).toMatch(/\.tour-controls\s*\{[^}]*flex-direction:\s*row/);
    expect(wide![1]).toMatch(/\.tour-actions\s*\{[^}]*display:\s*contents/);
  });
});

describe('computeBubbleLayout', () => {
  const vp = { width: 400, height: 800 };

  it('places the bubble below the target when there is room', () => {
    const l = computeBubbleLayout({ x: 100, y: 100, width: 200, height: 50 }, { width: 300, height: 150 }, vp, 'below');
    expect(l.placement).toBe('below');
    expect(l.top).toBe(166);
    expect(l.left).toBe(50);
    expect(l.width).toBe(300);
    expect(l.arrowX).toBe(150);
  });

  it('flips above when the bubble would overflow the bottom', () => {
    const l = computeBubbleLayout({ x: 100, y: 700, width: 200, height: 50 }, { width: 300, height: 150 }, vp, 'below');
    expect(l.placement).toBe('above');
    expect(l.top).toBe(534);
  });

  it('flips below when the bubble would overflow the top', () => {
    const l = computeBubbleLayout({ x: 100, y: 10, width: 200, height: 50 }, { width: 300, height: 150 }, vp, 'above');
    expect(l.placement).toBe('below');
    expect(l.top).toBe(76);
  });

  it('clamps the bubble inside the viewport and the arrow inside the bubble', () => {
    const l = computeBubbleLayout({ x: 0, y: 100, width: 10, height: 50 }, { width: 368, height: 150 }, vp, 'below');
    expect(l.left).toBe(16);
    expect(l.arrowX).toBe(28);
    const r = computeBubbleLayout({ x: 390, y: 100, width: 10, height: 50 }, { width: 368, height: 150 }, vp, 'below');
    expect(r.arrowX).toBe(368 - 28);
    expect(r.top + 150).toBeLessThanOrEqual(800 - 12);
  });

  it('keeps the arrow on a right-edge target on a wide screen', () => {
    // Header actions pinned to the right edge of a 1280px viewport: the
    // bubble must sit near the target, not viewport-centred, or the arrow
    // misses by hundreds of pixels.
    const wide = { width: 1280, height: 800 };
    const l = computeBubbleLayout({ x: 1196, y: 5, width: 60, height: 40 }, { width: 560, height: 200 }, wide, 'below');
    expect(l.left + l.width).toBeLessThanOrEqual(1280 - 16);
    expect(l.left).toBeGreaterThanOrEqual(16);
    expect(Math.abs(l.left + l.arrowX - 1226)).toBeLessThanOrEqual(2);
  });

  it('keeps a centred target centred on a wide screen', () => {
    const wide = { width: 1280, height: 800 };
    const l = computeBubbleLayout({ x: 280, y: 700, width: 720, height: 60 }, { width: 560, height: 200 }, wide, 'above');
    expect(l.left).toBe(360);
    expect(l.left + l.arrowX).toBe(640);
  });
});
