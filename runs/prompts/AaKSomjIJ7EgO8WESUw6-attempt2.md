Fix SonarQube rule typescript:S1862 at src/services/legacy.ts:28.

Issue message: This condition is covered by the one on line 26

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_40552d0771f132a2
tool: read_slice, src/services/legacy.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, node node_modules/jest/bin/jest.js
tool: shell, node node_modules/jest/bin/jest.js, failed: exit 1
tool: shell, npm run test
tool: shell, npm run test, failed: exit 1
tool: shell, npx jest
tool: shell, npx jest, failed: exit 1
permission: shell, denied under fail-on-ask: This command needs your approval: runs a command whose effect cannot be statically bounded (command/process substitution, eval/exec, an inline-code interpreter, a runner handed code or told by an option what to run, a fetch piped to a shell, or PowerShell that runs code its words do not show)
permission: denied once: the selected --prompt-permission-mode denied this request

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T18:54:49.625Z | rule typescript:S1143 | file src/services/legacy.ts:19 | issue AaKSomjIJ7EgO8WESUw5 | outcome FIXED Message: Unsafe usage of ReturnStatement. Change: Resolved typescript:S1143 in src/services/legacy.ts:19 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T16:28:24.161Z | rule typescript:S128 | file src/services/legacy.ts:37 | issue AaKSomjIJ7EgO8WESUw7 | outcome FIXED Message: End this switch case with an unconditional break, continue, return or throw statement. Change: Resolved typescript:S128 in src/services/legacy.ts:37 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:58:49.058Z | rule typescript:S1656 | file src/services/legacy.ts:8 | issue AaKSomjIJ7EgO8WESUw4 | outcome FIXED Message: 'normalized' is assigned to itself. Change: Resolved typescript:S1656 in src/services/legacy.ts:8 Tests: PASSED Quality gate: OK