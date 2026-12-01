# Runaway Agent Breaker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect a runaway agent run at the gateway, stop it, and let a person resume or kill it from the dashboard or CLI.

**Architecture:** A module in the gateway (`services/breaker/`) checks each request before the provider call and counts usage afterwards through `logTransaction`. Run state lives in Redis with an in-memory fallback; trips are stored in Postgres and exposed through `/v1/admin/breaker/*` to the dashboard, CLI, SDKs and MCP server.

**Tech Stack:** Node 20+, TypeScript (ESM, `.js` import suffixes), Express 5, Postgres 16, Redis 7 (`ioredis`), `node:test` via `tsx`, Next.js 15 / React 19. CLI: Node 22.13+, commander.

**Spec:** `docs/superpowers/specs/2026-12-01-runaway-agent-breaker-design.md` (approved 2026-12-01). Read it first.

## Global Constraints

- Default mode is `alert_only`. Modes: `off`, `alert_only`, `enforce`.
- Fail open: any breaker, Redis or database fault allows the request. Redis operations time out at 50 ms.
- A blocked request is HTTP **403**, `type: permission_error`, `code: circuit_open`, never 429. `/v1/messages` uses `{ "type": "error", "error": {...} }`.
- Default thresholds: `tool_loop` 5 (warn 3), `repeat_request` 8/60 s, `velocity` 60/60 s, `token_burn` 2,000,000/300 s, `run_cost` $5, `run_length` 300, `error_storm` 6. `null` disables a rule. Per-key limits for `velocity` and `token_burn` are 3× the run limit.
- Cooldown 900 s. Killed runs stay blocked 86,400 s.
- Never store or log prompts or tool arguments: only hashes, tool name, counts.
- Run state and trips are scoped by `(organization, virtual key, run)`. Every management query filters by organization.
- Never `UPDATE` `transactions`. Schema changes only through `0015_circuit_breaker.sql`.
- `observe` and trip recording are fire-and-forget; they never delay a response or a ledger write.
- Without `DATABASE_URL` the breaker does nothing.
- No invented model prices. User-facing text never says "FinOps".
- One PR per slice, never merged by the assistant; the user merges after green CI. Commit and push only with the user's go-ahead (approving execution of this plan covers its commits; ask before pushing).
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

**PR slices:** PR1 = Task 0. PR2 = Tasks 1–6. PR3 = Tasks 7–8. PR4 = Task 9. PR5 = Tasks 10–12. Until earlier PRs are merged, stack each branch on the previous one.

**Dates:** Dec 2: Tasks 0–5. Dec 3: Tasks 6–8. Dec 4: Tasks 9–10, then freeze. Dec 5: rehearse. **Cut order:** 12, Python half of 11, TypeScript half of 11, Overview banner (Task 7 Step 5), CLI app activity line (Task 9 Step 5).

**Test environment** (referred to below as `ENV`):

```bash
npm run dev:deps && export DATABASE_URL=postgres://tokenistt:tokenistt@localhost:5433/tokenistt REDIS_URL=redis://localhost:6380 && npm run migrate
```

## Review Focus

1. A human types a new instruction after a loop: the streak resets. A user message that has `tool_result` **plus** injected text still counts as a tool turn. (Task 1)
2. A client retries the same request 3 times after a network error: no trip. (Task 4)
3. Malformed history (`messages` not an array, `null` content, result without a call, image blocks): no throw, count 0 or ignored. (Task 1)
4. Parallel requests trip the same rule at once: one trip, one notification. (Task 4)
5. Parallel tool calls returned in a different order, with different provider IDs: same signature. (Task 1)

## File Structure

| File | Responsibility |
|---|---|
| `apps/gateway/src/services/breaker/types.ts` | Shared types and defaults |
| `…/breaker/detectors.ts` | Pure tool-loop and fingerprint functions |
| `…/breaker/runId.ts` | Run ID resolution |
| `…/breaker/store.ts` | `RunStore`: memory and Redis |
| `…/breaker/repo.ts` | SQL for settings and trips |
| `…/breaker/trips.ts` | Trip side effects |
| `…/breaker/engine.ts` | `createBreaker` |
| `…/breaker/index.ts` | Production instance and HTTP error bodies |
| `apps/gateway/src/routes/breaker.ts` | Management endpoints |
| `packages/db/drizzle/0015_circuit_breaker.sql` | Schema |
| `apps/dashboard/app/runs/page.tsx` | Agent runs page |
| `cli/src/commands/breaker.ts` | CLI commands |
| `scripts/demo-runaway.mjs` | Demo |

---

