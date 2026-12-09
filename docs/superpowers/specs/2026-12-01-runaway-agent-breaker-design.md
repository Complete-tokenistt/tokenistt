# Runaway agent breaker: design

Date: 2026-12-01. Status: **draft, awaiting approval.** Nothing in this document is built yet.

## 1. Intent

AI agents call models in a loop. When one gets stuck, it keeps spending until someone notices. The breaker watches each agent **run** at the gateway, detects runaway behaviour, stops that run, tells a person, and lets them resume or kill it.

It is for the final-year project presentation and as a real gateway feature. External wording stays "open-source AI cost visibility and governance".

**How it differs from budgets:** a budget limits what a scope spends in a period. The breaker limits how one run *behaves*, can trip long before a budget is reached, and stops only that run.

### Goals
1. Detect a stuck or runaway run and stop its next request.
2. Show why it tripped, in the terminal and on the dashboard.
3. Let a person resume or kill the run, with an audit record.
4. Connect gateway, database, Redis, alerts, audit, dashboard, CLI, SDK and MCP.

### Non-goals
- Controlling tool calls on the developer's machine. The breaker acts only on model requests.
- ML or embedding-based detection. Rules only.
- Cutting a response that is already streaming.
- Covering traffic that does not go through the gateway.

### Anti-goals (failure even if it works)
- A normal agent session gets stopped under default settings. Default mode is therefore `alert_only`.
- A breaker, Redis or database fault blocks traffic.
- Prompts or tool arguments get stored.

## 2. Current architecture

Facts below were read from the code on branch `feat/embeddings-and-anthropic-passthrough`. `/v1/messages` and `/v1/embeddings` (`routes/native.ts`) and the Agent activity page are **not committed yet**; this design depends on them.

```mermaid
flowchart LR
  subgraph Clients
    SDK["SDKs / apps"]
    AG["Coding agents"]
    CLI["tokenistt CLI"]
    MCPS["MCP server"]
  end
  subgraph GW["Gateway (Express)"]
    CH["/v1/chat/completions"]
    NA["/v1/messages, /v1/embeddings"]
    PIPE["auth + rate limit → attribution → policy/approval → budgets → cache* → routing* → BYOK"]
    MG["/v1/admin/* (RBAC)"]
    SY["sync + ingest routes"]
  end
  UP["Providers"]
  PG[("Postgres")]
  RD[("Redis")]
  N["Slack / webhook / email"]
  DB["Dashboard (Next.js)"]

  SDK --> CH
  AG --> NA
  AG -. hooks .-> CLI
  CLI -- sync --> SY
  CLI -- manage --> MG
  CH --> PIPE
  NA --> PIPE
  PIPE --> UP
  PIPE --> RD
  PIPE -- "logTransaction (async)" --> PG
  PIPE --> N
  MG --> PG
  SY --> PG
  DB -- "/api/gateway proxy" --> MG
  DB -- "older pages read directly" --> PG
  MCPS --> DB
```
\* chat completions only.

| Existing piece | Where | Reused for |
|---|---|---|
| Chat pipeline | `server.ts` | Breaker check point |
| Native preflight | `routes/native.ts` `preflight()` | Breaker check point |
| Single ledger writer | `db/transactionLogger.ts` `logTransaction()` | Counting tokens, cost and errors, including streams |
| Redis client, fail-open Lua | `services/redis*.ts` | Run counters |
| `notifyAll()` | `services/notify.ts` | Trip notifications |
| `budget_alerts` | migration 0009 | Trips appear on the Alerts page |
| `policy_audit_log`, `audit_log` | migration 0011 | Trip decisions and human actions |
| `agent_sessions.session_id` | migration 0013 | Linking a run to its CLI session |
| Management API + dashboard proxy | `routes/management.ts`, `app/api/gateway/[...path]` | New endpoints and page |

## 3. Approaches

| | How | Trade-off |
|---|---|---|
| **A. Module inside the gateway (picked)** | Check before the provider call; count after, via `logTransaction`; state in Redis with in-memory fallback | Stops the very next request. Adds a small step to the request path |
| B. Poll the `transactions` table | A scheduled job scans the ledger and flags keys | Less request-path code, but late because logging is asynchronous, and adds database load |
| C. Separate watcher service | Consumes events and calls back to the gateway | New deployment and failure mode; fails the project's rule for new work |

A is my recommendation and the basis for the rest. It changes if you prefer another at review.

