# How to test

Two ways: the automated suites, and checking the runaway breaker by hand. All model traffic in both is mocked or
faked. **No paid provider key is needed.**

Commands are shown for Git Bash, macOS and Linux. In PowerShell, set variables with `$env:NAME='value'`.

## Requirements

| For | Needs |
|---|---|
| Everything | Docker running, `npm install` and `npm run build` done once |
| CLI tests and `tokenistt` | Node.js 22.13+ |
| `demo:claude` | `claude` (Claude Code) on the PATH |

## 1. Automated tests

```bash
npm run dev:deps                     # Postgres :5433 and Redis :6380 in Docker
export DATABASE_URL=postgres://tokenistt:tokenistt@localhost:5433/tokenistt REDIS_URL=redis://localhost:6380
npm run migrate

npm run typecheck && npm run build
npm test                             # unit and integration tests, all workspaces
npm run test:e2e -w apps/gateway     # real gateway over HTTP, including both SDKs
npm run test:e2e -w cli              # real CLI against a real gateway
```

Without `DATABASE_URL` the database tests are **skipped**, not failed. Without `REDIS_URL` the Redis store tests are
skipped. Check the skip count before trusting a green run.

Results on 2026-12-01 (Windows 11, Node 24). CI runs Node 20 and has not run on this branch yet.

| Suite | Result |
|---|---|
| Gateway | 403 passed, 0 failed |
| CLI | 482 passed, 0 failed, 3 skipped |
| Middleware, shadow AI scanner | 29 and 7 passed |
| Gateway end-to-end | 55/55 |
| CLI end-to-end | 26/26 |

### Breaker tests only

Run from `apps/gateway`, with the variables above:

```bash
npx tsx --test --test-force-exit src/tests/breaker*.test.ts # 85 tests, 0 skipped when both variables are set
```

| File | Covers | Needs |
|---|---|---|
| `breakerDetectors.test.ts` | Loop detection and its false-positive cases, run ID | nothing |
| `breakerStore.test.ts` | Counters in memory and Redis, timeout | Redis for half of it |
| `breakerEngine.test.ts` | Every rule, resume, kill, cooldown, fail-open | nothing |
| `breakerWiring.test.ts` | Error bodies, what gets counted | nothing |
| `breakerRepo.test.ts` | SQL, tenant isolation, audit and alert | Postgres |
| `breakerApi.test.ts` | Management API, roles, isolation | Postgres |

CLI commands: from `cli`, `node --import tsx --test tests/breaker.test.ts`.

### Known intermittent failures (Windows)

| Symptom | What to do |
|---|---|
| Gateway end-to-end: "TypeScript SDK passes its live test" fails, although its output says `ALL OK`, followed by `Assertion failed: ... UV_HANDLE_CLOSING` | Node crashes while exiting. Rerun. Seen before this feature was added |
| CLI `npm test` stops making progress in `tests/tui.test.tsx` | Stop it and rerun. Seen once; the file passed 32/32 alone and the full rerun passed. Cause not found |

## 2. Check the breaker by hand

```bash
npm run demo -- --reset              # terminal 1: wait for "Demo is ready"
```

It uses ports 3100 (gateway), 3101 (dashboard) and 4600 (fake model), and its own database `tokenistt_demo`.
`--reset` drops only that database. `--no-build` skips the dashboard build on later starts.

Terminal 2, if you want the CLI view (PowerShell; applies to this terminal only):

```powershell
npm link -w cli                      # once
$env:TOKENISTT_API_URL='http://localhost:3100'; $env:TOKENISTT_ADMIN_SECRET='demo-only-admin-secret-0123456789abcdef'; $env:TOKENISTT_ORG_ID='1'
tokenistt breaker watch
```

Terminal 3: `npm run demo:agent`. Open <http://localhost:3101/runs> and click **Skip** on the tour.

| # | Do this | Expect |
|---|---|---|
| 1 | Watch the agents | After 5 identical results, `stuck` shows **STOPPED**. `healthy` keeps going |
| 2 | Look at Agent runs | A new `open` row, rule "Tool loop". The `watch` terminal shows it too |
| 3 | Click the row | Evidence holds a hash, a count and tool names. No prompt or arguments |
| 4 | Click **Resume** | The terminal shows **RESUMED**; after 5 more repeats it stops again |
| 5 | Click **Kill** | The terminal shows **KILLED**; `healthy` runs 5 more turns, then the script ends |
| 6 | Open **Alerts** and **Audit log** | "Agent run stopped" alerts; `breaker.resume` and `breaker.kill` entries |
| 7 | Run `npm run demo:agent` again, then in the CLI: `tokenistt breaker list --status open` and `tokenistt breaker resume <id>` | Same effect as the dashboard button |
| 8 | Set mode to **Alert only**, run `npm run demo:agent` | Nothing is blocked; the run appears as `flagged`. Press Ctrl+C to stop the script, then set **Enforce** again |

Quick pass or fail, for a check just before presenting:

```bash
npm run demo:agent -- --once         # exit code 0 = the stuck run was stopped and the healthy one was not
```

### With real Claude Code

```bash
npm run build -w cli                 # once, so the session can be recorded
npm run demo:claude
```

Expect five tool turns, then **STOPPED** with a message beginning "Failed to authenticate. API Error: 403 Tokenistt
stopped this run". "Failed to authenticate" is Claude Code's wording for any 403. On **Agent runs**, open the new row:
it shows the recorded session. Exit code 0 means the run was stopped.

The model here is fake. Claude Code really runs the command, which prints one line and exits with an error. The script
uses its own Claude and Tokenistt config folders under `.demo/` and allows only `node` commands.

## 3. What has not been tested

- A real model behind the breaker. Real Claude Code has only been run against the fake one.
- Thresholds against real long agent sessions. The one calibration was 100 simulated healthy turns, with no flags.
- The demo on any machine other than the one it was built on, or from a fresh clone.
- More than one gateway instance.
- macOS and Linux for the demo scripts.

For the presentation itself, see the [demo runbook](DEMO.md).
