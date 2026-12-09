// Fails the build if anything that looks like private deck data ended up in dist/.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const banned = /\.(db|sqlite|apkg|colpkg|anki2|anki21b?)$/i;
const bad = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (banned.test(name) || /(^|\/)cards\//.test(p.slice('dist/'.length))) bad.push(p);
  }
})('dist');
if (bad.length) {
  console.error('Refusing to ship deck data in dist/:\n' + bad.join('\n'));
  process.exit(1);
}
// GitHub Pages sends no custom HTTP headers, so the meta tag in index.html is
// the only Content-Security-Policy mechanism. Fail the build if Vite ever
// drops it from the built output.
if (!readFileSync('dist/index.html', 'utf8').includes('http-equiv="Content-Security-Policy"')) {
  console.error('Refusing to ship dist/index.html without a Content-Security-Policy meta tag.');
  process.exit(1);
}
console.log('dist check passed: no deck data files');