## 4. Target architecture

```mermaid
flowchart TB
  AG["Agent / SDK / app<br/>x-tokenistt-run"] --> A["auth + rate limit"] --> AT["attribution"] --> P["policy"] --> B["budgets"] --> BC{"breaker.check"}
  BC -- "open (enforce)" --> X["403 circuit_open"]
  BC -- "closed / alert_only / fault" --> R["cache → routing → BYOK → provider"]
  R --> L["logTransaction"]
  L --> OB["breaker.observe<br/>tokens, cost, errors"]
  OB --> ST[("Run state<br/>Redis, memory fallback")]
  BC <--> ST
  BC -- trip --> T["recordTrip (async)"]
  OB -- trip --> T
  T --> BT[("breaker_trips")]
  T --> AU[("policy_audit_log")]
  T --> AL[("budget_alerts")]
  T --> NO["Slack / webhook / email"]
  T --> ME["/metrics"]
  BT <--> API["/v1/admin/breaker/*"]
  API -- "resume / kill" --> ST
  API --> ADM[("audit_log")]
  UI["Dashboard: Agent runs"] --> API
  CLIc["CLI: tokenistt breaker"] --> API
  MCP["MCP: list_breaker_trips"] --> UI
  CS[("agent_sessions<br/>from tokenistt sync")] -. "run_id = session_id" .-> API
```

### 4.1 What a run is
Resolved in this order:
1. `x-tokenistt-run` header.
2. Claude Code's session identifier: the `x-claude-code-session-id` header, else `session_id` in the JSON string `metadata.user_id`. Verified against Claude Code 2.1.330 on 2026-12-01.
3. Otherwise the virtual key, shown as an "unnamed run".

Stored runs are scoped by organization and virtual key: `(org, key, run)`. A client must never affect another key's run.

An agent could dodge run limits by changing its run ID, so velocity and token-burn limits are **also** counted per virtual key, at 3× the run limit (my default). A key-level trip stops all runs on that key.

### 4.2 Detection rules

| Rule | Signal | Default | Evaluated |
|---|---|---|---|
| `tool_loop` | The same tool call **with the same result** repeats in consecutive turns of the request history | warn 3, trip 5 | check, from the request body |
| `repeat_request` | Identical request fingerprint | 8 in 60 s | check |
| `velocity` | Requests per run | 90 in 60 s | check |
| `token_burn` | Fresh input + output tokens (cache reads excluded) | 2,000,000 in 5 min | observe |
| `run_cost` | Total priced cost of the run | $5 | observe |
| `run_length` | Total requests in the run | 2000 | check |
| `error_storm` | Consecutive failed upstream calls | 6 | observe |

**Changed after the branch review (2026-12-01):** velocity went from 60 to 90 and run length from 300 to 2000, because
parallel subagents and day-long sessions share one run. Unnamed traffic gets no run-scope volume or error limits.
Client retries are not repeats, and temporary provider errors are not counted as errors.

All thresholds are **guesses until calibrated** against real sessions in `alert_only`. A threshold of `null` turns a rule off. Each key also has the existing rate limit (100/min by default), which may act first.

`tool_loop` is the main feature:
- Reads both formats: Anthropic `tool_use` / `tool_result` blocks, and OpenAI `tool_calls` / `tool` messages.
- A turn's signature is a SHA-256 of its sorted (tool name, canonical arguments, result) entries. Provider call IDs are excluded.
- Counts identical signatures at the **end** of the history. A changing result resets the count, so polling that makes progress does not trip.
- Stateless, so it works without Redis.
- Only the hash, tool name and count are stored.

`run_cost` cannot see models without a catalog price. `token_burn` and `run_length` still apply, and the UI marks the cost as incomplete.

Chat completions currently returns text only (`GatewayService.buildOpenAIResponse`), so tool-using agents should use `/v1/messages`. The demo uses that path. `/v1/embeddings` is counted for velocity and cost only.

### 4.3 States

```mermaid
stateDiagram-v2
  [*] --> watching
  watching --> open: rule trips (enforce)
  watching --> watching: rule trips (alert_only, recorded once)
  open --> watching: resume
  open --> killed: kill
  open --> watching: cooldown expires
  killed --> [*]
```

- **Resume** grants an allowance for the rule that tripped, otherwise the next request would trip again. For `tool_loop`, the history still holds the repeats, so that signature needs a further 5 repeats. Counters restart; cost and length limits add one more full allowance.
- **Kill** keeps the run blocked for 24 hours.
- **Cooldown** for an open trip is 15 minutes by default.
- One record per `(run, rule)` while open. Repeat hits update `hit_count`; they do not send more notifications.

