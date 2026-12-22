Fix SonarQube rule typescript:S7773 at src/services/legacy.ts:70.

Issue message: Prefer `Number.parseInt` over `parseInt`.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_cc3f4052568f11b3
tool: read_slice, src/services/legacy.ts
tool: apply_patch, src/services/legacy.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, npx jest
tool: shell, npx jest, failed: exit 1
tool: shell, node node_modules/jest/bin/jest.js
tool: shell, node node_modules/jest/bin/jest.js, failed: exit 1
tool: shell, node ./node_modules/jest/bin/jest
tool: shell, node ./node_modules/jest/bin/jest, failed: exit 1
tool: glob, *jest*
tool: read_slice, package.json
tool: shell, npx tsx --test tests/*.test.ts
tool: shell, npx tsx --test tests/*.test.ts, failed: exit 1
tool: shell, node ./node_modules/tsx/dist/cli.mjs --test tests/*.test.ts
tool: shell, node ./node_modules/typescript/bin/tsc --noEmit
tool: shell, git status --short
tirion: Waiting f

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T19:25:15.410Z | rule typescript:S7773 | file src/services/legacy.ts:57 | issue AaKSomjIJ7EgO8WESUw- | outcome FIXED Message: Prefer `Number.parseInt` over `parseInt`. Change: Resolved typescript:S7773 in src/services/legacy.ts:57 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:09:05.346Z | rule typescript:S7727 | file src/services/legacy.ts:70 | issue AaKSomjIJ7EgO8WESUxB | outcome FIXED Message: Do not pass function `parseInt` directly to `.map(…)`. Change: Resolved typescript:S7727 in src/services/legacy.ts:70 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:14:36.440Z | rule typescript:S2688 | file src/services/legacy.ts:82 | issue AaKSomjIJ7EgO8WESUxF | outcome FIXED Message: Use the isNaN function to compare with NaN. Change: Resolved typescript:S2688 in src/services/legacy.ts:82 Tests: PASSED Quality gate: OK