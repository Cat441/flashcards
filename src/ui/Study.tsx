import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { col, navigate, toast, useCol } from './state';
import { isQuotaError } from '../core/storage';
import { type Card, CardState, FLAG_COLORS, FLAG_NAMES, type GestureAction, type Rating } from '../core/types';
import type { NextCard, StudySession } from '../core/collection';
import { renderCard } from '../core/template';
import { formatInterval, dayStart } from '../core/time';
import { CardView, replayAudio } from './CardView';
import { actionSheet, choose, confirm, Icon, prompt } from './components';
import { NoteEditor } from './Editor';
import { CardInfo } from './CardInfo';
import { GuidedTour, TOUR_STEPS } from './GuidedTour';

const RATING_NAMES: Record<Rating, string> = { 1: 'Again', 2: 'Hard', 3: 'Good', 4: 'Easy' };
const RATING_CLASS: Record<Rating, string> = { 1: 'again', 2: 'hard', 3: 'good', 4: 'easy' };
const RATING_VALUE: Partial<Record<GestureAction, Rating>> = { again: 1, hard: 2, good: 3, easy: 4 };
const MAX_ANSWER_MS = 60_000;
/** Drag past this to grade on release; the card follows past 8px. */
const SWIPE_GRADE_PX = 96;
const SWIPE_ACTIVATE_PX = 8;

