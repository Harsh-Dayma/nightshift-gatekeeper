Fix SonarQube rule typescript:S3984 at src/services/legacy.ts:51.

Issue message: Throw this error or remove this useless statement.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_6b219edbceba4dcb
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, npx jest
tool: shell, npx jest, failed: exit 1
tool: shell, node ./node_modules/jest/bin/jest.js
tool: shell, node ./node_modules/jest/bin/jest.js, failed: exit 1
tool: read_slice, package.json
tool: shell, npx tsx --test tests/*.test.ts
tool: shell, npx tsx --test tests/*.test.ts, failed: exit 1
tirion: provider retry 1, server error, retrying in 0s, This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.
tool: shell, node ./node_modules/tsx/dist/cli.mjs --test tests/*.test.ts
tool: shell, node ./node_modules/typescript/bin/tsc --noEmit
tool: shell, git status --short
tool: shell, git diff
tool: shell, node ./node_modules/

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T19:02:25.729Z | rule typescript:S1848 | file src/services/legacy.ts:51 | issue AaKSomjIJ7EgO8WESUw8 | outcome FIXED Message: Either remove this useless object instantiation of "Error" or use it. Change: Resolved typescript:S1848 in src/services/legacy.ts:51 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T16:28:24.161Z | rule typescript:S128 | file src/services/legacy.ts:37 | issue AaKSomjIJ7EgO8WESUw7 | outcome FIXED Message: End this switch case with an unconditional break, continue, return or throw statement. Change: Resolved typescript:S128 in src/services/legacy.ts:37 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:54:49.625Z | rule typescript:S1143 | file src/services/legacy.ts:19 | issue AaKSomjIJ7EgO8WESUw5 | outcome FIXED Message: Unsafe usage of ReturnStatement. Change: Resolved typescript:S1143 in src/services/legacy.ts:19 Tests: PASSED Quality gate: OK