Fix SonarQube rule typescript:S1764 at src/services/legacy.ts:74.

Issue message: Correct one of the identical sub-expressions on both sides of operator "<="

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_7168474537e7dc30
tool: read_slice, src/services/legacy.ts
tool: glob, *legacy*
tool: read_slice, tests/legacy.test.ts
tool: apply_patch, src/services/legacy.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, node --test
tool: shell, git diff
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: read_slice, package.json
tirion: provider retry 1, server error, retrying in 0s, This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.
tool: shell, npx tsx --test tests/*.test.ts
tool: shell, npx tsx --test tests/*.test.ts, failed: exit 1
tool: shell, node --import tsx --test tests/*.test.ts
tirion: Waiting for the memory pa

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T19:00:23.712Z | rule typescript:S1862 | file src/services/legacy.ts:28 | issue AaKSomjIJ7EgO8WESUw6 | outcome FIXED Message: This condition is covered by the one on line 26 Change: Resolved typescript:S1862 in src/services/legacy.ts:28 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:04:59.758Z | rule typescript:S3984 | file src/services/legacy.ts:51 | issue AaKSomjIJ7EgO8WESUw9 | outcome FIXED Message: Throw this error or remove this useless statement. Change: Resolved typescript:S3984 in src/services/legacy.ts:51 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:54:49.625Z | rule typescript:S1143 | file src/services/legacy.ts:19 | issue AaKSomjIJ7EgO8WESUw5 | outcome FIXED Message: Unsafe usage of ReturnStatement. Change: Resolved typescript:S1143 in src/services/legacy.ts:19 Tests: PASSED Quality gate: OK