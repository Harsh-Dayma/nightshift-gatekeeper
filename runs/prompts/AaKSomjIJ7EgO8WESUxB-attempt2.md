Fix SonarQube rule typescript:S7727 at src/services/legacy.ts:70.

Issue message: Do not pass function `parseInt` directly to `.map(…)`.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_ddcb6da19712529b
tool: read_slice, src/services/legacy.ts
tool: grep, parseFlags
tool: read_slice, tests/legacy.test.ts
tool: apply_patch, src/services/legacy.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, npx mocha
tool: shell, npx mocha, failed: exit 1
tool: shell, node node_modules/mocha/bin/mocha
tool: shell, node node_modules/mocha/bin/mocha, failed: exit 1
permission: shell, denied under fail-on-ask: This command needs your approval: runs a command whose effect cannot be statically bounded (command/process substitution, eval/exec, an inline-code interpreter, a runner handed code or told by an option what to run, a fetch piped to a shell, or PowerShell that runs code its words do not show)
permission: denied once: the selected --prompt

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T18:56:10.548Z | rule typescript:S2871 | file src/services/legacy.ts:66 | issue AaKSomjIJ7EgO8WESUxA | outcome FIXED Message: Provide a compare function that depends on "String.localeCompare", to reliably sort elements alphabetically. Change: Resolved typescript:S2871 in src/services/legacy.ts:66 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T19:06:54.696Z | rule typescript:S6959 | file src/services/legacy.ts:62 | issue AaKSomjIJ7EgO8WESUw_ | outcome FIXED Message: Add an initial value to this "reduce()" call. Change: Resolved typescript:S6959 in src/services/legacy.ts:62 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:54:49.625Z | rule typescript:S1143 | file src/services/legacy.ts:19 | issue AaKSomjIJ7EgO8WESUw5 | outcome FIXED Message: Unsafe usage of ReturnStatement. Change: Resolved typescript:S1143 in src/services/legacy.ts:19 Tests: PASSED Quality gate: OK