import { describe, expect, it } from 'vitest';
import { sanitizeCss } from '../src/ui/cardCss';

/**
 * Regression tests for the stored-XSS vector via note-type CSS (audit §8):
 * a hostile .apkg deck could put `</style><img src=x onerror=...>` in its
 * note-type CSS, breaking out of the <style> element into HTML that never
 * passed through the card-HTML sanitizer. sanitizeCss() must neutralise
 * every such breakout sequence while leaving legitimate Anki CSS untouched.
 */
describe('sanitizeCss', () => {
  it('neutralises a </style> breakout carrying an img onerror payload', () => {
    const css = '.card { color: red; }\n</style><img src=x onerror=alert(1)>';
    const out = sanitizeCss(css);
    expect(out.toLowerCase()).not.toContain('</style');
    expect(out).toContain('<\\/style>');
    expect(out).toContain('.card { color: red; }');
  });

  it('neutralises a </style> breakout carrying a script payload', () => {
    const css = '</style><script>alert(1)</script>';
    const out = sanitizeCss(css);
    expect(out.toLowerCase()).not.toContain('</style');
    expect(out).toContain('<\\/style>');
  });

  it('neutralises a </style> breakout carrying an svg onload payload', () => {
    const css = '.card { font-size: 20px; }</style><svg onload=alert(1)>';
    const out = sanitizeCss(css);
    expect(out.toLowerCase()).not.toContain('</style');
    expect(out).toContain('.card { font-size: 20px; }');
  });

  it('neutralises mixed-case and whitespace variants of the closing tag', () => {
    const css = '</STYLE><img src=x onerror=alert(1)>\n</StYlE\t><svg onload=alert(2)>\n</style\n><img src=y onerror=alert(3)>';
    const out = sanitizeCss(css);
    expect(out.toLowerCase()).not.toContain('</style');
    expect(out.match(/<\\\/style/gi)?.length).toBe(3);
  });

  it('neutralises repeated breakout attempts', () => {
    const css = '</style><img src=x onerror=a()></style><img src=y onerror=b()>';
    const out = sanitizeCss(css);
    expect(out.toLowerCase()).not.toContain('</style');
    expect(out.match(/<\\\/style/gi)?.length).toBe(2);
  });

  it('keeps a </style> sequence inside a content string inert', () => {
    const css = '.card::before { content: "</style>"; }';
    const out = sanitizeCss(css);
    expect(out.toLowerCase()).not.toContain('</style');
    expect(out).toContain('content: "<\\/style>"');
  });

  it('leaves legitimate Anki card CSS byte-for-byte unchanged', () => {
    const css = `.card {
  font-family: arial;
  font-size: 20px;
  text-align: center;
  color: black;
  background-color: white;
}
.cloze { font-weight: bold; color: blue; }
.card.nightMode { color: #ececf1; }
a { color: #2563eb; }
.card::after { content: "<3"; }`;
    expect(sanitizeCss(css)).toBe(css);
  });

  it('leaves CSS without a closing tag untouched, including empty CSS', () => {
    expect(sanitizeCss('')).toBe('');
    expect(sanitizeCss('.card { color: red; }')).toBe('.card { color: red; }');
  });
});
