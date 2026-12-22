Fix SonarQube rule typescript:S3981 at src/services/legacy.ts:78.

Issue message: Fix this expression; length of "items" is always greater or equal to zero.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_6457d0469c3bf8c5
tool: read_slice, src/services/legacy.ts
tool: grep, hasItems
tool: read_slice, tests/legacy.test.ts
tirion: provider retry 1, server error, retrying in 0s, This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.
tool: apply_patch, src/services/legacy.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, node node_modules/mocha/bin/mocha
tool: shell, node node_modules/mocha/bin/mocha, failed: exit 1
tool: shell, npx mocha
tool: shell, npx mocha, failed: exit 1
permission: shell, denied under fail-on-ask: This command needs your approval: runs a command whose effect cannot be statically bounded (command/process subs

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T19:04:59.758Z | rule typescript:S3984 | file src/services/legacy.ts:51 | issue AaKSomjIJ7EgO8WESUw9 | outcome FIXED Message: Throw this error or remove this useless statement. Change: Resolved typescript:S3984 in src/services/legacy.ts:51 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:06:54.696Z | rule typescript:S6959 | file src/services/legacy.ts:62 | issue AaKSomjIJ7EgO8WESUw_ | outcome FIXED Message: Add an initial value to this "reduce()" call. Change: Resolved typescript:S6959 in src/services/legacy.ts:62 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:00:23.712Z | rule typescript:S1862 | file src/services/legacy.ts:28 | issue AaKSomjIJ7EgO8WESUw6 | outcome FIXED Message: This condition is covered by the one on line 26 Change: Resolved typescript:S1862 in src/services/legacy.ts:28 Tests: PASSED Quality gate: OK