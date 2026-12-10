# Third-party notices

This project includes or adapts code from the projects listed below. The notices here supplement the individual license files in this repository. They do not replace those license terms.

## Original application upstream

The project originated as a fork of `mlynchdev/anki-flashcards-web`.

Copyright (c) 2026 Mark Lynch

The retained upstream portions are licensed under the MIT License. The complete copyright and permission notice is preserved in [LICENSE-MIT](LICENSE-MIT).

## FSRS implementation

The FSRS-6 implementation in `src/core/fsrs.ts` is an independent TypeScript implementation informed by the FSRS algorithm and code in the following projects. The repository source identifies both projects as implementation references. The exact line-by-line provenance of every function has not yet been established; this notice records the upstream projects and licenses pending that final provenance review.

### ts-fsrs

Copyright (c) 2026 Open Spaced Repetition

Source: https://github.com/open-spaced-repetition/ts-fsrs  
Version used for development cross-checks: 5.4.2  
License: MIT

The MIT license permits use, copying, modification, and distribution subject to preservation of the copyright and permission notice. The complete license is available at https://github.com/open-spaced-repetition/ts-fsrs/blob/v5.4.2/LICENSE.

### fsrs-rs

Copyright (c) 2023, Open Spaced Repetition

Source: https://github.com/open-spaced-repetition/fsrs-rs  
Version referenced by the implementation comments: 6.6.2  
License: BSD 3-Clause

The BSD 3-Clause license permits use, copying, modification, and distribution subject to preservation of the copyright notice, conditions, and disclaimer. The complete license is available at https://github.com/open-spaced-repetition/fsrs-rs/blob/v6.6.2/LICENSE.

## npm dependencies

Dependency versions and license metadata are recorded in `package-lock.json`. The direct runtime and development dependencies include packages distributed under MIT, BSD, ISC, Apache-2.0, and other permissive licenses. Their upstream license files and notices remain authoritative. This project does not claim copyright over third-party dependency code.

For a release, regenerate and review a complete dependency attribution report from the lockfile and include any required license texts or notices in the distributed materials. Package metadata alone is not a substitute for reviewing the actual license terms of each dependency.
