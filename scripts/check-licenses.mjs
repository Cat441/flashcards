import { readFileSync } from 'node:fs';

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const packages = lock.packages ?? {};
const entries = Object.entries(packages).filter(([path]) => path !== '');

const missing = entries.filter(([, pkg]) => !pkg.license);
if (missing.length) {
  throw new Error(`Missing license metadata for: ${missing.map(([path]) => path).join(', ')}`);
}

const reviewedProductionLicenses = new Set([
  'MIT',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Apache-2.0',
  '(MPL-2.0 OR Apache-2.0)',
  'MIT OR Apache-2.0',
  '(MIT OR CC0-1.0)',
  'CC0-1.0',
  '0BSD',
  'Unlicense',
]);
const production = entries.filter(([, pkg]) => pkg.dev !== true);
const unreviewedProduction = production.filter(([, pkg]) => !reviewedProductionLicenses.has(pkg.license));
if (unreviewedProduction.length) {
  throw new Error(
    `Unreviewed production licenses: ${unreviewedProduction.map(([path, pkg]) => `${path} (${pkg.license})`).join(', ')}`,
  );
}

// These packages are named in THIRD_PARTY_NOTICES.md or contribute code to the
// generated service worker / FSRS implementation. Version changes require a
// deliberate notice review rather than silently inheriting old attribution.
const expected = {
  'dompurify': ['3.4.17', '(MPL-2.0 OR Apache-2.0)'],
  'fflate': ['0.8.3', 'MIT'],
  'fzstd': ['0.1.1', 'MIT'],
  'idb': ['8.0.4', 'ISC'],
  'preact': ['11.1.0', 'MIT'],
  'sql.js': ['1.15.2', 'MIT'],
  'ts-fsrs': ['5.4.2', 'MIT'],
  'workbox-build': ['7.4.1', 'MIT'],
  'workbox-window': ['7.4.1', 'MIT'],
};

for (const [name, [version, license]] of Object.entries(expected)) {
  const pkg = packages[`node_modules/${name}`];
  if (!pkg || pkg.version !== version || pkg.license !== license) {
    throw new Error(
      `${name} notice is stale: expected ${version} (${license}), found ${pkg?.version ?? 'missing'} (${pkg?.license ?? 'missing'}).`,
    );
  }
}

console.log(`License metadata present for all ${entries.length} locked packages.`);
console.log(`Production license allowlist passed for ${production.length} packages.`);
console.log(`Third-party notice versions verified for ${Object.keys(expected).length} packages.`);
