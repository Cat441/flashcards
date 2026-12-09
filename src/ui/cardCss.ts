/**
 * Defence for untrusted note-type CSS (imported .apkg decks, user-editable
 * CSS field) against breaking out of a <style> element.
 *
 * CardView sets the CSS via a <style> text node, so a breakout sequence
 * could not execute there; this is a second layer that neutralises the
 * sequence in the CSS string itself, keeping it safe even if it were ever
 * embedded in an HTML template again.
 *
 * The `/` is backslash-escaped, which is a valid CSS escape (e.g. inside a
 * `content: "..."` string), so legitimate CSS is otherwise returned
 * byte-for-byte unchanged.
 */
export function sanitizeCss(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style');
}
