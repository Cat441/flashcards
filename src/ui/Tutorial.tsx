import { useState } from 'preact/hooks';
import { Sheet } from './components';

const STEPS: { title: string; body: string }[] = [
  {
    title: 'Learn a little every day',
    body: "Spaced repetition brings each card back just before you'd forget it. A few minutes daily beats cramming. Free, and works offline.",
  },
  {
    title: 'Study your decks',
    body: 'The Decks tab lists your decks with new, learning, and due counts. Tap a deck to study it.',
  },
  {
    title: 'Grade yourself honestly',
    body: "Try to recall the answer before revealing it. Tap Again if you forgot it, Good if you remembered it. Good is the button you'll use most.",
  },
  {
    title: 'Add your own cards',
    body: 'The Add tab makes new cards. Keep each card to one fact with a short answer.',
  },
  {
    title: 'Bring a deck, or start small',
    body: 'Import a shared .apkg deck or a CSV from the Import screen, or build your own. Start with 10 new cards a day, and do your due reviews before adding new ones.',
  },
];

export function Tutorial(props: { onDone: () => void }) {
  const [step, setStep] = useState(0);
  const last = step === STEPS.length - 1;
  const s = STEPS[step];
  return (
    <Sheet onClose={props.onDone} title="Welcome">
      <div class="dialog-body">
        <h3 style="margin-top:0">{s.title}</h3>
        <p class="muted" style="margin-bottom:0">
          {s.body}
        </p>
        <div class="center" style="margin:18px 0 6px" role="status" aria-label={`Step ${step + 1} of ${STEPS.length}`}>
          {STEPS.map((_, i) => (
            <span
              key={i}
              style={`display:inline-block;width:8px;height:8px;border-radius:50%;margin:0 3px;background:${i === step ? 'var(--accent)' : 'var(--line)'}`}
            />
          ))}
        </div>
        <p class="center muted" style="margin:0;font-size:13px">
          Step {step + 1} of {STEPS.length}
        </p>
        <div class="dialog-actions">
          {step > 0 && (
            <button class="btn" onClick={() => setStep(step - 1)}>
              Back
            </button>
          )}
          <button class="btn primary" onClick={() => (last ? props.onDone() : setStep(step + 1))}>
            {last ? 'Get started' : 'Next'}
          </button>
        </div>
        <div class="center">
          <button class="text-btn" onClick={props.onDone}>
            Skip tutorial
          </button>
        </div>
      </div>
    </Sheet>
  );
}
