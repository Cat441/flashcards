import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';

export type TourPlacement = 'above' | 'below';
export type TourTarget = 'card' | 'showAnswer' | 'gradeRow' | 'counts' | 'headerActions';
export type TourCardState = 'front' | 'back';

export interface TourStep {
  id: string;
  title: string;
  body: string;
  /** data-tour attribute of the element this step points at. */
  target: TourTarget;
  /** Which face of the card must be showing for the target to exist. */
  cardState: TourCardState;
  placement: TourPlacement;
  /** Spotlight padding around the target, px. */
  pad: number;
  /** Spotlight corner radius, px. */
  radius: number;
}

export const TOUR_STEPS: TourStep[] = [
  {
    id: 'card',
    title: 'This is your study screen',
    body: "Read the card and try to recall the answer in your head before you reveal it. That effort is what makes it stick.",
    target: 'card',
    cardState: 'front',
    placement: 'below',
    pad: 5,
    radius: 24,
  },
  {
    id: 'show-answer',
    title: 'Reveal the answer',
    body: 'When you have your answer in mind, tap Show Answer. Tapping the card itself does the same thing.',
    target: 'showAnswer',
    cardState: 'front',
    placement: 'above',
    pad: 5,
    radius: 18,
  },
  {
    id: 'grade',
    title: 'Grade yourself honestly',
    body: "Tap Again if you forgot it, Good if you remembered it. Good is the button you'll use most. Hard and Easy are there for when the answer was shaky or effortless.",
    target: 'gradeRow',
    cardState: 'back',
    placement: 'above',
    pad: 5,
    radius: 18,
  },
  {
    id: 'intervals',
    title: 'The time is your next review',
    body: 'Each grade schedules the card for later. The small time above each button is when it will come back. The better you know it, the longer the gap.',
    target: 'gradeRow',
    cardState: 'back',
    placement: 'above',
    pad: 3,
    radius: 12,
  },
  {
    id: 'counts',
    title: 'What is left today',
    body: 'Blue is new cards, orange is cards you are still learning, and green is reviews that are due.',
    target: 'counts',
    cardState: 'back',
    placement: 'below',
    pad: 3,
    radius: 16,
  },
  {
    id: 'header-actions',
    title: 'Undo and deck options',
    body: 'The arrow takes back your last grade if you tapped the wrong button. The dots menu holds more actions, like editing this card or opening deck options.',
    target: 'headerActions',
    cardState: 'back',
    placement: 'below',
    pad: 3,
    radius: 16,
  },
  {
    id: 'loop',
    title: 'That is the whole loop',
    body: 'Recall, reveal, grade. Repeat until the counts hit zero. You can replay this tour any time from Settings.',
    target: 'card',
    cardState: 'front',
    placement: 'below',
    pad: 5,
    radius: 24,
  },
];

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Size {
  width: number;
  height: number;
}
export interface BubbleLayout {
  top: number;
  left: number;
  width: number;
  placement: TourPlacement;
  /** Arrow centre, px from the bubble's left edge. */
  arrowX: number;
}

const GAP = 16;
const EDGE = 12;
const ARROW_MARGIN = 28;

/**
 * Place the bubble near the target, preferring `preferred` but flipping to
 * the other side when it would overflow the viewport, and clamping it
 * inside. Horizontally the bubble sits near the target's centre (not
 * always viewport-centred), so the arrow can reach targets pinned to an
 * edge, such as the header actions on a wide screen. Pure so the geometry
 * is unit-testable without a DOM.
 */
export function computeBubbleLayout(
  target: Rect,
  bubble: Size,
  viewport: Size,
  preferred: TourPlacement,
): BubbleLayout {
  const width = Math.min(bubble.width, viewport.width - 2 * 16);
  const centerX = target.x + target.width / 2;
  const left = Math.min(Math.max(centerX - width / 2, 16), Math.max(16, viewport.width - width - 16));
  const belowTop = target.y + target.height + GAP;
  const aboveTop = target.y - GAP - bubble.height;
  let placement = preferred;
  let top = placement === 'below' ? belowTop : aboveTop;
  if (placement === 'below' && top + bubble.height > viewport.height - EDGE) {
    placement = 'above';
    top = aboveTop;
  } else if (placement === 'above' && top < EDGE) {
    placement = 'below';
    top = belowTop;
  }
  top = Math.min(Math.max(top, EDGE), Math.max(EDGE, viewport.height - bubble.height - EDGE));
  const arrowX = Math.min(Math.max(centerX - left, ARROW_MARGIN), width - ARROW_MARGIN);
  return { top, left, width, placement, arrowX };
}

/** First step at or after `from` whose target is present, or -1. */
export function resolveTourStep(from: number, present: (t: TourTarget) => boolean): number {
  for (let i = from; i < TOUR_STEPS.length; i++) {
    if (present(TOUR_STEPS[i].target)) return i;
  }
  return -1;
}

