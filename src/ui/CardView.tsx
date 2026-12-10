import DOMPurify from 'dompurify';
import { useEffect, useRef } from 'preact/hooks';
import { sanitizeCss } from './cardCss';
import { col, isDark } from './state';

const BASE_CSS = `
:host { display: block; }
/* border-box: min-height:100% fills the host exactly. With content-box
   the 62px of vertical padding sat on top of the 100%, so the host
   always reported 62px of phantom scroll and a short card could be
   dragged 62px instead of grading. */
.card { min-height: 100%; padding: 22px 18px 40px; box-sizing: border-box; zoom: var(--card-scale, 1); overflow-wrap: anywhere; }
.card img { max-width: 100%; height: auto; }
.card hr#answer { border: 0; border-top: 1px solid #8884; margin: 18px 0; }
.card pre, .card code { white-space: pre-wrap; }
.card details.hint summary { color: #2563eb; cursor: pointer; }
.card .missing { color: #c00; font-size: .8em; }
.card table { border-collapse: collapse; margin: 0 auto; }
.card td, .card th { border: 1px solid #8886; padding: 4px 8px; }
`;

const OVERRIDES_LIGHT = `.card { background: transparent !important; }`;
const OVERRIDES_DARK = `.card { background: transparent !important; color: #ececf1 !important; }
.card a { color: #7fb0ff; }`;

const mediaUrls = new Map<string, string>();

async function mediaUrl(name: string): Promise<string | undefined> {
  const cached = mediaUrls.get(name);
  if (cached) return cached;
  if (!col.mediaNames.has(name)) return undefined;
  const blob = await col.getMedia(name);
  if (!blob) return undefined;
  const url = URL.createObjectURL(blob);
  mediaUrls.set(name, url);
  return url;
}

function soundTags(html: string, withControls: boolean): string {
  return html.replace(
    /\[sound:([^\]]+)\]/g,
    (_m, f: string) =>
      `<audio${withControls ? ' controls' : ''} preload="none" src="${f.replace(/"/g, '&quot;')}"></audio>`,
  );
}

export function sanitize(html: string, opts?: { audioControls?: boolean }): string {
  return DOMPurify.sanitize(soundTags(html, opts?.audioControls !== false), {
    ADD_TAGS: ['audio', 'source', 'details', 'summary', 'ruby', 'rb', 'rt'],
    ADD_ATTR: ['controls', 'preload', 'data-cloze', 'target'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'style', 'link', 'meta'],
  });
}

/** Renders card HTML in a shadow root so note type CSS cannot leak into the app. */
export function CardView(props: {
  html: string;
  css: string;
  className?: string;
  autoplay?: boolean;
  /**
   * Whether [sound:] tags render a native audio control. True everywhere
   * except the study card, where the Listen button is the only control.
   */
  audioControls?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    const dark = isDark();
    // Build the shadow DOM with DOM APIs, never innerHTML, for the style
    // element: note-type CSS is untrusted (imported .apkg decks, the
    // user-editable CSS field), and interpolating it into an innerHTML
    // template let a `</style>` sequence break out into HTML that never
    // passed through sanitize() (stored XSS). A text node cannot close the
    // <style> element; sanitizeCss() is a second layer that neutralises
    // `</style` sequences in the CSS string itself. The card HTML path
    // below is unchanged: it still goes through sanitize().
    root.replaceChildren();
    const style = document.createElement('style');
    style.textContent = `${BASE_CSS}\n${sanitizeCss(props.css)}\n${dark ? OVERRIDES_DARK : OVERRIDES_LIGHT}`;
    root.appendChild(style);
    const card = document.createElement('div');
    card.className = `card ${dark ? 'nightMode night_mode' : ''} ${props.className ?? ''}`;
    card.innerHTML = sanitize(props.html, { audioControls: props.audioControls });
    root.appendChild(card);
    root.querySelectorAll('a[href]').forEach((a) => {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    });
    let cancelled = false;
    const media = root.querySelectorAll<HTMLImageElement | HTMLAudioElement | HTMLSourceElement>('img[src], audio[src], source[src]');
    let firstAudio: HTMLAudioElement | null = null;
    media.forEach((m) => {
      const src = m.getAttribute('src') ?? '';
      if (/^(https?:|data:|blob:)/i.test(src)) return;
      const name = decodeURIComponent(src);
      void mediaUrl(name).then((url) => {
        if (!cancelled && url) m.setAttribute('src', url);
      });
      if (m instanceof HTMLAudioElement && !firstAudio) firstAudio = m;
    });
    if (props.autoplay && firstAudio) {
      const a = firstAudio as HTMLAudioElement;
      // play() returns a promise in browsers but undefined in jsdom;
      // either way a failure to play must never throw here.
      setTimeout(() => {
        if (cancelled) return;
        const p = a.play();
        if (p && typeof p.catch === 'function') p.catch(() => undefined);
      }, 50);
    }
    return () => {
      cancelled = true;
    };
  }, [props.html, props.css, props.className, props.autoplay, props.audioControls]);
  return <div ref={host} class="card-host" />;
}

/**
 * Plays the first audio element on the given face of the card again.
 * `face` 0 is the front, 1 the back; the study card renders both faces,
 * so the caller picks the visible one.
 */
export function replayAudio(container: HTMLElement | null, face = 0) {
  const hosts = container?.querySelectorAll('.card-host');
  const host = hosts?.[face] as HTMLElement | undefined;
  const audio = host?.shadowRoot?.querySelector('audio');
  if (audio) {
    audio.currentTime = 0;
    const p = audio.play();
    if (p && typeof p.catch === 'function') p.catch(() => undefined);
  }
}