/** Plain text of rendered card HTML, for speech synthesis. */
function textOf(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = html.replace(/\[sound:[^\]]+\]/g, ' ');
  return (div.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function buzz(pattern: number | number[]) {
  try {
    if (typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
  } catch {
    // Vibration is best-effort; a missing API must never break grading.
  }
}

/**
 * True when the card content in a .card-host overflows the host's height.
 * The host's own scrollHeight cannot be trusted: the shadow .card inside
 * it carries min-height:100% plus 62px of vertical padding, so with
 * content-box sizing the host always reported 62px of phantom scroll.
 * Measure the real content instead: the shadow .card's height minus its
 * own vertical padding, against the host's height. Falls back to the
 * host metrics when there is no shadow card to measure.
 */
function hostIsScrollable(host: HTMLElement | null): boolean {
  if (!host) return false;
  const shadowCard = host.shadowRoot?.querySelector('.card') as HTMLElement | null;
  if (shadowCard) {
    const cs = getComputedStyle(shadowCard);
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    return shadowCard.getBoundingClientRect().height - pad > host.clientHeight + 4;
  }
  return host.scrollHeight > host.clientHeight + 4;
}

export function Study({ deckId, tourNonce = 0, onTourConsumed, onTourActiveChange }: { deckId: number; tourNonce?: number; onTourConsumed?: () => void; onTourActiveChange?: (active: boolean) => void }) {
  useCol();
  const session = useMemo<StudySession>(() => col.startSession(deckId), [deckId]);
  // Refs mirror the state so key presses arriving before a re-render see current values.
  const nextRef = useRef<NextCard | null>(null);
  if (!nextRef.current) nextRef.current = col.nextCard(session);
  const showRef = useRef(false);
  // Guided tour state: null when the tour is not running.
  const [tourStep, setTourStep] = useState<number | null>(null);
  const tourStepRef = useRef<number | null>(null);
  tourStepRef.current = tourStep;
  // Set once the tour has started, so it is never re-triggered in this session.
  const tourStartedRef = useRef(false);
  const [, bump] = useState(0);
  const setNext = (n: NextCard) => {
    nextRef.current = n;
    bump((x) => x + 1);
  };
  const setShowAnswer = (v: boolean) => {
    showRef.current = v;
    bump((x) => x + 1);
  };
  // The guided tour drives the card face: steps 1, 2 and 7 show the
  // question, steps 3-6 the answer, so each step's target is on screen
  // in the same render the step appears.
  if (tourStep !== null) showRef.current = TOUR_STEPS[tourStep].cardState === 'back';
  const next = nextRef.current;
  const showAnswer = showRef.current;
  // One intent id per card showing: a re-fired rating for the same tap
  // (double-tap / double keypress before the re-render) reuses its review
  // event instead of writing a second revlog row. Regenerated whenever the
  // shown card changes; a genuine second rating gets a new id.
  const intentRef = useRef('');
  useEffect(() => {
    intentRef.current = crypto.randomUUID();
  }, [next]);
  const cur = () => {
    const n = nextRef.current;
    return n?.kind === 'card' ? col.cards.get(n.card.id) ?? null : null;
  };
  const [overlay, setOverlay] = useState<null | { kind: 'edit' | 'info'; card: Card }>(null);
  const shownAt = useRef(Date.now());
  const cardRef = useRef<HTMLDivElement>(null);
  const deck = col.decks.get(deckId);

  const card = next.kind === 'card' ? col.cards.get(next.card.id) ?? next.card : null;

  const advance = useCallback(() => {
    setNext(col.nextCard(session));
    setShowAnswer(false);
    shownAt.current = Date.now();
  }, [session]);

  // Re-check when waiting for learning cards.
  useEffect(() => {
    if (next.kind !== 'wait') return;
    const ms = Math.max(1000, next.until - Date.now() - col.settings.learnAheadMins * 60_000);
    const t = setTimeout(advance, Math.min(ms, 30_000));
    return () => clearTimeout(t);
  }, [next, advance]);

  // The .card-host is the touch target, so its touch-action decides
  // whether a touch drag reaches pointerup or is claimed by the browser
  // as a scroll: with pan-y (or auto) Chrome claims a vertical pan even
  // when the host has nothing to scroll, so a vertical swipe on a short
  // card would never grade by touch. A scrollable host gets pan-y, so a
  // long card still scrolls under the finger; a short one gets none, so
  // the drag reaches the gesture handlers. A ResizeObserver keeps it
  // right if the content grows after the card renders (an image loading
  // in). The guard in onPointerUp measures the same overflow live, so a
  // stale value here can only cost a scroll, never a wrong grade.
  useEffect(() => {
    const face = cardRef.current?.querySelector(showAnswer ? '.back-face' : '.card-front');
    const host = face?.querySelector('.card-host') as HTMLElement | null;
    if (!host) return;
    const apply = () => {
      host.style.touchAction = hostIsScrollable(host) ? 'pan-y' : 'none';
    };
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(apply);
    ro.observe(host);
    const shadowCard = host.shadowRoot?.querySelector('.card');
    if (shadowCard) ro.observe(shadowCard);
    return () => ro.disconnect();
  }, [card?.id, showAnswer]);

  const note = card ? col.notes.get(card.noteId) : undefined;
  const nt = note ? col.notetypes.get(note.notetypeId) : undefined;
  const rendered = useMemo(() => {
    if (!card || !note || !nt) return null;
    const d = col.decks.get(card.odid ?? card.deckId);
    return renderCard(nt, note.fields, card.ord, { tags: note.tags, deck: d?.name ?? '' });
  }, [card?.id, note?.mod, nt?.mod, card?.ord]);

  const previews = useMemo(() => (card ? col.previews(card) : null), [card?.id, card?.mod, showAnswer]);
  const counts = col.counts(deckId, session);
  const remaining = counts.new + counts.learn + counts.review;
  const total = session.answered + remaining;
  const progress = total ? Math.round((session.answered / total) * 100) : 0;

  // --- Listen button: recorded audio, else speech synthesis (Spanish only) ---
  const frontText = useMemo(() => (rendered ? textOf(rendered.question) : ''), [rendered]);
  const hasSound = useMemo(
    () => (rendered ? /\[sound:/.test(rendered.question) || /\[sound:/.test(rendered.answer) : false),
    [rendered],
  );
  // Spanish detection is a deck-name / tag heuristic: the app has no
  // per-card language field, and the user's Spanish deck is named Spanish.
  const isSpanish = useMemo(() => {
    if (!card) return false;
    const d = col.decks.get(card.odid ?? card.deckId);
    if (d && /spanish/i.test(d.name)) return true;
    return (note?.tags ?? []).some((t) => /spanish/i.test(t));
  }, [card?.id, note?.mod]);
  const showListen = hasSound || isSpanish;
  const [speaking, setSpeaking] = useState(false);

  const speak = useCallback(() => {
    if (!frontText) return;
    const synth = window.speechSynthesis;
    const Utterance = (window as unknown as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance })
      .SpeechSynthesisUtterance;
    if (!synth || !Utterance) {
      toast("Audio isn't available in this browser");
      return;
    }
    synth.cancel();
    const u = new Utterance(frontText);
    u.lang = 'es-ES';
    u.rate = 0.92;
    u.onend = () => setSpeaking(false);
    u.onerror = () => setSpeaking(false);
    setSpeaking(true);
    synth.speak(u);
  }, [frontText]);

  /** Recorded audio on the visible face wins; otherwise speak the front. */
  const listen = useCallback(() => {
    const hosts = cardRef.current?.querySelectorAll('.card-host');
    const host = hosts?.[showRef.current ? 1 : 0] as HTMLElement | undefined;
    const audio = host?.shadowRoot?.querySelector('audio');
    if (audio) {
      audio.currentTime = 0;
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => undefined);
      return;
    }
    speak();
  }, [speak]);

  // Autoplay the spoken word, only when the Settings switch is on, the
  // card is Spanish with no recorded audio, and the tour is not running.
  // The 450ms delay lets the card settle after the flip-in.
  useEffect(() => {
    if (tourStep !== null || !col.settings.autoplayAudio || !isSpanish || hasSound || !frontText) return;
    const t = setTimeout(() => speak(), 450);
    return () => {
      clearTimeout(t);
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // No synthesis on this platform; nothing to stop.
      }
    };
  }, [card?.id, tourStep, isSpanish, hasSound, frontText, speak]);
  // Never leave an utterance speaking after the study screen closes.
  useEffect(
    () => () => {
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // No synthesis on this platform; nothing to stop.
      }
    },
    [],
  );

  // Snapshots for undo: counts before each grade, so undo restores the
  // exact session (answered / recalled), not just the card.
  const gradeStack = useRef<{ intent: string; answered: number; recalled: number }[]>([]);

  const answer = (rating: Rating) => {
    const card = cur();
    if (!card || !showRef.current) return;
    // A re-fired answer for the same tap is a duplicate of the grade
    // already recorded, not a second grade.
    if (gradeStack.current[gradeStack.current.length - 1]?.intent === intentRef.current) return;
    gradeStack.current.push({ intent: intentRef.current, answered: session.answered, recalled: session.recalled });
    buzz(rating === 1 ? 18 : 10);
    const note = col.notes.get(card.noteId);
    // The review applies in memory synchronously and is flushed to IndexedDB
    // before answer() resolves; the next card shows immediately without
    // waiting on the disk write. A failed flush is surfaced instead of
    // failing silently: the review stays queued and retries on the next flush.
    void col
      .answer(card.id, rating, Math.min(Date.now() - shownAt.current, MAX_ANSWER_MS), session, intentRef.current)
      .catch(() =>
        toast(
          isQuotaError(col.lastFlushError)
            ? 'Storage is full — the review is kept but not saved. Free device space or delete unused decks or media and it will save on the next change.'
            : 'Review could not be saved. It may be lost if the app closes.',
        ),
      );
    const leech = col.hasTag(card.noteId, 'leech') && !note?.tags.includes('leech');
    if (leech) toast(col.cards.get(card.id)?.suspended ? 'Card is a leech and was suspended' : 'Card is a leech');
    // Again requeues the card as Learning (the scheduler's 1-minute step,
    // inside the learn-ahead window), so it comes back this session.
    if (rating === 1) toast("You'll see that one again this session");
    advance();
  };

  const undo = () => {
    const entry = col.undo();
    if (!entry) return toast('Nothing to undo');
    toast(`Undid ${entry.label}`);
    if (entry.label === 'Answer') {
      const snap = gradeStack.current.pop();
      if (snap) {
        session.answered = snap.answered;
        session.recalled = snap.recalled;
      }
    }
    if (entry.cardId && col.cards.has(entry.cardId)) {
      setNext({ kind: 'card', card: col.cards.get(entry.cardId)!, queue: 'review' });
      setShowAnswer(false);
      shownAt.current = Date.now();
    } else advance();
  };

  const withUndo = (msg: string) => toast(msg, { label: 'Undo', run: undo });

  const endTour = (reason: 'finished' | 'skipped') => {
    setTourStep(null);
    setShowAnswer(false);
    col.saveSettings({ tutorialSeen: true });
    toast(
      reason === 'finished'
        ? 'Tour finished. The study screen is yours.'
        : 'Tour skipped. Replay it any time from Settings.',
    );
  };

  // Guided tour, first run: the first study session with a card shows it
  // once, then never again on its own. tourStartedRef keeps a later card
  // in this session from re-triggering it after it ends.
  useEffect(() => {
    if (tourStep !== null || tourStartedRef.current) return;
    if (col.settings.tutorialSeen || next.kind !== 'card') return;
    tourStartedRef.current = true;
    setTourStep(0);
  }, [next.kind, tourStep]);

  // Guided tour, replay from Settings: App bumps tourNonce and navigates
  // here. Only starts when there is a card to point at. The request is
  // consumed either way, so reopening the deck later does not replay it.
  useEffect(() => {
    if (!tourNonce) return;
    if (tourStep !== null) {
      onTourConsumed?.();
      return;
    }
    if (next.kind !== 'card') {
      toast('Nothing to study in this deck right now. Open a deck with cards due to take the tour.');
      onTourConsumed?.();
      return;
    }
    tourStartedRef.current = true;
    setTourStep(0);
    onTourConsumed?.();
  }, [tourNonce, next.kind, tourStep, onTourConsumed]);

  // Tell App when the tour is running, so it can hide the storage banner
  // only while the tour points at the navbar.
  useEffect(() => {
    onTourActiveChange?.(tourStep !== null);
  }, [tourStep, onTourActiveChange]);

  const actions = {
    bury: () => {
      if (!card) return;
      col.bury([card.id]);
      withUndo('Card buried');
      advance();
    },
    buryNote: () => {
      if (!card) return;
      col.bury(col.siblings(card.id));
      withUndo('Note buried');
      advance();
    },
    suspend: () => {
      if (!card) return;
      col.setSuspended([card.id], true);
      withUndo('Card suspended');
      advance();
    },
    suspendNote: () => {
      if (!card) return;
      col.setSuspended(col.siblings(card.id), true);
      withUndo('Note suspended');
      advance();
    },
    mark: () => {
      if (!card) return;
      col.toggleMark(card.noteId);
      toast(col.hasTag(card.noteId, 'marked') ? 'Note marked' : 'Note unmarked');
    },
    flag: async () => {
      if (!card) return;
      const f = await choose(
        'Flag card',
        FLAG_NAMES.map((name, value) => ({ label: `${value ? '● ' : ''}${name}`, value })),
      );
      if (f !== null) col.setFlag([card.id], f);
    },
    setFlag: (f: number) => card && col.setFlag([card.id], card.flag === f ? 0 : f),
    edit: () => card && setOverlay({ kind: 'edit', card }),
    info: () => card && setOverlay({ kind: 'info', card }),
    replay: () => replayAudio(cardRef.current, showRef.current ? 1 : 0),
    deleteNote: async () => {
      if (!card) return;
      if (!(await confirm('Delete note?', 'The note and all its cards will be deleted.', 'Delete', true))) return;
      col.deleteNotes([card.noteId]);
      withUndo('Note deleted');
      advance();
    },
    forget: () => {
      if (!card) return;
      col.forget([card.id]);
      withUndo('Card reset to new');
      advance();
    },
    setDue: async () => {
      if (!card) return;
      const v = await prompt('Set due date', '1', { message: 'Days from today (0 = today)', type: 'number' });
      if (v === null || !Number.isFinite(Number(v))) return;
      col.setDueDate([card.id], Math.max(0, Math.round(Number(v))));
      withUndo('Due date set');
      advance();
    },
  };

  const reveal = () => {
    if (!showRef.current) {
      buzz(6);
      setShowAnswer(true);
    }
  };

  const runGesture = (g: GestureAction) => {
    switch (g) {
      case 'showAnswer':
        return reveal();
      case 'again':
        return showRef.current ? answer(1) : reveal();
      case 'hard':
        return showRef.current ? answer(2) : reveal();
      case 'good':
        return showRef.current ? answer(3) : reveal();
      case 'easy':
        return showRef.current ? answer(4) : reveal();
      case 'undo':
        return undo();
      case 'bury':
        return actions.bury();
      case 'suspend':
        return actions.suspend();
      case 'mark':
        return actions.mark();
      case 'flag':
        return void actions.flag();
      case 'edit':
        return actions.edit();
      case 'info':
        return actions.info();
      case 'replay':
        return actions.replay();
    }
  };

  // Swipe grading with a fly-out exit: the card leaves, then the grade lands.
  const exitingRef = useRef(false);
  const [exiting, setExiting] = useState<null | 'left' | 'right'>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const gradeWithFly = (rating: Rating, dir: 'left' | 'right') => {
    if (exitingRef.current) return;
    exitingRef.current = true;
    setExiting(dir);
    setTimeout(() => {
      exitingRef.current = false;
      if (!mountedRef.current) return;
      setExiting(null);
      answer(rating);
    }, 300);
  };

  // Keyboard shortcuts (desktop).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (tourStepRef.current !== null) return;
      if (overlay || document.querySelector('.backdrop')) return;
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const k = e.key;
      if ((e.ctrlKey || e.metaKey) && /^[0-7]$/.test(k)) {
        e.preventDefault();
        actions.setFlag(Number(k));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'z') {
        e.preventDefault();
        return undo();
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (k === ' ' || k === 'Enter') {
        e.preventDefault();
        if (!card) return;
        // Space / Enter only flips; grading after the reveal is 1-4.
        return reveal();
      }
      if (/^[1-4]$/.test(k)) {
        if (showRef.current) answer(Number(k) as Rating);
        return;
      }
      switch (k) {
        case 'u':
        case 'z':
          return undo();
        case 'e':
          return actions.edit();
        case 'i':
        case 'I':
          return actions.info();
        case '-':
          return actions.bury();
        case '=':
          return actions.buryNote();
        case '@':
          return actions.suspend();
        case '!':
          return actions.suspendNote();
        case '*':
          return actions.mark();
        case 'r':
        case 'F5':
          return actions.replay();
        case 'Escape':
          return navigate('', true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Tap zones and swipes on the card itself.
  const dragRef = useRef<{ x: number; y: number; t: number; active: boolean } | null>(null);
  const [drag, setDrag] = useState<{ dx: number } | null>(null);
  const onPointerDown = (e: PointerEvent) => {
    if (exitingRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target?.closest?.('a, audio, details, summary, button, input')) return;
    dragRef.current = { x: e.clientX, y: e.clientY, t: Date.now(), active: false };
    try {
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      // jsdom and some browsers have no pointer capture; the handlers below
      // still fire for taps and short drags on the card itself.
    }
  };
  const onPointerMove = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d || !card) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) > SWIPE_ACTIVATE_PX || Math.abs(dy) > SWIPE_ACTIVATE_PX) d.active = true;
    // The card follows a horizontal drag, with a slight rotate; a vertical
    // drag is left to scrolling, so the card never follows it.
    if (d.active && Math.abs(dx) >= Math.abs(dy)) setDrag({ dx });
    else if (drag) setDrag(null);
  };
  const onPointerUp = (e: PointerEvent) => {
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (!d || !card || exitingRef.current) return;
    const target = e.target as HTMLElement;
    if (target?.closest?.('a, audio, details, summary, button, input')) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    const horiz = Math.abs(dx) > SWIPE_GRADE_PX && Math.abs(dx) >= Math.abs(dy);
    const vert = Math.abs(dy) >= 90 && Math.abs(dy) > Math.abs(dx) * 1.3;
    if (horiz) {
      const action = col.settings.swipe[dx > 0 ? 'right' : 'left'];
      if (!showRef.current) {
        // Before the answer is shown a swipe reveals, as the gesture does.
        runGesture(action);
      } else {
        const rating = RATING_VALUE[action];
        if (rating !== undefined) gradeWithFly(rating, dx > 0 ? 'right' : 'left');
        else runGesture(action);
      }
      (e.currentTarget as HTMLElement).blur?.();
      return;
    }
    if (vert) {
      // Vertical swipe, kept from the old card area: only when the visible
      // face has nothing to scroll, so a scroll never grades by accident.
      // The scroller is the .card-host inside the face, not the face
      // itself: the face is overflow:hidden with a flex-constrained child,
      // so its scrollHeight always equals its clientHeight and a guard
      // measured on the face would be dead. See hostIsScrollable for why
      // the host's own scrollHeight is not trusted either.
      const face = (e.currentTarget as HTMLElement).querySelector(showRef.current ? '.back-face' : '.card-front');
      const host = face?.querySelector('.card-host') as HTMLElement | null;
      if (!hostIsScrollable(host)) runGesture(col.settings.swipe[dy > 0 ? 'down' : 'up']);
      (e.currentTarget as HTMLElement).blur?.();
      return;
    }
    // A short drag springs back and never flips.
    if (d.active) {
      (e.currentTarget as HTMLElement).blur?.();
      return;
    }
    if (Date.now() - d.t > 600) return;
    if (window.getSelection()?.toString()) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const third = rect.width ? (e.clientX - rect.left) / rect.width : 0.5;
    const zone = third < 1 / 3 ? 'left' : third > 2 / 3 ? 'right' : 'center';
    runGesture((showRef.current ? col.settings.tapAnswer : col.settings.tapQuestion)[zone]);
    // A tap must not leave a lingering focus highlight on touch.
    (e.currentTarget as HTMLElement).blur?.();
  };

  const menu = () =>
    actionSheet(undefined, [
      { label: 'Edit note', run: actions.edit, hidden: !card },
      { label: 'Card info', run: actions.info, hidden: !card },
      { label: 'Flag…', run: () => void actions.flag(), hidden: !card },
      { label: card && col.hasTag(card.noteId, 'marked') ? 'Unmark note' : 'Mark note', run: actions.mark, hidden: !card },
      { label: 'Bury card', run: actions.bury, hidden: !card },
      { label: 'Bury note', run: actions.buryNote, hidden: !card },
      { label: 'Suspend card', run: actions.suspend, hidden: !card },
      { label: 'Suspend note', run: actions.suspendNote, hidden: !card },
      { label: 'Set due date…', run: () => void actions.setDue(), hidden: !card },
      { label: 'Reset card to new', run: actions.forget, hidden: !card },
      { label: 'Replay audio', run: actions.replay, hidden: !card },
      { label: 'Deck options', run: () => navigate(`options/${card?.odid ?? deckId}`) },
      { label: 'Delete note', run: () => void actions.deleteNote(), destructive: true, hidden: !card },
    ]);

  const countEl = (
    <div class="study-counts" data-tour="counts" aria-label="Remaining new, learning and review cards">
      <span class="count-pill new">
        <i />
        {counts.new} new
      </span>
      <span class="count-pill learning">
        <i />
        {counts.learn} learning
      </span>
      <span class="count-pill review">
        <i />
        {counts.review} review
      </span>
    </div>
  );
  // Swipe tags name the grade the swipe would give, from the configured
  // swipe actions — never a hardcoded Again/Good. Before the reveal a
  // swipe only reveals, so no tag shows then; a non-grade action
  // (undo, bury, …) has no tag either.
  const leftSwipeRating = RATING_VALUE[col.settings.swipe.left];
  const rightSwipeRating = RATING_VALUE[col.settings.swipe.right];
  const tagOpacity = (dir: 'left' | 'right') => {
    if (!drag) return 0;
    const dx = drag.dx;
    if (dir === 'left' && dx < -24) return Math.min(1, -dx / 90);
    if (dir === 'right' && dx > 24) return Math.min(1, dx / 90);
    return 0;
  };
  const dragStyle =
    drag && !exiting
      ? `transform: translateX(${drag.dx}px) rotate(${drag.dx / 22}deg); transition: none;`
      : undefined;

  return (
    <div class="study">
      <div class="study-top">
        <button class="study-done" onClick={() => navigate('', true)}>
          Done
        </button>
        {col.settings.showRemaining || tourStep !== null ? countEl : <div class="study-counts" />}
        <div class="study-actions" data-tour="headerActions">
          <button
            class="study-icon-btn"
            onClick={undo}
            disabled={!col.undoLabel}
            aria-label="Undo last grade"
            title="Undo (u)"
          >
            <Icon name="undo" />
          </button>
          <button class="study-icon-btn" onClick={menu} aria-label="More actions">
            <Icon name="more" />
          </button>
        </div>
      </div>
      <div class="study-progress" aria-hidden="true">
        <i style={{ width: `${progress}%` }} />
      </div>
      <p class="study-deck-name">{deck?.name.split('::').pop()}</p>

      {card && rendered && nt ? (
        <>
          <div class="card-stage">
            <div
              key={card.id}
              class={`study-card enter${showAnswer ? ' flipped' : ''}${exiting ? ` fly-${exiting}` : ''}`}
              data-tour="card"
              role="button"
              tabIndex={0}
              aria-label="Flashcard. Activate to flip."
              ref={cardRef}
              style={dragStyle}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={() => {
                dragRef.current = null;
                setDrag(null);
              }}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  e.stopPropagation();
                  reveal();
                }
              }}
            >
              {showAnswer && leftSwipeRating !== undefined && (
                <span class={`swipe-tag left ${RATING_CLASS[leftSwipeRating]}`} style={{ opacity: tagOpacity('left') }}>
                  {RATING_NAMES[leftSwipeRating]}
                </span>
              )}
              {showAnswer && rightSwipeRating !== undefined && (
                <span class={`swipe-tag right ${RATING_CLASS[rightSwipeRating]}`} style={{ opacity: tagOpacity('right') }}>
                  {RATING_NAMES[rightSwipeRating]}
                </span>
              )}
              {card.flag > 0 && <div class="flag-strip" style={{ background: FLAG_COLORS[card.flag] }} />}
              {col.hasTag(card.noteId, 'marked') && <div class="mark-star">★</div>}
              <div class="card-inner">
                <div class="card-face card-front">
                  <CardView
                    html={rendered.question}
                    css={nt.css}
                    className={`card${card.ord + 1}`}
                    audioControls={false}
                    // No autoplay while the tour runs: the tour drives the card
                    // face from its step, so a dot tap across the front/back
                    // boundary would otherwise replay the card audio on every
                    // flip. Autoplay resumes when the tour ends (it is an
                    // effect dep in CardView), so the word plays once for the
                    // real study session.
                    autoplay={tourStep === null}
                  />
                  {showListen && (
                    <button
                      type="button"
                      class={`listen-btn${speaking ? ' speaking' : ''}`}
                      aria-label="Listen to pronunciation"
                      aria-pressed={speaking}
                      onClick={(e) => {
                        e.stopPropagation();
                        listen();
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <Icon name="speaker" />
                    </button>
                  )}
                  {!showAnswer && <div class="flip-hint">Tap card to flip</div>}
                </div>
                <div class="card-face back-face">
                  <CardView
                    html={rendered.answer}
                    css={nt.css}
                    className={`card${card.ord + 1}`}
                    audioControls={false}
                    // The answer's audio plays when the card is revealed,
                    // and never while the tour drives the face.
                    autoplay={tourStep === null && showAnswer}
                  />
                </div>
              </div>
            </div>
          </div>
          <div class="study-bottom">
            {!showAnswer ? (
              <button class="primary-btn show-answer" data-tour="showAnswer" onClick={reveal}>
                Show answer
              </button>
            ) : (
              <div
                class={`grade-row${previews === null ? ' two' : ''}`}
                data-tour="gradeRow"
                role="group"
                aria-label="Grade this card"
              >
                {previews === null ? (
                  // Preview (non-rescheduling filtered deck)
                  ([1, 3] as Rating[]).map((r) => (
                    <button class={`grade-btn ${RATING_CLASS[r]}`} onClick={() => answer(r)}>
                      {r === 1 ? 'Again' : 'Next'}
                      <small>{r === 1 ? '1m' : 'done'}</small>
                    </button>
                  ))
                ) : (
                  ([1, 2, 3, 4] as Rating[]).map((r) => (
                    <button
                      class={`grade-btn ${RATING_CLASS[r]}`}
                      onClick={() => answer(r)}
                      title={`${RATING_NAMES[r]} (${r})`}
                    >
                      {RATING_NAMES[r]}
                      {col.settings.showIntervals || tourStep !== null ? (
                        <small>{formatInterval(previews[r].secs)}</small>
                      ) : null}
                    </button>
                  ))
                )}
              </div>
            )}
            <div class="key-hints" aria-hidden="true">
              <span>
                <kbd>Space</kbd>flip
              </span>
              <span>
                <kbd>1</kbd>Again
              </span>
              <span>
                <kbd>2</kbd>Hard
              </span>
              <span>
                <kbd>3</kbd>Good
              </span>
              <span>
                <kbd>4</kbd>Easy
              </span>
              <span>
                <kbd>Esc</kbd>done
              </span>
            </div>
          </div>
        </>
      ) : (
        <Finished deckId={deckId} next={next} session={session} onResume={advance} />
      )}

      {overlay?.kind === 'edit' && (
        <div class="backdrop" style="align-items:stretch">
          <div class="sheet" style="max-width:860px;max-height:100dvh;border-radius:0;height:100dvh">
            <NoteEditor
              noteId={overlay.card.noteId}
              onDone={() => {
                setOverlay(null);
              }}
            />
          </div>
        </div>
      )}
      {overlay?.kind === 'info' && (
        <div class="backdrop" style="align-items:stretch">
          <div class="sheet" style="max-width:860px;max-height:100dvh;border-radius:0;height:100dvh">
            <CardInfo cardId={overlay.card.id} onClose={() => setOverlay(null)} />
          </div>
        </div>
      )}
      {tourStep !== null && <GuidedTour step={tourStep} onStep={setTourStep} onDone={endTour} />}
    </div>
  );
}

