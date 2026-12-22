Fix SonarQube rule typescript:S2688 at src/services/legacy.ts:82.

Issue message: Use the isNaN function to compare with NaN.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T18:56:10.548Z | rule typescript:S2871 | file src/services/legacy.ts:66 | issue AaKSomjIJ7EgO8WESUxA | outcome FIXED Message: Provide a compare function that depends on "String.localeCompare", to reliably sort elements alphabetically. Change: Resolved typescript:S2871 in src/services/legacy.ts:66 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:09:05.346Z | rule typescript:S7727 | file src/services/legacy.ts:70 | issue AaKSomjIJ7EgO8WESUxB | outcome FIXED Message: Do not pass function `parseInt` directly to `.map(…)`. Change: Resolved typescript:S7727 in src/services/legacy.ts:70 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:00:23.712Z | rule typescript:S1862 | file src/services/legacy.ts:28 | issue AaKSomjIJ7EgO8WESUw6 | outcome FIXED Message: This condition is covered by the one on line 26 Change: Resolved typescript:S1862 in src/services/legacy.ts:28 Tests: PASSED Quality gate: OK