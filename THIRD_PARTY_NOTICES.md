# Third-party notices

This file identifies third-party code and behavioral references used by the project. It supplements the root `LICENSE`, `LICENSE-MIT`, and the individual license texts in `licenses/`. It does not replace those license terms.

## Original application upstream

This project originated as a fork of [`mlynchdev/anki-flashcards-web`](https://github.com/mlynchdev/anki-flashcards-web).

Copyright (c) 2026 Mark Lynch.

Retained upstream portions are licensed under the MIT License. The complete original copyright and permission notice is preserved in [`LICENSE-MIT`](LICENSE-MIT).

## FSRS implementation

[`src/core/fsrs.ts`](src/core/fsrs.ts) retains the FSRS-6 TypeScript port from the original upstream and includes adaptations based on these permissively licensed implementations:

### ts-fsrs

- Project: [open-spaced-repetition/ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)
- Reference version: 5.4.2
- Copyright: Copyright (c) 2026 Open Spaced Repetition
- License: MIT
- License text: [`licenses/MIT.txt`](licenses/MIT.txt)
- Upstream license: [v5.4.2/LICENSE](https://github.com/open-spaced-repetition/ts-fsrs/blob/v5.4.2/LICENSE)

The project uses this implementation as an FSRS-6 reference and development cross-check.

### fsrs-rs

- Project: [open-spaced-repetition/fsrs-rs](https://github.com/open-spaced-repetition/fsrs-rs)
- Reference version: 6.6.2
- Copyright: Copyright (c) 2023, Open Spaced Repetition
- License: BSD 3-Clause
- License text: [`licenses/BSD-3-Clause.txt`](licenses/BSD-3-Clause.txt)
- Upstream license: [v6.6.2/LICENSE](https://github.com/open-spaced-repetition/fsrs-rs/blob/v6.6.2/LICENSE)

In particular, `memoryFromSm2()` follows the `memory_state_from_sm2` conversion in the v6.6.2 Rust implementation. The 17-weight to 21-weight parameter migration is documented in the source and cross-checked against the FSRS implementations.

## Bundled runtime libraries

The following packages are direct runtime dependencies or contribute code to the generated production service worker.

| Package | Version | License | Copyright / attribution |
|---|---:|---|---|
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.4.17 | MPL-2.0 OR Apache-2.0; this project selects the Apache-2.0 option | Cure53 and contributors |
| [fflate](https://github.com/101arrowz/fflate) | 0.8.3 | MIT | Copyright (c) 2026 Arjun Barrett |
| [fzstd](https://github.com/101arrowz/fzstd) | 0.1.1 | MIT | Copyright (c) 2020 Arjun Barrett |
| [idb](https://github.com/jakearchibald/idb) | 8.0.4 | ISC | Copyright (c) 2016 Jake Archibald |
| [Preact](https://github.com/preactjs/preact) | 11.1.0 | MIT | Copyright (c) 2015-present Jason Miller |
| [sql.js](https://github.com/sql-js/sql.js) | 1.15.2 | MIT | Copyright (c) 2017 sql.js authors; see upstream AUTHORS |
| [Workbox](https://github.com/GoogleChrome/workbox) | 7.4.1 | MIT | Copyright 2018 Google LLC |
| [Firebase JS SDK](https://github.com/firebase/firebase-js-sdk) (`firebase/app`, `firebase/auth`) | 13.5.0 | Apache-2.0 | Copyright 2026 Google LLC |

The `sql.js` package embeds SQLite. SQLite is in the public domain; see [sqlite.org/copyright](https://www.sqlite.org/copyright.html).

The `@types/trusted-types` 2.0.7 package is present in the production dependency tree for type declarations and is MIT-licensed.

### Runtime license texts

- MIT: [`licenses/MIT.txt`](licenses/MIT.txt)
- ISC: [`licenses/ISC.txt`](licenses/ISC.txt)
- Apache-2.0: [`licenses/Apache-2.0.txt`](licenses/Apache-2.0.txt)

DOMPurify is dual-licensed under MPL-2.0 or Apache-2.0. This project relies on the Apache-2.0 option and includes that license text above. The Workbox runtime generated into the service worker is covered by the MIT notice listed in the table.

## Development and build dependencies

The complete version and license metadata for the locked dependency graph is recorded in `package-lock.json`. At the time of this audit, all 706 package entries had license metadata. The non-development entries are MIT, ISC, BSD-3-Clause, 0BSD, or Apache-2.0 (including the DOMPurify dual license and Firebase, listed above).

Development-only tooling includes additional license families that are not included in the production application bundle:

- Optional Sharp/libvips platform packages: LGPL-3.0-or-later, with some packages also listing Apache-2.0 and/or MIT.
- Lightning CSS and platform packages: MPL-2.0.
- caniuse-lite: CC-BY-4.0.
- Several command-line tooling packages: BlueOak-1.0.0.
- Other development tools use MIT, ISC, BSD, or Apache-2.0.

These are build, test, or optional platform dependencies. Their presence in the development lockfile does not mean their source or binaries are included in the deployed PWA. The license check script verifies that all lockfile entries have license metadata and that production dependency licenses remain within the reviewed allowlist. Re-run it after dependency updates:

```sh
npm run check:licenses
```

## Anki behavioral reference and trademark

[Anki](https://github.com/ankitects/anki) is licensed under the GNU Affero General Public License, version 3 or later, with separately licensed components documented by its maintainers. The reviewed reference is pinned to Anki commit [`febb91b990ff4f818ca7f7837ace47e51de2f724`](https://github.com/ankitects/anki/commit/febb91b990ff4f818ca7f7837ace47e51de2f724), including [`rslib/src/scheduler/fsrs/memory_state.rs`](https://github.com/ankitects/anki/blob/febb91b990ff4f818ca7f7837ace47e51de2f724/rslib/src/scheduler/fsrs/memory_state.rs).

The TypeScript scheduler is a separate implementation written to reproduce Anki scheduling behavior. In particular, `memoryFromRevlog()` implements the same truncated-history and memory-state reconstruction behavior using a different TypeScript data flow from Anki's Rust implementation. The reviewed repository contains no vendored Anki source files or verbatim Anki code. Anki is a behavioral reference, not a code dependency. This is a provenance finding, not a legal opinion on every possible non-literal adaptation; any future source-level reuse from Anki requires a separate AGPL review before it is added.

Anki is a trademark of Ankitects Pty Ltd. Flashcards is an independent project and is not affiliated with or endorsed by Ankitects. The application uses Anki-related names only to describe file-format and scheduling compatibility; it does not use Anki's name or logo as its product branding.

## Project licenses

- Original upstream portions: [MIT](LICENSE-MIT).
- The combined project and new contributions: [GNU GPL-3.0-only](LICENSE).

This notice is an attribution and dependency record, not a legal opinion or certification of every possible distribution scenario.