### Task 0: Baseline commit and request capture

**Files:** Create `scripts/capture-agent-request.mjs`, `apps/gateway/src/tests/fixtures/claude-code-request.json`

**Interfaces:** Produces the fixture (headers and body shape of a real Claude Code request, secrets and prompt text replaced) used by Task 1.

- [ ] **Step 1: Ask the user** to approve committing the current uncommitted work. Include `native.ts`, its test, `agent-activity/`, and the five modified files. Exclude `.codex/` and `.claude/settings.local.json.tokenistt-backup-*`; they hold machine paths or local settings.
- [ ] **Step 2: Verify the baseline.** Run `ENV`, then `npm run typecheck && npm run build && npm test && npm run test:e2e -w apps/gateway`. Expected: 0 failures, e2e `45/45`.
- [ ] **Step 3: Commit** on the current branch: `feat(gateway): Anthropic-native /v1/messages, /v1/embeddings and agent activity page`. Ask before pushing and opening PR1.
- [ ] **Step 4: Branch** `git switch -c feat/runaway-breaker`.
- [ ] **Step 5: Write the capture server.** `node scripts/capture-agent-request.mjs [port=4555]` listens on 127.0.0.1, prints header names, the values of headers whose names contain `session`, the body's top-level keys and `metadata`, and the block types per message. It never prints `authorization` or `x-api-key` values or any text content. It answers `/v1/messages` with a minimal non-streaming message, or the SSE `message_start` → `content_block_start/delta/stop` → `message_delta` → `message_stop` sequence when `stream` is true.
- [ ] **Step 6: Capture.** In a scratch directory, with `ANTHROPIC_BASE_URL=http://127.0.0.1:4555 ANTHROPIC_API_KEY=fake-key`, run `claude -p "say ok"`. Do not change the user's global Claude settings. Record where the session ID appears and which other paths it calls (e.g. `count_tokens`). Then make the server answer 403 and record whether the client retries.
- [ ] **Step 7: Save the sanitized fixture** and record the findings in spec §4.1, §4.5 and §5.7. If Claude Code cannot be captured, write a hand-made fixture marked `"verified": false` and say so to the user.
- [ ] **Step 8: Commit** `chore: capture Claude Code request shape`.

---

### Task 1: Types, detectors and run ID

**Files:** Create `breaker/types.ts`, `breaker/detectors.ts`, `breaker/runId.ts`. Test `apps/gateway/src/tests/breakerDetectors.test.ts`.

**Interfaces — Produces:**

```ts
export type Rule = 'tool_loop'|'repeat_request'|'velocity'|'token_burn'|'run_cost'|'run_length'|'error_storm';
export type Mode = 'off'|'alert_only'|'enforce';
export type Thresholds = Record<Rule | 'tool_loop_warn', number | null>;
export interface Settings { mode: Mode; thresholds: Thresholds; cooldownSeconds: number }
export const DEFAULT_SETTINGS: Settings;           // values from Global Constraints
export const KEY_SCOPE_MULTIPLIER = 3;
export const KILL_SECONDS = 86400;
export interface ToolLoop { count: number; signature: string; toolNames: string[] }
export function detectToolLoop(messages: unknown): ToolLoop | null;
export function requestFingerprint(body: unknown): string;   // sha256 hex of canonical {model, system, messages}
export interface RunRef { runId: string; named: boolean }
export function resolveRunId(headers: Record<string, unknown>, body: unknown, virtualKeyId: bigint): RunRef;
```

- [ ] **Step 1: Write the failing tests.** Helpers `aTurn(name, input, result, id)` and `oTurn(...)` build one call and result pair in Anthropic and OpenAI format.

| Test | Assertion |
|---|---|
| 5 identical Anthropic turns with different IDs | `count === 5`, `toolNames` is `['Bash']` |
| 5 identical OpenAI turns | `count === 5` |
| Argument key order differs | same signature |
| Last result differs | `count === 1` |
| Last arguments differ | `count === 1` |
| Parallel calls, results in swapped order | same signature, counted together |
| 5 loop turns, then a user message with only text | `null` |
| Tool-result messages that also carry a text block (different each turn) | still `count === 5` |
| `messages` is `undefined`, a string, `[null]`, `[{role:'user',content:null}]`, or a result without a call | `null`, no throw |
| Image block inside a result | no throw; identical images count as identical |
| Result `is_error` flag differs | different signature |
| `requestFingerprint` | equal for reordered keys, differs on model or message change |
| `x-tokenistt-run: abc-1` | `{runId:'abc-1', named:true}` |
| `metadata.user_id` of `user_x_account__session_<uuid>`, or a JSON string with `session_id` | the uuid, `named:true` |
| Header `x-claude-code-session-id` | its value |
| ID over 128 characters or outside `[A-Za-z0-9_.:-]` | ignored |
| Nothing usable, key 7 | `{runId:'key-7', named:false}` |
| The Task 0 fixture | resolves to the ID recorded in Task 0 |

