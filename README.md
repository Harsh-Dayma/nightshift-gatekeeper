# Nightshift Gatekeeper

An **Omega** agent crew that works a **SonarQube** tech-debt backlog overnight via **Tirion**, refuses to open a PR until every test and the quality gate pass, remembers every attempt in **Omega vector + graph memory**, and hands you an honest **Morning Report** + **Mission Control UI**.

Built for the Future AGI "Night Shift" hackathon (Omega + Tirion, solo build).

- **Live Mission Control UI:** https://harsh-dayma.github.io/nightshift-gatekeeper/ (or run `npm run ui` locally at `http://localhost:4310`)

```
             ┌──────────────────────────── nightshift-gatekeeper ───────────────────────────┐
 SonarQube   │  SCOUT ──▶ FIXER ──▶ VERIFIER ──▶ CHRONICLER ──▶ PR (gh) / Morning Report   │
 (or local   │    │          │           │                                             │
  fallback)  │    │          │           ├─ fail → fix_failed (≤ MAX_FIX_RETRIES) ──┐   │
             │    ▼          ▼           │                └─ still failing ──▶ needs_human
             │  skip risky  Tirion       └─ all 4 gates OK → scan_passed              │   │
             │  issues      (headless)                                                   │
             └───────────────────────────────┬───────────────────────────────────────────┘
                                             ▼
                       Omega memory: SQLite vector store + knowledge graph
```

## The crew (`@future-agi/omega-sdk`)

The four agents are registered on Omega with `createOmega` + `agent` + `tool`, shared workspace memory, and handoffs (`scout → fixer → verifier → chronicler`). Orchestration is deterministic and uses Omega's keyless `echo` model, so **zero LLM tokens are spent on agent chatter**.

| Agent | What it actually does |
|---|---|
| **Scout** | Pulls unresolved SonarQube issues (+ security hotspots). Skips risky work (security hotspots, vulnerabilities, `auth`/`crypto`/`session` paths, security rules) for human review. Consults Omega memory: skips rules that already failed ≥2 times in prior runs, and issues already fixed in a prior run whose PR is still awaiting merge. Ranks the rest by severity + import blast radius + test coverage. |
| **Fixer** | Creates one idempotent branch per issue (`nightshift/<issue>-<rule>`), recalls similar successful fixes from Omega memory into the prompt, writes the prompt to `runs/prompts/`, and invokes **headless Tirion**: `--prompt @file --cd <target> --format result-json --timeout <s> --prompt-permission-mode fail-on-ask`. Exit `75` (provider drop) retries the exact same command; exit `3` drops the stale session and restarts once; retries resume with `--resume <session_id>`. Every raw result is archived under `runs/tirion/`. |
| **Verifier** | Enforces **all four gates** before any PR can exist: (1) `npm test` is green, (2) a SonarQube analysis of the branch was triggered and succeeded, (3) the branch's quality gate is `OK` (polled until decided, never weakened or skipped), (4) the targeted issue is gone on the branch (re-queried by key, and checked for an equivalent issue re-minted at the same line). Failure records evidence and sends the issue back for a retry (`fix_failed`) or to `needs_human`. |
| **Chronicler** | Refuses to act unless the issue reached `scan_passed` with gate `OK`. Opens a PR via `gh` (checks for an existing PR first, so restarts never duplicate PRs), records the outcome as a fix card in Omega memory, appends to `runs/nightshift.jsonl`, writes `MORNING_REPORT.md` (base-branch gate, tokens, provider drops, crash recoveries, skipped, needs-you), and optionally posts to a Discord webhook. |

### State machine

`discovered → triaged → branch_created → fix_attempted → tests_passed → scan_passed → pr_opened → done`

Plus `fix_failed` (retried up to `MAX_FIX_RETRIES`, then `needs_human`), `needs_human`, and `skipped`.