/** Earliest future due time (ms) of a card in the deck, or null. */
function nextDueMs(deckId: number): number | null {
  const now = col.clock();
  const ids = new Set(col.deckAndChildren(deckId).map((d) => d.id));
  let best: number | null = null;
  for (const c of col.cards.values()) {
    if (!ids.has(c.deckId) || c.suspended || c.buried) continue;
    let dueMs: number | null = null;
    if (c.state === CardState.Learning || c.state === CardState.Relearning) {
      // Learning due is a timestamp.
      dueMs = c.due;
    } else if (c.state === CardState.Review) {
      // Review due is a day number.
      dueMs = dayStart(c.due, col.settings.rolloverHour);
    } else {
      // New cards have no time yet.
      continue;
    }
    if (dueMs <= now) continue;
    if (best === null || dueMs < best) best = dueMs;
  }
  return best;
}

function Finished(props: { deckId: number; next: NextCard; session: StudySession; onResume: () => void }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (props.next.kind !== 'wait') return;
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [props.next]);
  // Haptics once, when the done state first shows.
  useEffect(() => {
    buzz([12, 40, 12]);
  }, []);
  const deck = col.decks.get(props.deckId);
  const name = deck?.name.split('::').pop() ?? 'this deck';
  const buried = [...col.cards.values()].some(
    (c) => c.buried && col.deckAndChildren(props.deckId).some((d) => d.id === c.deckId),
  );
  const anyNew = [...col.cards.values()].some(
    (c) => c.state === CardState.New && !c.suspended && col.deckAndChildren(props.deckId).some((d) => d.id === c.deckId),
  );
  const elapsed = Math.max(0, Math.round((col.clock() - props.session.startedAt) / 1000));
  const time = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
  const recalled =
    props.session.answered > 0 ? `${Math.round((props.session.recalled / props.session.answered) * 100)}%` : '–';

  let nextText: string;
  if (props.next.kind === 'wait') {
    const secs = Math.max(0, Math.round((props.next.until - col.clock()) / 1000));
    nextText = `Nothing else is due in ${name}. Your next review is in ${formatInterval(secs)}.`;
  } else {
    const due = nextDueMs(props.deckId);
    nextText =
      due === null
        ? `Nothing else is due in ${name}.`
        : `Nothing else is due in ${name}. Your next review is in ${formatInterval(Math.max(1, Math.round((due - col.clock()) / 1000)))}.`;
  }

  return (
    <div class="finished">
      <div class="done-ring" aria-hidden="true">
        <Icon name="check" />
      </div>
      <h3>Done for now</h3>
      <p>
        {nextText}
        {anyNew && !deck?.dyn ? ' The new card limit was reached; you can study more with Custom Study.' : ''}
      </p>
      <div class="fin-stats">
        <div>
          <b>{props.session.answered}</b>
          <span>reviewed</span>
        </div>
        <div>
          <b>{recalled}</b>
          <span>recalled</span>
        </div>
        <div>
          <b>{time}</b>
          <span>time</span>
        </div>
      </div>
      <button class="primary-btn" onClick={() => navigate('', true)}>
        Back to decks
      </button>
      <div class="fin-extra">
        {deck?.dyn ? (
          <button
            class="fin-link"
            onClick={() => {
              col.rebuildFiltered(props.deckId);
              props.onResume();
            }}
          >
            Rebuild
          </button>
        ) : (
          <button class="fin-link" onClick={() => navigate(`custom-study/${props.deckId}`)}>
            Custom Study
          </button>
        )}
        {buried && (
          <button
            class="fin-link"
            onClick={() => {
              col.unburyDeck(props.deckId);
              props.onResume();
            }}
          >
            Unbury
          </button>
        )}
      </div>
    </div>
  );
}