### 4.4 Modes
Per organization: `off`, `alert_only` (**default**), `enforce`. In `alert_only` the response carries `x-tokenistt-breaker: would_trip; rule=<rule>`.

### 4.5 Blocked response
HTTP **403**, not 429. Agent clients commonly retry 429 automatically, which would keep the loop going. Verified with Claude Code 2.1.330 against a local fake upstream: a 403 produced one request, no retry, and the message was shown in the terminal.

```json
{ "error": { "type": "permission_error", "code": "circuit_open", "trip_id": "…", "rule": "tool_loop",
  "message": "Tokenistt stopped this run: `Bash` returned the same result 5 times in a row. Resume or kill it on the Agent runs page." } }
```
`/v1/messages` wraps this in Anthropic's `{ "type": "error", ... }` shape. A ledger row is written with cost 0 and `errorCode: circuit_open`.

### 4.6 Failure behaviour

| Fault | Result |
|---|---|
| Redis absent | In-memory counters, per instance; state is lost on restart |
| Redis error or slow reply (over 50 ms) | Request allowed |
| Postgres down | Detection continues; trip record, audit and alert are best-effort |
| Any exception in the breaker | Request allowed, error logged |
| Redis flushed | Open runs close. `breaker_trips` keeps the history |

Because cost and tokens are counted after a response, parallel requests already in flight can overshoot a limit.

## 5. Components

### 5.1 Gateway: `src/services/breaker/`
| File | Job |
|---|---|
| `detectors.ts` | Pure functions, one per rule. No I/O |
| `runId.ts` | Resolve the run ID |
| `store.ts` | `RunStore` interface with Redis and memory implementations |
| `engine.ts` | `check(auth, body, headers)`, `observe(entry)`, `resume`, `kill` |
| `trips.ts` | Database record, audit, alert, notify, metrics. All fire-and-forget |

Wiring:
- `server.ts`: `check` after budgets and before the cache, so cached loops still count. This also covers batch, which re-enters this route.
- `native.ts`: `check` inside `preflight()` after budgets.
- `transactionLogger.ts`: call `observe` once from `logTransaction`, covering normal, streamed and failed calls. Skip rows the gateway refused. `AuthContext` gains an optional `breakerRunId`.
- `observe` must not delay or break ledger writes.

### 5.2 Database: `0016_circuit_breaker.sql`
- `breaker_settings`: `organization_id` (primary key), `mode`, `thresholds` jsonb, `cooldown_seconds`, `updated_at`, `updated_by`.
- `breaker_trips`: `public_id`, `organization_id`, `virtual_key_id`, `run_id`, `rule`, `scope` (`run`/`key`), `mode`, `status` (`flagged`/`open`/`resumed`/`killed`/`expired`), `reason`, `evidence` jsonb, `snapshot` jsonb (requests, tokens, cost, cost completeness), `hit_count`, `tripped_at`, `expires_at`, `decided_by`, `decided_at`. Index on `(organization_id, status, tripped_at DESC)`.
- Widen the `policy_audit_log.kind` check to include `breaker`.
- Add the tables to `schema.ts`. `transactions` is not altered; the run ID goes into its metadata.

### 5.3 Management API
| Endpoint | Permission |
|---|---|
| `GET /v1/admin/breaker/trips?status=` | `spend:read` |
| `GET /v1/admin/breaker/trips/:id` (includes the linked agent session) | `spend:read` |
| `POST /v1/admin/breaker/trips/:id/resume` and `/kill` | `approvals:decide` |
| `GET /v1/admin/breaker/settings` | `spend:read` |
| `PATCH /v1/admin/breaker/settings` | `policies:write` |

Every query filters by organization. Another organization's trip returns 404. A trip that is not open returns 409 on resume or kill. Mutations write `audit_log`. Add all to the OpenAPI document. `PATCH` is used because the dashboard proxy forwards GET, POST, PATCH and DELETE only.

The linked session is the newest `agent_sessions` row in the same organization with `session_id = run_id`. It appears only if that repository has `tokenistt sync` turned on.

