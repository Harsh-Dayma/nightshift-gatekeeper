Fix SonarQube rule typescript:S1656 at src/services/legacy.ts:8.

Issue message: 'normalized' is assigned to itself.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): tirion: session sess_05c1ea3b99bac535
tool: read_slice, src/services/legacy.ts
tool: shell, npm test
tool: shell, npm test, failed: exit 1
tool: shell, npx jest
tool: shell, npx jest, failed: exit 1
tool: diff_context
tirion: Waiting for the memory pass to end; ctrl+c stops waiting and closes the session
tirion: incomplete after 46s, 4 tool calls, 2 failed, 1 file, gemini-3.5-flash-lite, 99,450 input and 586 output tokens, $0.01, session sess_05c1ea3b99bac535
warning: stopped early because the model did not produce a usable result after retrying. Completion recovery stopped: the check still fails after one request, with no file changed since. The check `shell: npx jest` still fails, continue it in the session with `tirion --resume sess_05c1ea3b99bac535`


Similar past fixes recalled from Omega memory:
- Fix attempt 2026-12-21T18:54:49.625Z | rule typescript:S1143 | file src/services/legacy.ts:19 | issue AaKSomjIJ7EgO8WESUw5 | outcome FIXED Message: Unsafe usage of ReturnStatement. Change: Resolved typescript:S1143 in src/services/legacy.ts:19 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T18:56:10.548Z | rule typescript:S2871 | file src/services/legacy.ts:66 | issue AaKSomjIJ7EgO8WESUxA | outcome FIXED Message: Provide a compare function that depends on "String.localeCompare", to reliably sort elements alphabetically. Change: Resolved typescript:S2871 in src/services/legacy.ts:66 Tests: PASSED Quality gate: OK
- Fix attempt 2026-12-21T16:28:24.161Z | rule typescript:S128 | file src/services/legacy.ts:37 | issue AaKSomjIJ7EgO8WESUw7 | outcome FIXED Message: End this switch case with an unconditional break, continue, return or throw statement. Change: Resolved typescript:S128 in src/services/legacy.ts:37 Tests: PASSED Quality gate: OK