- [ ] **Step 2:** In `apps/gateway`, run `npx tsx --test src/tests/breakerDetectors.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** `detectToolLoop` algorithm: walk `messages` in order. An assistant message with `tool_use` blocks or `tool_calls` opens a turn. Its `tool_result` blocks or following `tool` messages complete it. A user message with no tool result clears the turn list. A turn signature is sha256 of the sorted array of canonical `[name, args, isError, result]`. Drop turns with no result. Return the length of the identical run at the end of the list, or `null` if empty. Canonical means recursively sorted object keys; parse OpenAI `arguments` JSON when possible. In results, ignore `cache_control` keys. Resolve run IDs in the order of the table, adjusted to Task 0's findings.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(breaker): loop detectors and run id resolution`.

---

### Task 2: Run store

**Files:** Create `breaker/store.ts`. Test `apps/gateway/src/tests/breakerStore.test.ts`.

**Interfaces — Consumes:** `getRedisClient()` from `services/redis.js`. **Produces:**

```ts
export interface RunStore {
  windowAdd(key: string, amount: number, windowSec: number): Promise<number>; // sum within the sliding window, including this add
  add(key: string, amount: number, ttlSec: number): Promise<number>;          // cumulative total; refreshes TTL
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  setIfAbsent(key: string, value: string, ttlSec: number): Promise<boolean>;
  del(...keys: string[]): Promise<void>;
}
export class MemoryRunStore implements RunStore { constructor(now?: () => number, maxKeys?: number /* 10000 */) }
export class RedisRunStore implements RunStore { constructor(client: Redis, timeoutMs?: number /* 50 */) }
export function defaultRunStore(): RunStore;  // picks Redis when connected, per call; else one shared memory store
```

All keys start with `breaker:`. Run-level TTL is 86,400 s.

- [ ] **Step 1: Write the failing tests** as one suite run against `MemoryRunStore` (fake clock) and, when `REDIS_URL` is set, `RedisRunStore` (windows of 1 s): adds inside a window sum (`1`, `2`); after the window the next add returns `1`; `add` accumulates `0.5 + 0.25 = 0.75`; `setIfAbsent` is `true` then `false`; 20 concurrent `setIfAbsent` calls give exactly one `true`; expired keys read `null`; `del` removes. Memory only: inserting past `maxKeys` evicts the oldest. Redis only: a client whose command never resolves makes the call reject within 200 ms.
- [ ] **Step 2:** Run `npx tsx --test src/tests/breakerStore.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The Redis window uses one Lua script on a sorted set with members `<ms>:<random>:<amount>`, which trims, adds and sums atomically. Use `INCRBYFLOAT` for `add` and `SET NX EX` for `setIfAbsent`. Race each command against the timeout.
- [ ] **Step 4:** Run with `REDIS_URL` set. Expected: PASS for both stores.
- [ ] **Step 5: Commit** `feat(breaker): run state store with redis and memory`.

---

### Task 3: Schema, repository and trip side effects

**Files:** Create `0015_circuit_breaker.sql`, `breaker/repo.ts`, `breaker/trips.ts`. Modify `packages/db/drizzle/schema.ts`, `services/auditLogger.ts` (`DecisionKind` gains `'breaker'`). Test `apps/gateway/src/tests/breakerRepo.test.ts` (needs `DATABASE_URL`; follow `managementApi.test.ts` for setup and skipping).

**Interfaces — Consumes:** Task 1 types, `logDecision`, `notifyAll`, `metrics`. **Produces:**

```ts
export type TripStatus = 'flagged'|'open'|'resumed'|'killed'|'expired';
export interface RunTotals { requests: number; tokens: number; costUsd: number; costComplete: boolean }
export interface NewTrip {
  publicId: string; organizationId: string; virtualKeyId: string; runId: string; rule: Rule;
  scope: 'run'|'key'; mode: 'alert_only'|'enforce'; reason: string;
  evidence: Record<string, unknown>; snapshot: RunTotals; expiresAt: Date;
}
export interface TripRow { id: string; run_id: string; rule: Rule; scope: 'run'|'key'; mode: string; status: TripStatus;
  reason: string; evidence: any; snapshot: RunTotals; hit_count: number; virtual_key_id: string;
  tripped_at: string; expires_at: string; decided_by: string | null; decided_at: string | null }
