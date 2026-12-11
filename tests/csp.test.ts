import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The Content-Security-Policy lives in a <meta> tag in index.html: GitHub Pages
// sends no custom HTTP headers, so there is no header to test. These tests pin
// the policy so a future edit cannot silently widen it (in particular, no
// 'unsafe-inline' or 'unsafe-eval' in script-src).
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function policy(): Map<string, string[]> {
  const match = html.match(
    /<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/,
  );
  expect(match, 'index.html must contain a meta Content-Security-Policy tag').not.toBeNull();
  return new Map(
    match![1]
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [name, ...sources] = d.split(/\s+/);
        return [name, sources] as [string, string[]];
      }),
  );
}

describe('Content-Security-Policy', () => {
  it('allows no inline scripts and no script eval', () => {
    const directives = policy();
    // 'wasm-unsafe-eval' is only for sql.js WebAssembly compilation; the app
    // itself is a Vite bundle loaded from same-origin scripts.
    expect(directives.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  });

  it("allows 'unsafe-inline' for styles only, for CardView's shadow-DOM <style>", () => {
    const directives = policy();
    expect(directives.get('style-src')).toEqual(["'self'", "'unsafe-inline'"]);
  });

  it('allows media object URLs and embedded/external card media', () => {
    const directives = policy();
    // blob: for IndexedDB media rewritten to object URLs; data: for embedded
    // data-URI media in card fields; https: for external media referenced by
    // imported decks (CardView leaves those srcs untouched).
    expect(directives.get('img-src')).toEqual(['\'self\'', 'blob:', 'data:', 'https:']);
    expect(directives.get('media-src')).toEqual(['\'self\'', 'blob:', 'data:', 'https:']);
  });

  it('keeps network, plugins, and frames same-origin or off', () => {
    const directives = policy();
    // connect-src allows 'self' plus the three Firebase hosts the JS SDK
    // needs: identitytoolkit.googleapis.com for Auth sign-in/sign-up,
    // securetoken.googleapis.com for ID-token refresh, and
    // firestore.googleapis.com for Firestore reads/writes. No other
    // third-party hosts are allowed; object-src and frame-src stay off.
    expect(directives.get('connect-src')).toEqual([
      "'self'",
      'https://identitytoolkit.googleapis.com',
      'https://securetoken.googleapis.com',
      'https://firestore.googleapis.com',
    ]);
    expect(directives.get('object-src')).toEqual(["'none'"]);
    expect(directives.get('frame-src')).toEqual(["'none'"]);
    expect(directives.get('base-uri')).toEqual(["'self'"]);
  });
});
