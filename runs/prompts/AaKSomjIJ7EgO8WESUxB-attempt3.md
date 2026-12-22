Fix SonarQube rule typescript:S7727 at src/services/legacy.ts:70.

Issue message: Do not pass function `parseInt` directly to `.map(…)`.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_ddcb6da19712529b
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: read_slice, package.json
tool: shell, node --import tsx --test tests/*.test.ts
tool: shell, npx tsc --noEmit
tool: shell, npx tsc --noEmit, failed: exit 1
tool: shell, node ./node_modules/typescript/bin/tsc --noEmit
tool: shell, git diff
tool: shell, node ./node_modules/typescript/bin/tsc --noEmit
tool: shell, node --import tsx --test tests/*.test.ts
tirion: Waiting for the memory pass to end; ctrl+c stops waiting and closes the session
tirion: incomplete after 41s, 8 tool calls, 2 failed, 1 file, gemini-3.5-flash-lite, 170,414 input and 397 output tokens, $0.02, session sess_ddcb6da19712529b
warning: stopped early because the model did not produce a usable result after retrying. Complet

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T18:56:10.548Z | rule typescript:S2871 | file src/services/legacy.ts:66 | issue AaKSomjIJ7EgO8WESUxA | outcome FIXED Message: Provide a compare function that depends on "String.localeCompare", to reliably sort elements alphabetically. Change: Resolved typescript:S2871 in src/services/legacy.ts:66 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:06:54.696Z | rule typescript:S6959 | file src/services/legacy.ts:62 | issue AaKSomjIJ7EgO8WESUw_ | outcome FIXED Message: Add an initial value to this "reduce()" call. Change: Resolved typescript:S6959 in src/services/legacy.ts:62 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:54:49.625Z | rule typescript:S1143 | file src/services/legacy.ts:19 | issue AaKSomjIJ7EgO8WESUw5 | outcome FIXED Message: Unsafe usage of ReturnStatement. Change: Resolved typescript:S1143 in src/services/legacy.ts:19 Tests: PASSED Quality gate: OK