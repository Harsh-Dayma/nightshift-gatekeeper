Fix SonarQube rule typescript:S2871 at src/services/legacy.ts:66.

Issue message: Provide a compare function that depends on "String.localeCompare", to reliably sort elements alphabetically.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_c00c7cb1ddfcd645
tool: read_slice, src/services/legacy.ts
tool: grep, sortedNames
tool: read_slice, tests/legacy.test.ts
tool: apply_patch, src/services/legacy.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, npm test
tool: shell, npm test, failed: exit 1
permission: shell, denied under fail-on-ask: This command needs your approval: runs a command whose effect cannot be statically bounded (command/process substitution, eval/exec, an inline-code interpreter, a runner handed code or told by an option what to run, a fetch piped to a shell, or PowerShell that runs code its words do not show)
permission: denied once: the selected --prompt-permission-mode denied this request; choose allow-and-record or auto-approve-ask to allow eligible requests; t

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T18:50:41.297Z | rule typescript:S3516 | file src/services/orders.ts:101 | issue AaKSktZldFLeNZfj-7_V | outcome FIXED Message: Refactor this function to not always return the same value. Change: Resolved typescript:S3516 in src/services/orders.ts:101 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:54:49.625Z | rule typescript:S1143 | file src/services/legacy.ts:19 | issue AaKSomjIJ7EgO8WESUw5 | outcome FIXED Message: Unsafe usage of ReturnStatement. Change: Resolved typescript:S1143 in src/services/legacy.ts:19 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T16:28:24.161Z | rule typescript:S128 | file src/services/legacy.ts:37 | issue AaKSomjIJ7EgO8WESUw7 | outcome FIXED Message: End this switch case with an unconditional break, continue, return or throw statement. Change: Resolved typescript:S128 in src/services/legacy.ts:37 Tests: PASSED Quality gate: OK