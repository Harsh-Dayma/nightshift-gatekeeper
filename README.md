# Nightshift Gatekeeper

An **Omega** agent crew that works a **SonarQube** tech-debt backlog overnight via **Tirion**, refuses to open a PR until tests and the quality gate pass, remembers every attempt in **Omega vector + graph memory**, and serves a crisp **Mission Control UI** + honest **Morning Report**.

## Architecture

```
SCOUT (Planner) ──▶ FIXER (Tirion) ──▶ VERIFIER (4-Gate Check) ──▶ CHRONICLER (PR + Report)
      │                    ▲                       │
      │                    └─── retry (<= 2) ──────┘
      ▼                                            ▼
  [skip risky]                              [needs_human]
```

### The 4 Agents (`@future-agi/omega-sdk`)
1. **Scout** — Queries SonarQube Cloud (or local static scanner fallback), filters out security hotspots / `auth` / `crypto` paths, checks Omega memory for prior repeated failures, and ranks issues by severity and AST import blast radius.
2. **Fixer** — Recalls top-3 similar past fixes from `@future-agi/omega-memory` (`SqliteVectorMemoryStore` + `createGeminiEmbedder`), creates an isolated branch, and invokes headless **Tirion** (`--format result-json --prompt-permission-mode fail-on-ask`, with exit-75 retry and `--resume <session_id>`).
3. **Verifier** — Enforces all four gates before any PR can open:
   - `npm test` green in the target repo
   - SonarQube scan checked
   - `GET /api/qualitygates/project_status` === `OK`
   - Targeted issue key is resolved
4. **Chronicler** — Opens PR via `gh` (idempotent check to prevent duplicates), appends to `runs/nightshift.jsonl`, writes `MORNING_REPORT.md`, and optionally notifies Discord.

### Pull-the-Plug Crash Recovery
Every state transition is checkpointed atomically to `runs/state.json` and appended to `runs/nightshift.jsonl`. Killing the process mid-issue and running `npm run resume` picks up from the exact saved step without repeating completed work or opening duplicate PRs.

## Quickstart

```bash
npm install
cp .env.example .env
npm test
```

### Launch the Mission Control UI
```bash
npm run ui
# Open http://localhost:4310
```

### Run the Crew
```bash
# Dry run (exercises Scout, Memory, CodeGraph, Verifier, Report)
node dist/cli.js run --dry-run

# Full unattended run (e.g. 6-hour shift)
node dist/cli.js run --hours 6

# Resume after crash / pull-the-plug
npm run resume

# Query Omega vector + graph memory
npm run memory:ask -- "S1440"
```

## License

MIT
