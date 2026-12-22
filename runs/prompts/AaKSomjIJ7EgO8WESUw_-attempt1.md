Fix SonarQube rule typescript:S6959 at src/services/legacy.ts:62.

Issue message: Add an initial value to this "reduce()" call.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T16:28:24.161Z | rule typescript:S128 | file src/services/legacy.ts:37 | issue AaKSomjIJ7EgO8WESUw7 | outcome FIXED Message: End this switch case with an unconditional break, continue, return or throw statement. Change: Resolved typescript:S128 in src/services/legacy.ts:37 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:04:59.758Z | rule typescript:S3984 | file src/services/legacy.ts:51 | issue AaKSomjIJ7EgO8WESUw9 | outcome FIXED Message: Throw this error or remove this useless statement. Change: Resolved typescript:S3984 in src/services/legacy.ts:51 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:56:10.548Z | rule typescript:S2871 | file src/services/legacy.ts:66 | issue AaKSomjIJ7EgO8WESUxA | outcome FIXED Message: Provide a compare function that depends on "String.localeCompare", to reliably sort elements alphabetically. Change: Resolved typescript:S2871 in src/services/legacy.ts:66 Tests: PASSED Quality gate: OK