export interface LinkedSession { agent: string; branch: string | null; state: string; changed_files: unknown; counts: unknown; repository: string }

export async function getSettings(orgId: string): Promise<Settings>;      // defaults when no row; stored thresholds merge over defaults
export async function saveSettings(orgId: string, patch: Partial<Settings>, actor: string): Promise<Settings>;
export async function insertTrip(t: NewTrip): Promise<boolean>;          // false = duplicate, hit_count incremented
export async function bumpHit(orgId: string, publicId: string): Promise<void>;
export async function listTrips(orgId: string, status?: TripStatus, limit?: number): Promise<TripRow[]>;
export async function getTrip(orgId: string, publicId: string): Promise<(TripRow & { session: LinkedSession | null }) | null>;
export async function decideTrip(orgId: string, publicId: string, status: 'resumed'|'killed', actor: string): Promise<TripRow | null>; // only from unexpired 'open'

export interface TripSink { opened(t: NewTrip): void; hit(orgId: string, publicId: string): void }
export const dbTripSink: TripSink;
```

- [ ] **Step 1: Write the migration** with the columns in spec §5.2. Add `CHECK` constraints for mode, status and scope. Add a partial unique index on `(organization_id, virtual_key_id, run_id, rule, scope) WHERE status IN ('flagged','open','killed')`. Replace the `policy_audit_log` kind constraint with one that includes `'breaker'` (`DROP CONSTRAINT IF EXISTS policy_audit_log_kind_check`, then `ADD`). `breaker_trips.virtual_key_id` is `bigint NOT NULL` without a foreign key. Make the file safe to re-run.
- [ ] **Step 2: Write the failing tests:** defaults without a row; saving `{thresholds:{velocity:10}}` keeps `tool_loop === 5`; a second `insertTrip` for the same run and rule returns `false` and sets `hit_count = 2`; an expired row is marked `expired` and a new insert succeeds; `listTrips` and `getTrip` report an `open` or `flagged` row past `expires_at` as `expired` (and `?status=open` excludes it); `decideTrip(…,'killed')` sets `expires_at` 86,400 s ahead; `listTrips` and `getTrip` for organization B never return A's trip; `decideTrip` by B returns `null`; deciding twice returns `null`; `getTrip` returns the session when `agent_sessions.session_id === run_id` in the same organization, and `null` when it belongs to another; inserting `policy_audit_log.kind='breaker'` works; `dbTripSink.opened` with no webhook set creates one `budget_alerts` row (severity `critical` in enforce, `warn` in alert_only) and one audit decision.
- [ ] **Step 3:** Run `ENV`, then the test file. Expected: FAIL.
- [ ] **Step 4: Implement.** `insertTrip` first marks matching rows with `expires_at <= now()` as `expired`, then uses `ON CONFLICT … DO UPDATE SET hit_count = hit_count + 1 RETURNING (xmax = 0)`. `dbTripSink.opened` runs detached: insert; only if new, call `logDecision` (`kind:'breaker'`, decision `trip` or `would_trip`), insert the `budget_alerts` row with the channels returned by `notifyAll`, and bump a `tokenistt_breaker_trips_total{rule,mode}` metric added to `services/metrics.ts`. Catch and log every error.
- [ ] **Step 5:** `npm run migrate` twice (second run applies only `views.sql`), then run tests. Expected: PASS.
- [ ] **Step 6: Commit** `feat(breaker): schema, trip repository and side effects`.

---

### Task 4: Engine

**Files:** Create `breaker/engine.ts`. Test `apps/gateway/src/tests/breakerEngine.test.ts` (no database).

**Interfaces — Consumes:** Tasks 1–3. **Produces:**

```ts
export interface BreakerSubject { organizationId: bigint; virtualKeyId: bigint }
export interface CheckInput { auth: BreakerSubject; headers: Record<string, unknown>; body: unknown; requestId: string }
export type CheckResult =
  | { action: 'allow'; runId: string }
  | { action: 'flag'; runId: string; rule: Rule }
  | { action: 'block'; runId: string; rule: Rule; tripId: string; reason: string };
export interface Observation { orgId: string; keyId: string; runId: string; freshTokens: number; costUsd: number; priced: boolean; failed: boolean }
export interface Breaker {
  check(i: CheckInput): Promise<CheckResult>;
  observe(o: Observation): Promise<void>;
  resume(t: TripRow, orgId: string): Promise<void>;
  kill(t: TripRow, orgId: string): Promise<void>;
  invalidateSettings(orgId: string): void;
}
export function createBreaker(deps: { store: () => RunStore; loadSettings: (orgId: string) => Promise<Settings>;
  sink: TripSink; settingsTtlMs?: number /* 5000 */; newId?: () => string }): Breaker;
