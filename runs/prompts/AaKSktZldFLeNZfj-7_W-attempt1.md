Fix SonarQube rule typescript:S3923 at src/services/orders.ts:102.

Issue message: Remove this conditional structure or edit its code blocks so that they're not all the same.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T18:50:41.297Z | rule typescript:S3516 | file src/services/orders.ts:101 | issue AaKSktZldFLeNZfj-7_V | outcome FIXED Message: Refactor this function to not always return the same value. Change: Resolved typescript:S3516 in src/services/orders.ts:101 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:00:23.712Z | rule typescript:S1862 | file src/services/legacy.ts:28 | issue AaKSomjIJ7EgO8WESUw6 | outcome FIXED Message: This condition is covered by the one on line 26 Change: Resolved typescript:S1862 in src/services/legacy.ts:28 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:04:59.758Z | rule typescript:S3984 | file src/services/legacy.ts:51 | issue AaKSomjIJ7EgO8WESUw9 | outcome FIXED Message: Throw this error or remove this useless statement. Change: Resolved typescript:S3984 in src/services/legacy.ts:51 Tests: PASSED Quality gate: OK