Fix SonarQube rule typescript:S7773 at src/services/legacy.ts:70.

Issue message: Prefer `Number.parseInt` over `parseInt`.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T19:25:15.410Z | rule typescript:S7773 | file src/services/legacy.ts:57 | issue AaKSomjIJ7EgO8WESUw- | outcome FIXED Message: Prefer `Number.parseInt` over `parseInt`. Change: Resolved typescript:S7773 in src/services/legacy.ts:57 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:09:05.346Z | rule typescript:S7727 | file src/services/legacy.ts:70 | issue AaKSomjIJ7EgO8WESUxB | outcome FIXED Message: Do not pass function `parseInt` directly to `.map(…)`. Change: Resolved typescript:S7727 in src/services/legacy.ts:70 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:14:36.440Z | rule typescript:S2688 | file src/services/legacy.ts:82 | issue AaKSomjIJ7EgO8WESUxF | outcome FIXED Message: Use the isNaN function to compare with NaN. Change: Resolved typescript:S2688 in src/services/legacy.ts:82 Tests: PASSED Quality gate: OK