```

- [ ] **Step 1: Write the failing tests** with `MemoryRunStore`, a recording sink and `mode:'enforce'` unless stated.

| Test | Assertion |
|---|---|
| Loop history of 4 / 5 | 3 and 4 give `flag` without a trip record; 5 gives `block`, rule `tool_loop`; reason names the tool and count |
| Next request on a tripped run, any body | `block` with the same `tripId`; sink `opened` once, `hit` once |
| Another run on the same key | `allow` |
| Same run ID on another key or organization | `allow` |
| Three identical requests | all `allow` |
| Eighth identical request within 60 s | `block`, `repeat_request` |
| `alert_only` with a 5-loop, twice | both `flag`; `opened` once with `mode:'alert_only'` |
| `off` | `allow`, nothing stored |
| `velocity: 3`, fourth request | `block` |
| 10 requests under distinct run IDs, `velocity: 3` | the tenth trips with `scope:'key'`, and a new run ID on that key is blocked |
| `observe` with tokens over `token_burn` | next `check` is `block` |
| `observe` costs 3 + 3 with `run_cost: 5` | next `check` blocks on `run_cost`; with `priced:false` the snapshot has `costComplete:false` |
| 6 failed observations / 5 failures, 1 success, 5 failures | blocks / does not |
| `run_length: 2`, third request | `block` |
| Rule set to `null` | never trips |
| 20 bodies with no `messages` array (embeddings), distinct `input` | no `repeat_request` or `tool_loop` trip |
| Check after `kill` | `reason` is `This run was killed.` followed by the standard ending |
| Resume a `tool_loop` trip, send the same history | `allow`; at count 10, `block` |
| Resume `run_cost` | passes until total reaches $10 |
| Resume `velocity` | next request passes |
| `kill` | `block` still after the cooldown has passed |
| No kill, cooldown passed | `allow` |
| 20 concurrent checks that trip | `opened` called exactly once; all return the same `tripId` |
| Store rejects every call / `loadSettings` rejects / body is `null` | `allow` (a failed settings load uses the last cached value, else defaults) |

- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3: Implement.** Key prefix is `breaker:{org}:{key}:`. `check` order: settings (cached; give up after 500 ms) → existing open or killed marker for the run, then for the key → counters → rules in the order `tool_loop`, `repeat_request`, `velocity`, `run_length`. For a body without a `messages` array, skip `tool_loop`, `repeat_request` and `run_length`. `observe` evaluates `token_burn`, `run_cost` and `error_storm` and writes the marker, so the next `check` blocks. Open a trip with `setIfAbsent(marker, {tripId, rule, reason})`; losers read the marker and call `sink.hit`. Marker TTL is the cooldown. In `alert_only` use a separate `flag:` marker that never blocks. `resume`: delete the markers, reset that rule's counters and, for `tool_loop`, store `ack:{signature}` = the tripped count, so the limit becomes `ack + threshold`; for `run_cost` and `run_length` increment `grant:{rule}`, so the limit is `threshold × (1 + grants)`. `kill`: set the marker for `KILL_SECONDS`. Both public methods used on the request path catch everything.
- [ ] **Step 4:** Run the file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(breaker): detection engine with resume allowance`.

---

### Task 5: Wire into the request path

**Files:** Create `breaker/index.ts`. Modify `server.ts` (after the budget block, before compression), `routes/native.ts` (`preflight`, after budgets), `db/auth.ts` (`AuthContext`), `db/transactionLogger.ts`, `scripts/e2e.mjs`. Test `apps/gateway/src/tests/breakerWiring.test.ts`.

**Interfaces — Consumes:** `createBreaker`. **Produces:**

```ts
export const breaker: Breaker;   // defaultRunStore, getSettings, dbTripSink
/** Runs check, sets headers, sets auth.breakerRunId. Returns the block result, or null to continue. No-op without DATABASE_URL or when organizationId is 0. */
export async function guardRequest(auth: AuthContext, req: Request, res: Response): Promise<Extract<CheckResult,{action:'block'}> | null>;
export function blockBody(b: Extract<CheckResult,{action:'block'}>, flavor: 'openai'|'anthropic'): object;
export function observationFrom(p: TransactionPayload): Observation | null;
// AuthContext gains: breakerRunId?: string
```