Every transition is written atomically to `runs/state.json` and appended to `runs/nightshift.jsonl` **before** the next action, so a kill at any point loses at most the in-flight command.

### Pull-the-plug crash recovery

- `npm run resume` reloads `runs/state.json`, logs a `resumed` event for each non-terminal issue and continues from the saved step: `branch_created` → Fixer (reusing the branch and `--resume <session>`), `fix_attempted`/`tests_passed` → Verifier (no duplicate edits), `scan_passed`/`pr_opened` → Chronicler (idempotent PR check).
- An intentional `SIGINT`/`SIGTERM` during Tirion leaves the issue at `fix_failed` without consuming a retry.
- `npm run once` / `npm run night` always start a **fresh** run: the previous `state.json` (and morning report) is archived under `runs/archive/`, a new `runId` is minted, and the SQLite memory DB is kept across nights.

## Memory (`@future-agi/omega-memory` 1.8.0)

- **Vector store:** `SqliteVectorMemoryStore` + `createGeminiEmbedder` (`gemini-embedding-001`, 1536 dims, key from `GEMINI_API_KEY` in `.env` only — never hardcoded, never a local Ollama server).
- **Knowledge graph:** `createMemoryGraphIndex` + `memoryRecordGraphSources` over the same records (issue, rule, file, outcome, run), exposed via `expandGraph`.
- **Ontology:** compiled with `compileMemoryOntology` (`src/memory/ontology.ts`).
- **Fix cards:** every attempt writes a card with tags `fix-attempt`, `rule:<rule>`, `file:<file>`, `issue:<key>`, `outcome:fixed|failed|skipped` and metadata (`runId`, `prNumber`, …). Importance 0.85 fixed / 0.95 failed / 0.6 skipped.
- **How it is recalled:** before each fix, the Fixer asks for the top-3 similar *fixed* cards; Scout counts prior failures (skip after 2) and prior fixes (skip re-fixing an unmerged PR); the UI and `npm run memory:ask` query the same store.

### Token frugality

The project is designed to stay free/near-free:

- Omega agents run on the keyless `echo` model — **no chat tokens** for orchestration.
- Without `GEMINI_API_KEY` everything still works: memory falls back to Omega's lexical + graph legs with **zero API calls**.
- With a key, embeddings are deferred and batched: `flushVectors()` makes **one batched embedding request per finished non-skipped issue** and one at shift end; skipped cards ride along in the next batch. Recall makes **no embedding request at all until a fixed card exists**, so a first clean night spends ≈ one tiny embedding request per fixed issue.
- Tirion uses your flat-rate Copilot sign-in, one run per issue attempt (plus retries only on failure).

## Quality gate & the offline fallback

When `SONAR_TOKEN` is configured, the crew talks to **SonarQube Cloud**: `/api/issues/search`, `/api/hotspots/search`, `/api/qualitygates/project_status`, and triggers `sonar-scanner` on each fix branch (token passed via `SONAR_TOKEN` env, never on argv; raw log archived under `runs/sonar/`). The gate condition is SonarQube's own verdict — the crew never edits `sonar-project.properties` or weakens the gate.

When `SONAR_TOKEN` is empty, the crew uses a clearly-labelled **local static scanner fallback** (`mode: "local-static"`) so the whole loop, UI and tests can run offline. It detects the rules seeded in the target repo (loose equality, `var`, unused locals/imports, nested ternaries, nested template literals, `.replace(/ /g, …)`, duplicated literals, empty catch blocks, identical branches, `console.log`, TODO/FIXME → code smells; hardcoded credentials → VULNERABILITY; `Math.random`, regex backtracking → SECURITY_HOTSPOT). Issue keys are content-addressed (`LOCAL-<sha1>`), so a rescan drops exactly the fixed issue. On the base branch, the offline gate is `ERROR` while any non-INFO code smell/bug remains; on a fix branch it follows **Clean-as-You-Code** semantics (OK when the branch introduces no new non-INFO issue vs the base ref). **This fallback is not SonarQube** — evidence, state and reports always show which mode was used.

