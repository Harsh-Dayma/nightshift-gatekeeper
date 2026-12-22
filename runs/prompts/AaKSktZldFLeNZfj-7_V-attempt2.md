Fix SonarQube rule typescript:S3516 at src/services/orders.ts:101.

Issue message: Refactor this function to not always return the same value.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_de7204500e0ee0d5
tool: read_slice, src/services/orders.ts
tool: reference_search, orderLabel
tool: read_slice, tests/orders.test.ts
tool: apply_patch, src/services/orders.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, npm test
tool: shell, npm test, failed: exit 1
permission: shell, denied under fail-on-ask: This command needs your approval: runs a command whose effect cannot be statically bounded (command/process substitution, eval/exec, an inline-code interpreter, a runner handed code or told by an option what to run, a fetch piped to a shell, or PowerShell that runs code its words do not show)
permission: denied once: the selected --prompt-permission-mode denied this request; choose allow-and-record or auto-approve-ask to allow eligible 

Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T16:28:24.161Z | rule typescript:S128 | file src/services/legacy.ts:37 | issue AaKSomjIJ7EgO8WESUw7 | outcome FIXED Message: End this switch case with an unconditional break, continue, return or throw statement. Change: Resolved typescript:S128 in src/services/legacy.ts:37 Tests: PASSED Quality gate: OK