Block reason ends with `Resume or kill it on the Agent runs page.` A flag sets `x-tokenistt-breaker: would_trip; rule=<rule>`.

- [ ] **Step 1: Write the failing unit tests.** `blockBody` shapes match spec §4.5. `observationFrom` returns `null` without `breakerRunId`, for providers `governance` and `cache`, and for `errorCode:'circuit_open'`; `/v1/messages` fresh tokens are `prompt + completion`; other endpoints use `max(0, prompt - cacheRead) + completion`; `costStatus` or `metadata.cost_status` of `COST_UNAVAILABLE` gives `priced:false`; `status:'error'` gives `failed:true`.
- [ ] **Step 2: Add failing e2e checks** in a new section `Runaway breaker`: set `breaker_settings.mode='enforce'` for the e2e organization with SQL, then wait 6 s so the settings cache expires; send `/v1/messages` with `x-tokenistt-run: loop-1` and a 5-turn identical history → 403, `error.code === 'circuit_open'`, and the fixture received no new call; run `healthy-1` on the same key → 200; a ledger row has `error_code='circuit_open'` and cost 0; a `breaker_trips` row has status `open`; a streamed `/v1/messages` call is counted (set `token_burn` to 100, and the next call on that run is 403); `/v1/chat/completions` with the OpenAI loop history → 403; in `alert_only` (wait over 5 s for the settings cache) a new loop run gets 200 with the `would_trip` header. Restore mode `off` at the end of the section so later checks are unaffected.
- [ ] **Step 3:** Run both. Expected: FAIL.
- [ ] **Step 4: Implement.** On block, send 403 and write the ledger row the same way the policy block does (provider `breaker`, cost 0, `errorCode:'circuit_open'`), then return. Release any budget reservation through that same `logTransaction` call. In `logTransaction`, as the first statement, call `breaker.observe` detached when `observationFrom` is not null, and add `breaker_run_id` to the row's metadata.
- [ ] **Step 5:** Run `ENV`, `npm run typecheck && npm test -w apps/gateway && npm run test:e2e -w apps/gateway`. Expected: 0 failures; the 45 existing checks plus the new ones pass.
- [ ] **Step 6: Commit** `feat(breaker): enforce on chat completions and native routes`.

---

### Task 6: Management API

**Files:** Create `routes/breaker.ts`. Modify `routes/management.ts` (export `endpoint`, `HttpError`, `audit`, or register the routes through a `registerBreakerRoutes(router, helpers)` function, which avoids an import cycle), `openapi.ts`. Test `apps/gateway/src/tests/breakerApi.test.ts`.

**Interfaces — Consumes:** Task 3 repository, `breaker` from Task 5. **Produces:** the six routes in spec §5.3. Responses: list → `TripRow[]`; get → `TripRow & {session}`; resume and kill → `TripRow`; settings → `{ mode, thresholds, cooldownSeconds }`. `PATCH` body: any subset of those three.

- [ ] **Step 1: Write the failing tests:** viewer can GET trips and settings; viewer and developer get 403 on resume and kill; finance gets 403 on `PATCH` settings and developer gets 200; organization B gets 404 for A's trip on get, resume and kill, an empty list, and its own settings; resume on a resumed trip is 409; resume and kill and settings changes each add an `audit_log` row (`breaker.resume`, `breaker.kill`, `breaker.settings`); `PATCH` with `mode:'x'`, a negative or non-numeric threshold, an unknown rule, or `cooldownSeconds` outside 60–86400 is 400; after resume the next gateway check for that run allows.
- [ ] **Step 2:** Run `ENV`, then the file. Expected: FAIL.
- [ ] **Step 3: Implement.** Order for decisions: ownership lookup (404) → `decideTrip` (409 on null) → `breaker.resume` or `breaker.kill` → audit. `PATCH` calls `breaker.invalidateSettings`. Add the routes to `ROUTES` in `openapi.ts` with tag `Agent runs`.
- [ ] **Step 4:** `npm test -w apps/gateway`. Expected: PASS, including the OpenAPI drift test.
- [ ] **Step 5: Commit** `feat(breaker): management API with RBAC and audit`. Ask before pushing and opening PR2.

---

### Task 7: Dashboard

**Files:** Create `apps/dashboard/app/runs/page.tsx`. Modify `app/api/gateway/[...path]/route.ts` (`ALLOWED_ROOTS` gains `'breaker'`), `lib/navConfig.tsx`, `components/Badge.tsx` (tones `open`→red, `flagged`→amber, `resumed`→green, `killed`→red), `app/page.tsx`.