## Quickstart

Requirements: Node ≥ 22.18 (tested on 24), git. For the real overnight run also: `gh` (authenticated), Tirion (signed in with your Copilot account), SonarQube Cloud project + token, and the SonarScanner CLI.

```bash
npm install
cp .env.example .env          # auto-clones Harsh-Dayma/nightshift-target sandbox; creds only needed for real PRs/scans
npm test                      # 25 tests, fully offline (local scanner + fake Tirion in temp repos)
npm run typecheck

npm run plan                  # dry-run: triage + rank only, writes under .work/dry-run/, never touches the target repo
npm run once -- --no-pr       # offline demo run against the local sandbox (no GitHub PRs opened)
npm run once                  # real run: drain the queue once, opening PRs for verified fixes
npm run night                 # unattended shift: polls for MIN_RUN_HOURS (default 6), hard cap MAX_RUN_HOURS (8)
npm run resume                # continue from runs/state.json after a crash / Ctrl+C
npm run ui                    # Mission Control at http://localhost:4310 (Real + interactive Demo sandbox)
npm run status                # print runs/state.json
npm run report                # regenerate MORNING_REPORT.md from current state + memory
npm run memory:ask -- "S1440 src/lib/format.ts"
```

Useful flags: `run [--dry-run|--plan] [--no-pr] [--hours N] [--minutes N] [--poll-sec N]`, `resume [--no-pr] [--hours N] [--poll-sec N]`, `night [--no-pr]`.
`--no-pr` is for offline demos: verified branches are marked `done` with `prSkipped: true` instead of pretending a PR exists.

### Real-run setup checklist (your own repo or a fork of the sandbox)