interface Spot {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

export function GuidedTour(props: {
  step: number;
  onStep: (i: number) => void;
  onDone: (reason: 'finished' | 'skipped') => void;
}) {
  const { step, onStep, onDone } = props;
  const s = TOUR_STEPS[step];
  const last = step === TOUR_STEPS.length - 1;
  const bubbleRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [layout, setLayout] = useState<BubbleLayout | null>(null);
  // Latest step/callbacks for the stable window listeners below, so they
  // are registered exactly once and never go stale.
  const live = useRef({ step, last, onStep, onDone });
  live.current = { step, last, onStep, onDone };

  const measure = useCallback(() => {
    const el = document.querySelector(`[data-tour="${s.target}"]`);
    if (!el) {
      // Target missing (e.g. counts hidden): jump to the next step whose
      // target is on screen, or end the tour if there is none.
      const next = resolveTourStep(step + 1, (t) => !!document.querySelector(`[data-tour="${t}"]`));
      if (next === -1) onDone('skipped');
      else onStep(next);
      return;
    }
    const r = el.getBoundingClientRect();
    setSpot({ x: r.x - s.pad, y: r.y - s.pad, width: r.width + s.pad * 2, height: r.height + s.pad * 2, radius: s.radius });
    const b = bubbleRef.current;
    if (b) {
      setLayout(
        computeBubbleLayout(
          { x: r.x, y: r.y, width: r.width, height: r.height },
          { width: b.offsetWidth, height: b.offsetHeight },
          { width: window.innerWidth, height: window.innerHeight },
          s.placement,
        ),
      );
    }
  }, [s, step, onStep, onDone]);

  const measureRef = useRef(measure);
  measureRef.current = measure;

  useLayoutEffect(() => {
    measure();
  }, [measure]);
  useEffect(() => {
    const onResize = () => measureRef.current();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  // Next gets focus when a step opens, once the bubble is visible (it
  // starts hidden until measured, and a hidden element cannot take focus).
  useEffect(() => {
    if (layout) nextRef.current?.focus();
  }, [step, layout]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { step: cur, last: isLast, onStep: go, onDone: done } = live.current;
      // The study screen has its own key handler on the same target, so
      // stop the keys the tour consumes here: Escape would otherwise also
      // reach it and navigate home once the tour's state update has
      // flushed. The study handler also bails while the tour runs, so the
      // two protections cover each other regardless of listener order.
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Escape') e.stopImmediatePropagation();
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (isLast) done('finished');
        else go(cur + 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (cur > 0) go(cur - 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        done('skipped');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const next = () => (last ? onDone('finished') : onStep(step + 1));

  // Portalled to document.body: the study screen is a fixed stacking
  // context (z-index 30), so an overlay rendered inside it could never
  // paint above the storage banner (z-index 50) or toasts (z-index 60).
  return createPortal(
    <>
      <div class="tour-blocker" aria-hidden="true" />
      {spot && (
        <div
          class="tour-spotlight"
          aria-hidden="true"
          style={`top:${spot.y}px;left:${spot.x}px;width:${spot.width}px;height:${spot.height}px;border-radius:${spot.radius}px`}
        />
      )}
      <div
        ref={bubbleRef}
        class="tour-bubble"
        role="dialog"
        aria-modal="false"
        aria-labelledby="tour-title"
        aria-describedby="tour-body"
        style={
          layout
            ? `top:${layout.top}px;left:${layout.left}px;width:${layout.width}px`
            : 'visibility:hidden;top:0;left:16px;width:min(560px, calc(100vw - 32px))'
        }
      >
        {layout && (
          <div
            class={`tour-arrow ${layout.placement === 'below' ? 'tour-arrow-top' : 'tour-arrow-bottom'}`}
            aria-hidden="true"
            style={`left:${layout.arrowX}px`}
          />
        )}
        <div class="tour-step-label">
          Step {step + 1} of {TOUR_STEPS.length}
        </div>
        <h3 id="tour-title">{s.title}</h3>
        <p id="tour-body">{s.body}</p>
        <div class="tour-controls">
          <div class="tour-dots">
            {TOUR_STEPS.map((t, i) => (
              <button
                key={t.id}
                class="tour-dot"
                aria-label={`Go to step ${i + 1}: ${t.title}`}
                aria-current={i === step ? 'step' : undefined}
                onClick={() => onStep(i)}
              >
                <span class={i === step ? 'active' : ''} />
              </button>
            ))}
          </div>
          <div class="tour-actions">
            {!last && (
              <button class="tour-skip" onClick={() => onDone('skipped')}>
                Skip
              </button>
            )}
            {step > 0 && (
              <button class="btn" onClick={() => onStep(step - 1)}>
                Back
              </button>
            )}
            <button ref={nextRef} class="btn primary" onClick={next}>
              {last ? 'Start studying' : 'Next'}
            </button>
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
}