**Interfaces — Consumes:** Task 6 routes via `useGateway` / `gatewayFetch`.

- [ ] **Step 1: Proxy and nav:** `{ href: "/runs", label: "Agent runs" }` under Control, with `SECTION_META` `{ title: "Agent runs", kicker: "Control", desc: "Runs that looped or ran away, and what was done about them." }`.
- [ ] **Step 2: Build the page** following `app/approvals/page.tsx`: mode selector (`PATCH breaker/settings`, confirm before `enforce`); counts of open, flagged and resumed; `SimpleTable` of run, rule, reason, tokens, cost (append `(incomplete)` when `costComplete` is false), time, status; Resume and Kill for `open` rows, with a confirm on Kill; expandable detail from `GET breaker/trips/{id}` showing evidence and the linked session, or "No synced CLI session for this run"; empty text "No runaway runs detected."
- [ ] **Step 3: Refresh** every 3 s while `document.visibilityState === 'visible'`, without flashing the loading note or collapsing the open row. If `useGateway` sets `loading` on reload, use `gatewayFetch` with local state in this page.
- [ ] **Step 4: Verify:** `npm run typecheck -w apps/dashboard && npm run build -w apps/dashboard`. Expected: both succeed.
- [ ] **Step 5: Overview banner:** when `GET /api/gateway/breaker/trips?status=open` returns rows, show "N agent run(s) stopped" linking to `/runs`; show nothing on error.
- [ ] **Step 6: Commit** `feat(dashboard): agent runs page`.

---

### Task 8: Demo script

**Files:** Create `scripts/demo-runaway.mjs`. Modify `docs/GUIDE.md` (new section "Runaway breaker demo").

**Interfaces — Consumes:** gateway HTTP API only. Env: `GATEWAY_URL` (default `http://localhost:3000`), `TOKENISTT_API_KEY` (required), `FAKE_PORT` (4600).

- [ ] **Step 1: Write it.** Start the fake Anthropic upstream on `FAKE_PORT`; model `demo-agent-model` (unpriced on purpose). Each reply asks for a tool call; the script plays the tool result. Run `demo-stuck-<time>` always gets the same failing `npm test` output. Run `demo-healthy-<time>` gets a different file read each turn and sends alongside it, one turn per 1.5 s. Print one line per turn. On 403 print the reason, then retry every 3 s: when resumed, continue; when the message starts `This run was killed.`, or after 5 minutes blocked, stop the stuck run (the healthy run continues). Ctrl+C stops cleanly. On startup, print the exact `ANTHROPIC_BASE_URL=http://127.0.0.1:4600 ANTHROPIC_API_KEY=fake-demo-key` setting the gateway needs, and fail with that hint if the first call does not reach the fake. Support `--once` (exit 0 after the first block, 1 if no block in 20 turns) for verification. Label all output "simulated agent, fake upstream".
- [ ] **Step 2: Verify:** start the gateway with those variables on a free port, set mode `enforce`, run `node scripts/demo-runaway.mjs --once`. Expected: blocked at turn 5 or 6, healthy run never blocked, exit 0.
- [ ] **Step 3: Verify in the browser** with Task 7's page: trip appears, Resume lets turns continue, second trip appears, Kill stops it, Audit log and Alerts show entries. Save a screenshot for the user.
- [ ] **Step 4: Commit** `feat: runaway agent demo`. Ask before pushing and opening PR3.

---

### Task 9: CLI

**Files:** Create `cli/src/commands/breaker.ts`. Modify `cli/src/program.ts` (register, help group "Gateway and cost"), `src/services/doctor.ts`, `src/tui/data.ts`, `scripts/e2e-gateway.mjs`, `cli/README.md`. Test `cli/tests/breaker.test.ts` (fake fetch, as `reports.test.ts` does).

**Interfaces — Consumes:** Task 6 routes through `ctx.makeClient().request('management', method, path, o)`. **Produces:** `registerBreaker(program: Command, getCtx: (cmd: Command) => Context): void`.