1. **GitHub:** `gh auth login` with your account; either fork [`Harsh-Dayma/nightshift-target`](https://github.com/Harsh-Dayma/nightshift-target) into your own GitHub account (`gh repo fork Harsh-Dayma/nightshift-target`) or point at your own repository. Or run `npm run ui` and click **Configure APIs** in the Workbench to save your repo URL, SonarCloud project/token, and API keys directly to `.env`. (For read-only offline/local testing without pushing PRs, `.env.example` already points `TARGET_REPO_URL` at the public `Harsh-Dayma/nightshift-target` sandbox and auto-clones + installs it on first run.)
2. **SonarQube Cloud:** import your target repo, disable *Automatic Analysis* (the crew and the target's CI workflow both run `sonar-scanner` explicitly), set `SONAR_ORGANIZATION` in `.env` and `sonar.organization` in your target repo's `sonar-project.properties`, generate a token → `SONAR_TOKEN`.
3. **Tirion:** install the CLI and sign in with the Copilot account. If it is not on `PATH`, set `TIRION_BIN` to its full path.
4. **SonarScanner CLI:** install it and make sure `sonar-scanner` is on `PATH` (or set `SONAR_SCANNER_BIN`). The Verifier runs it on each fix branch after committing the fix and before polling the gate.
5. **Optional:** `GEMINI_API_KEY` for Gemini embeddings (a free-tier Google AI Studio key is enough), `DISCORD_WEBHOOK_URL` for morning delivery, and `TARGET_TEST_CMD` if your target project doesn't use `npm test`.
6. Verify with `npm run plan`, then start the shift: `npm run night` (or `npm run once` for a single pass, or use the **Mission Control UI** at `http://localhost:4310` for real-time monitoring). Keep the process alive unattended; `Ctrl+C` is safe and `npm run resume` continues.

## Configuration (`.env`)

| Variable | Default | Purpose |
|---|---|---|
| `SONAR_HOST_URL` | `https://sonarcloud.io` | SonarQube Cloud URL |
| `SONAR_TOKEN` | empty | Enables the real SonarQube client/scanner; empty → local-static fallback |
| `SONAR_PROJECT_KEY` | `nightshift-target` | Project key (also the memory workspace id) |
| `SONAR_ORGANIZATION` (or `SONAR_ORG`) | empty | SonarQube Cloud organization key |
| `SONAR_SCANNER_BIN` | `sonar-scanner` | Scanner binary used by the Verifier |
| `SONAR_SCANNER_TIMEOUT_SEC` | `900` | Scanner timeout |
| `TARGET_REPO_URL` | empty | Target repo remote (auto-cloned if `TARGET_REPO_DIR` does not exist) |
| `TARGET_REPO_DIR` | `../nightshift-target` | Local target repo the crew edits |
| `TARGET_BASE_BRANCH` | `main` | Branch the gate lives on and PRs target |
| `TARGET_TEST_CMD` | empty (`npm test`) | Optional custom test command for non-Node or custom stacks |
| `TARGET_COVERAGE_CMD` | empty (`npm run test:coverage`) | Optional custom LCOV/coverage command before Sonar scan |
| `MAX_ISSUES_PER_NIGHT` | `12` | Queue cap per Scout pass |
| `MAX_FIX_RETRIES` (or `MAX_RETRIES`) | `2` | Retries per issue before `needs_human` |
| `TIRION_BIN` | `tirion` | Tirion binary (or test fake) |
| `TIRION_PROMPT_MODE` | `@path` | `@path` writes prompts to `runs/prompts/`; `inline` passes text on argv |
| `TIRION_TIMEOUT_SEC` | `900` | Per-run Tirion timeout |
| `GATE_POLL_TIMEOUT_SEC` / `GATE_POLL_INTERVAL_SEC` | `1200` / `20` | Branch gate polling window |
| `MIN_RUN_HOURS` / `MAX_RUN_HOURS` | `6` / `8` | Night shift minimum duration and hard cap |
| `WATCH_POLL_SEC` | `300` | Poll interval for new work during a night shift |
| `SCOUT_SKIP_RISKY` | `true` | Skip hotspots/vulnerabilities/auth paths |
| `SCOUT_EXTRA_SKIP_RULES` | empty | Comma-separated extra rule ids to skip |
| `GEMINI_API_KEY` | empty | Optional Gemini embeddings for Omega memory |
| `EMBED_MODEL` / `EMBED_DIMENSIONS` | `gemini-embedding-001` / `1536` | Embedding model/length |
| `MEMORY_DB` | `.memory/nightshift.db` | SQLite memory DB (kept across nights) |
| `OMEGA_MODEL` | `echo` | Omega agents' model (keyless by default) |
| `UI_PORT` | `4310` | Mission Control port |
| `DISCORD_WEBHOOK_URL` | empty | Optional morning report delivery |

## Evidence & artifacts

```
runs/
  state.json                 current run checkpoint (atomic writes)
  nightshift.jsonl           append-only event log (every step, gate, scan, resume, heartbeat)
  MORNING_REPORT.md          latest honest morning report
  archive/                   previous runs' state + report (fresh runs archive, never delete history)
  prompts/<issue>-attemptN.md   exact prompt sent to Tirion
  tirion/<issue>-<ts>.json   raw result-json + exit code + outcome
  sonar/<branch>.log         raw sonar-scanner output (token redacted)
.memory/nightshift.db        Omega SQLite memory (fix cards + vectors + graph sources)
```

The Morning Report states the base-branch gate honestly (`gateBefore → gateAfter`): opening PRs does not change the base branch, so it stays `ERROR` until PRs are merged (the report says so). It lists fixed issues with PR links, tests + gate evidence, skipped risky issues, what needs a human, provider drops, degraded embeddings and every crash recovery.

## Tests

`npm test` runs 25 offline tests (`node:test` via `tsx`):

- **State & config:** checkpoint persistence, mid-issue resume without repeats, fresh-run archiving + unique run ids, dry-run path isolation.
- **Scout & memory:** risky filtering, Omega memory/ontology/graph/code-graph construction, recall + prior-failure counting.
- **Verifier:** gate `ERROR` blocks + failed card written + commit-before-scan; polling `NONE → OK`; re-keyed issue at same line fails; sibling issue at another line passes; retry exhaustion → `needs_human`; red tests never scan; Chronicler refuses PR without gate `OK`.
- **Scanner fallback:** stable content-addressed keys, fix removes exactly one key, Clean-as-You-Code branch gate, seeded backlog coverage.
- **End-to-end (fake Tirion + temp git repo):** two issues fixed through all gates with a simulated exit-75 provider drop retried identically; repo left clean on `main` with one commit per branch; memory cards + report verified; second fresh night archives state and skips already-fixed issues without invoking Tirion; crash-resume at `branch_created` uses `--resume <session>` with no duplicate branch/commit; crash-resume at `fix_attempted` goes straight to Verifier; repeated Tirion failures end at `needs_human` after `MAX_FIX_RETRIES` with failed cards and a clean repo.

## Repo layout

```
src/
  cli.ts                 run / night / resume / ui / status / report / memory:ask
  crew.ts                Omega crew registration + state machine loop + night shift polling
  config.ts              .env loader, config, dry-run path isolation
  types.ts               state machine + domain types
  agents/{scout,fixer,verifier,chronicler}.ts
  sources/sonarqube.ts   SonarCloud client + scanner runner + local-static fallback
  tools/{tirion,git}.ts  headless Tirion invocation, git/gh/npm helpers
  memory/{store,ontology,codegraph}.ts
  state/store.ts         atomic checkpoint + append-only event log + archives
  ui/server.ts, ui/public/index.html   Mission Control
  tests/*.test.ts        offline unit + E2E tests
```

Companion repo [`nightshift-target`](https://github.com/Harsh-Dayma/nightshift-target) is the dedicated isolated TypeScript API sandbox (62 passing tests + LCOV coverage, 18 seeded SonarQube Cloud findings including security hotspots/vulnerabilities in `src/auth/session.ts` that Scout quarantines).

> **Note for reviewers inspecting `nightshift-target` PRs (`#1`–`#16`):** Nightshift Gatekeeper's Verifier runs `npm test`, `npm run test:coverage`, and `sonar-scanner` **locally** using `.env`'s `SONAR_TOKEN` (archived in [`runs/sonar/`](runs/sonar/)) before opening each PR — and keeps the PRs unmerged as live overnight proof. On GitHub Actions inside `nightshift-target`, `typecheck` and all 62 tests pass on every PR; only the remote `SonarSource/sonarqube-scan-action` step fails because `SONAR_TOKEN` was intentionally kept in local `.env` rather than added to the sandbox repo's GitHub Secrets. `nightshift-gatekeeper` itself passes all CI checks and SonarCloud Quality Gate `OK` on `main`.

## AI Tools Used

- **Tirion CLI:** Headless code-editing runtime invoked by the Fixer agent (`--format result-json --prompt-permission-mode fail-on-ask --resume <session_id>`) to generate minimal verified patches in the target sandbox.
- **Future AGI Omega (`@future-agi/omega-sdk` & `@future-agi/omega-memory` 1.8.0):** Multi-agent crew registration, handoffs, SQLite vector store, and deterministic knowledge-graph indexing (`OMEGA_MODEL=echo`).
- **Google Gemini Embeddings (`gemini-embedding-001`):** Optional semantic vector recall in Omega memory (gracefully falls back to lexical + graph search when `GEMINI_API_KEY` is unset).
- **Google Antigravity:** AI coding IDE/assistant used during the hackathon to scaffold, debug, audit SonarCloud findings, and build the Mission Control UI + Knowledge Graph explorer.

## License

MIT — see [LICENSE](LICENSE).
