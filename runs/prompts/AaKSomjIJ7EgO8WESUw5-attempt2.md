Fix SonarQube rule typescript:S1143 at src/services/legacy.ts:19.

Issue message: Unsafe usage of ReturnStatement.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_ef307528551662fd
tool: read_slice, src/services/legacy.ts
tool: grep, parseCount
tool: read_slice, tests/legacy.test.ts
tirion: provider retry 1, server error, retrying in 0s, This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.
tool: apply_patch, src/services/legacy.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, node --test
tool: shell, npm run build
tool: shell, npm run build, failed: exit 1
tool: shell, npx tsc --noEmit
tool: shell, npx tsc --noEmit, failed: exit 1
tool: shell, node ./node_modules/typescript/bin/tsc --noEmit
tool: diff_context
tool: shell, node ./node_modules/typescript/bin/tsc --noEmit
tool: shell, node --test
tirion: Waiting for the memory pass to end; ctrl+c

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T16:28:24.161Z | rule typescript:S128 | file src/services/legacy.ts:37 | issue AaKSomjIJ7EgO8WESUw7 | outcome FIXED Message: End this switch case with an unconditional break, continue, return or throw statement. Change: Resolved typescript:S128 in src/services/legacy.ts:37 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:50:41.297Z | rule typescript:S3516 | file src/services/orders.ts:101 | issue AaKSktZldFLeNZfj-7_V | outcome FIXED Message: Refactor this function to not always return the same value. Change: Resolved typescript:S3516 in src/services/orders.ts:101 Tests: PASSED Quality gate: OK