### 5.4 Dashboard
- Add `breaker` to `ALLOWED_ROOTS`.
- New page **Agent runs** (`/runs`, under Control): mode switch; counts of open, flagged and resumed; table of run, rule, reason, tokens, cost, time; Resume and Kill buttons; detail panel with evidence and the linked session (branch, changed files, test counts). Refreshes every 3 seconds while visible.
- Add a banner on Overview when any run is open.
- Uses the management API only. No direct database reads and no sample data.

### 5.5 CLI
- `tokenistt breaker status | list | resume <id> | kill <id> | mode <off|alert_only|enforce>`, with `--json`. `mode` and `kill` ask for confirmation; `--yes` skips it.
- `tokenistt breaker watch`: live feed of new trips. This is the demo terminal.
- Interactive app: a line in Home activity when a trip opens, if a gateway is connected.
- `doctor`: report the breaker mode.
- An older gateway returning 404 gives a clear "gateway has no breaker" message.

### 5.6 SDKs and MCP
- TypeScript and Python SDKs: `BreakerOpenError` with `tripId` and `rule`, never retried; `run` added to the attribution options.
- MCP server: read-only `list_breaker_trips`, through a dashboard endpoint like its other tools. No resume tool, so an agent cannot release itself.

### 5.7 Connecting a real agent
Point Claude Code at the gateway with `ANTHROPIC_BASE_URL`, using a virtual key as its API credential, with a real Anthropic key on the gateway. This bills API usage. **Not yet verified with real model replies.** The request shape is verified (`POST /v1/messages?beta=true`, a `HEAD /api/hello` probe, `system` role entries inside `messages`; a one-turn run did not call `count_tokens`, which the gateway does not provide). Rate limits and the 10 MB body limit may also need raising. For such sessions the CLI already skips ledger sync, so usage is not counted twice.

## 6. Demo

`scripts/demo-runaway.mjs` starts a small fake Anthropic upstream and plays an agent stuck on a failing command. It needs the gateway started with `ANTHROPIC_BASE_URL` pointing at that fake (the mock provider does not cover `/v1/messages`). The script prints the exact setting. Fake models have no real price, so the demo relies on `tool_loop`, not cost. No made-up prices.

1. `breaker watch` in one terminal, Agent runs on screen.
2. Start the stuck agent. Turns tick by.
3. Fifth identical result: 403, terminal line, dashboard row, alert.
4. Show evidence, then **Resume**; the agent continues and gets stuck again.
5. **Kill**. Show the audit log.
6. Show a second, healthy run continuing the whole time. This is the key proof.

Real Claude Code is a bonus segment, only if section 5.7 passes by day 3. Say clearly when the upstream is simulated.

## 7. Testing
- Unit: every detector, including false-positive cases (changing results, new arguments, parallel calls, both message formats, empty history).
- Engine, with both stores: trip, dedupe, resume allowance, kill, cooldown, faults failing open.
- API: RBAC and **tenant isolation** for every new endpoint.
- e2e (`apps/gateway/scripts/e2e.mjs`): loop trips on `/v1/messages`; another run on the same key passes; resume lets it through; `alert_only` never blocks; streamed usage is counted.
- CLI e2e: `breaker list` and `resume` against a real gateway.
- Calibration: run one real normal agent session in `alert_only`; it should produce no flags.

Existing tests must stay green.

## 8. Order of work

Prerequisite: commit the uncommitted native routes and Agent activity page.

| Date | Slice | Done when |
|---|---|---|
| Dec 2 | Capture a real Claude Code request. Detectors, store, engine, migration, wiring | Loop trips in e2e; existing tests green |
| Dec 3 | Trips, audit, alerts, API, dashboard page, demo script | Full loop works in the browser |
| Dec 4 | CLI, calibration, docs, README known gaps. SDK and MCP only if ahead | Rehearsal runs twice cleanly; **code freeze** |
| Dec 5 | Demo fixes, rehearsal, backup video | Video recorded |

This is an estimate and the schedule is tight. **Cut order:** MCP tool, Python SDK, TypeScript SDK, Overview banner, CLI app activity line, real Claude Code segment. Never cut tests, tenant isolation or fail-open behaviour.

## 9. Left to the builder
Redis key layout, UI styling, file-internal structure and test fixtures.

## 10. Known limits to state to the jury
- A guardrail for model traffic, not a security boundary.
- Rules can miss a loop whose output changes each time, until token, cost or length limits trip.
- Rules can flag legitimate repetition; this is why the default is `alert_only`.
- In-memory fallback does not share state between gateway instances.
- Thresholds are calibrated on very little data.