- [ ] **Step 1: Write the failing tests:** `breaker list --json` prints the API rows; `list --status open` sends `?status=open`; `status` shows mode and counts; `resume <id>` POSTs the resume path; `kill <id>` without `--yes` in a non-interactive run exits with the usage code and sends nothing; `kill <id> --yes` POSTs; `mode enforce --yes` sends `PATCH {"mode":"enforce"}`; `mode nonsense` is a usage error; a 404 from `status` mentions that the gateway has no breaker; 409 on resume prints the gateway's message; `watch` prints each new trip once across two polls (inject sleep and a poll limit).
- [ ] **Step 2:** `cd cli && node --import tsx --test tests/breaker.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with the existing output and confirm helpers (`core/output.ts`, `core/prompt.ts`; copy how `policy apply` confirms). `watch` polls every 2 s, keeps running through a network error with one warning, and strips control characters from server strings before printing.
- [ ] **Step 4: Doctor:** add a check "Runaway breaker" reporting the mode; a 404 is a warning, not a failure. Add a doctor test for both.
- [ ] **Step 5: App activity:** in `tui/data.ts`, when a gateway is connected, add one activity line per new open trip, following how gateway up/down changes are narrated. Add a unit test in `tui-units.test.ts`.
- [ ] **Step 6: e2e:** post a loop through the gateway in `enforce`, then `breaker list --json` shows it, `breaker resume <id>` succeeds, and the second organization's list is empty.
- [ ] **Step 7:** `npm run typecheck -w cli && npm test -w cli && npm run test:e2e -w cli`. Expected: 0 failures.
- [ ] **Step 8: Commit** `feat(cli): breaker commands`. Ask before pushing and opening PR4.

---

### Task 10: Calibration and docs

**Files:** Modify `README.md`, `docs/GUIDE.md`, `docs/CONNECT.md`, `.claude/CLAUDE.md` (migrations range, breaker in §2), the spec.

- [ ] **Step 1: Calibrate.** Replay or run a normal agent session in `alert_only`. A real Claude Code session through the gateway needs a real Anthropic key and bills the user: **ask first**. Without it, run the healthy half of the demo for 100 turns and record that calibration used simulated traffic only. Expected: no flags.
- [ ] **Step 2: Real client check** (only if the user supplies a key): confirm a normal session completes through the gateway and note `count_tokens`, rate limit and body size behaviour in spec §5.7.
- [ ] **Step 3: Docs:** README feature row, "What works today" listing only what tests cover, and "Known gaps": simulated-traffic calibration, real-client status, per-instance memory fallback, changing-output loops, chat completions has no tool-call output.
- [ ] **Step 4: Full run:** `ENV`, then `npm run typecheck && npm run build && npm test && npm run test:e2e -w apps/gateway && npm run test:e2e -w cli`. Report the actual counts.
- [ ] **Step 5: Commit** `docs: runaway breaker`.

---

### Task 11: SDK errors (cuttable)

**Files:** Modify `packages/sdk-ts/src/core/errors.ts`, `src/client.ts` (`Attribution` gains `run`), `src/index.ts`, `tests/smoke.cjs`; `packages/sdk-python/tokenistt/errors.py`, `__init__.py`, `core/base_client.py` (only if needed so `run` becomes `x-tokenistt-run`), `tests/smoke.py`.

**Interfaces — Produces:** `class BreakerOpenError extends APIError { readonly tripId?: string; readonly rule?: string }`; Python `BreakerOpenError(APIError)` with `trip_id`, `rule`.

- [ ] **Step 1: Failing smoke assertions:** a 403 with `code:'circuit_open'` raises `BreakerOpenError` with `tripId` and `rule`, after exactly one request (no retry); another 403 stays `APIError`; attribution `{run:'r1'}` sends `x-tokenistt-run: r1`.
- [ ] **Step 2:** `npm test -w packages/sdk-ts` and `PYTHONUTF8=1 python packages/sdk-python/tests/smoke.py`. Expected: FAIL.
- [ ] **Step 3: Implement** in `makeErrorFromResponse` and `make_error_from_response`, reading both `body.error.*` and `body.*`.
- [ ] **Step 4:** Rerun. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sdk): BreakerOpenError`.

---

### Task 12: MCP tool (cuttable)

**Files:** Modify `apps/mcp-server/src/server.ts`, `src/test-tools.ts`, `README.md`.

**Interfaces — Produces:** tool `list_breaker_trips({ status?: 'flagged'|'open'|'resumed'|'killed'|'expired' })`, read-only.

- [ ] **Step 1: Add the tool** following `list_cost_centers`, calling `dash("/api/gateway/breaker/trips", …)`. Empty result text: "No runaway runs detected." Read `api.ts` first; if `dash` cannot pass the proxy's session check in `jwt` mode, report that limit in the README. No resume or kill tool.
- [ ] **Step 2: Add it to `test-tools.ts`** and run it against a running stack. Expected: the tool lists trips from the demo.
- [ ] **Step 3:** `npm run typecheck -w apps/mcp-server && npm run build -w apps/mcp-server`.
- [ ] **Step 4: Commit** `feat(mcp): list breaker trips`. Ask before pushing and opening PR5.
