# Troubleshooting

Common errors new users hit when running Tokenistt, verified against the gateway and dashboard source code.
For a broader walkthrough, see the [User guide](GUIDE.md).

---

## 1. Cost shows `$0.00` with `COST_UNAVAILABLE`

### What you see

- Request cost is recorded as `$0.00` (token counts are still saved).
- Response headers include:
  - `x-tokenistt-cost: 0.000000`
  - `x-tokenistt-cost-status: COST_UNAVAILABLE`
- Gateway logs print:
  ```text
  [Pricing] No pricing found for <provider>:<model> — COST_UNAVAILABLE. Cost set to $0.00 (token counts preserved).
  ```

### Why

Tokenistt never invents or guesses a price. When pricing a request (`apps/gateway/src/services/pricing.ts` and `apps/gateway/src/services/pricingDb.ts`), it looks up the model in Postgres (`model_catalog`, cached in memory for 5 minutes) or the built-in fallback map (`PRICING`).

Matching is intentionally strict: it tries the exact model name and then strips a trailing snapshot suffix (`-YYYY-MM-DD`, `-YYYYMMDD`, or `-latest`). It **does not** match by prefix—for example, `gpt-4.1` will not borrow the `gpt-4` price, and `claude-haiku-5-5` is intentionally left unpriced because its rate depends on prompt length.

*(Self-hosted `ollama` models return `$0.00` with status `ok`, not `COST_UNAVAILABLE`.)*

### Fix

1. Add a versioned price row to `model_catalog` via a numbered migration in `packages/db/drizzle/` (never edit an existing price in place).
2. As a fallback (or when running without a database), `PRICING` in `apps/gateway/src/services/pricing.ts` is also merged for any model not yet present in `model_catalog` (`apps/gateway/src/services/pricingDb.ts`).
3. Restart the gateway (or wait up to 5 minutes for the `model_catalog` cache TTL to expire).

---

## 2. `approval_required` (`403`)

### What you see

- **OpenAI-compatible (`POST /v1/chat/completions`):** HTTP `403`:
  ```json
  {
    "error": {
      "message": "Request requires administrative approval under policy: \"...\"",
      "type": "approval_required_error",
      "code": "approval_required",
      "approval_id": "<uuid>"
    }
  }
  ```
- **Anthropic native (`POST /v1/messages`):** HTTP `403`:
  ```json
  {
    "type": "error",
    "error": {
      "type": "approval_required_error",
      "message": "Request requires administrative approval under policy: \"...\""
    }
  }
  ```
  *(The Anthropic-shaped response omits `code` and `approval_id` in the body.)*
- If the request is later denied, `/v1/chat/completions` returns HTTP `403` with `code: "approval_denied"` and the message `Approval <id> was denied by <decider>.`.

### Why

An active governance policy with `actions.effect: "require_approval"` matched the request (`apps/gateway/src/db/policies.ts`). Tokenistt creates a `pending` row in `approval_requests` (`apps/gateway/src/services/approvals.ts`) keyed by a SHA-256 fingerprint of `(organizationId, virtualKeyId, model, messages)` and sends notifications if configured.

### Fix

1. Approve (or deny) the request in the dashboard under **Approvals**, or via the management API:
   ```bash
   curl -X POST "http://localhost:3000/v1/admin/approvals/<approval_id>/approve?organization_id=1" \
     -H "x-admin-secret: $ADMIN_SECRET"
   ```
   - Operator requests using `X-Admin-Secret` **must** pass a numeric `organization_id` (query param, `X-Organization-Id` header, or body).
   - With a dashboard session JWT, the user's role must have `approvals:decide` (`owner`, `admin`, or `finance`).
   - If the approval was already decided or has expired, the API returns HTTP `409` (`Approval is no longer pending (already decided or expired).`).
2. Retry the **exact same request** (same virtual key, model, and `messages`) before the approval expires (`expires_at`, **24 hours** by default in `packages/db/drizzle/0011_oss_core.sql`).

---

## 3. Request blocked by a budget (`hard_cap`) or throttled (`auto_throttle`)

### What you see

- **`hard_cap` (blocked — HTTP `429`):**
  - Virtual-key check / atomic Redis reservation (`apps/gateway/src/db/auth.ts`):
    ```json
    {
      "error": {
        "message": "Budget exceeded: $X.XXXX used of $Y.YY limit",
        "type": "budget_exceeded",
        "code": "budget_exceeded",
        "limit_usd": 10,
        "used_usd": 10.01
      }
    }
    ```
  - Hierarchical budget check (`org → team → project → virtual_key`, `apps/gateway/src/services/budgetEngine.ts`):
    - On `/v1/chat/completions`: HTTP `429` with `type: "budget_exceeded_error"`, `code: "budget_exceeded"`, and `scope`.
    - On `/v1/messages`: HTTP `429` with `{ "type": "error", "error": { "type": "rate_limit_error", "message": "Budget cap of $... exceeded ..." } }`.
- **`auto_throttle` (delayed, not blocked):**
  - The request still succeeds, but the gateway pauses before forwarding it for `BUDGET_THROTTLE_MS` (default `500` ms).
  - Response headers include `x-tokenistt-budget-level: critical` and `x-tokenistt-budget-percent`.
- **Early warnings (allowed):**
  - On `/v1/chat/completions`, virtual-key spend at or above 80% adds `x-tokenistt-budget-warning: true` and `x-tokenistt-budget-remaining`.
  - Hierarchical budgets at or above their `warn` (default `80%`) or `critical` (default `90%`) threshold add `x-tokenistt-budget-level` and `x-tokenistt-budget-percent`.

### Why

Spend for the virtual key or a matching organization/team/project budget crossed its configured threshold:
- `< warn` (default 80%): allowed normally.
- `>= warn` and `< critical`: allowed, alert/audit logged.
- `>= critical` (default 90%) and `< 100%`: `auto_throttle` delays the request by `BUDGET_THROTTLE_MS`; other modes notify. *(Note: in `apps/gateway/src/services/budgetEngine.ts`, the throttle delay only triggers when there is a matching active row in the `budgets` table.)*
- `>= 100%`:
  - **Hierarchical `budgets` table rows:** `hard_cap` rejects with HTTP `429`; `alert_only` and `auto_throttle` allow the request and record `level: "exceeded"` with `action: "notify"`.
  - **Virtual key's own `budget_cap_usd`:** `apps/gateway/src/db/auth.ts` blocks with HTTP `429` (`BudgetExceededError`) whenever `enforcement_mode !== 'alert_only'` — meaning `auto_throttle` on a virtual key **still blocks at 100%**.

### Fix

- Increase `cap_usd` (must be `>= 0.01`) or change `enforcement_mode` in **Budgets**, or via `PATCH /v1/admin/budgets/<public_id>` (pass the budget's UUID `public_id`, and include `?organization_id=<id>` when using `X-Admin-Secret`).
- Wait for the budget period (`daily`, `weekly`, `monthly`) to reset.
- If `auto_throttle` delays are too slow (or unintended), adjust `BUDGET_THROTTLE_MS` on the gateway or raise the budget's `critical_threshold_pct`.
- Check whether Redis is running if you expect atomic cross-instance reservation checks; the gateway fails open on internal budget-query errors.

---

## 4. Dashboard can't reach the gateway (`GATEWAY_URL`, ports, `AUTH_MODE`)

### What you see

- Dashboard pages backed by the management API show:
  ```text
  Gateway unreachable at http://localhost:3000.
  Is the gateway running and reachable from the dashboard (GATEWAY_URL)?
  ```
  (HTTP `502` from `/api/gateway/[...path]` in `apps/dashboard/app/api/gateway/[...path]/route.ts`.)
- Or HTTP `401` with:
  ```text
  No gateway credentials: sign in, or set ADMIN_SECRET on the dashboard server.
  ```

### Why

- **Wrong `GATEWAY_URL` or port mismatch:** The dashboard proxy reads `GATEWAY_URL`, falling back to `NEXT_PUBLIC_GATEWAY_URL`, then `http://localhost:3000`. The gateway listens on `PORT` (default `3000`), and Docker Compose publishes `GATEWAY_PORT` (`3000`) and `DASHBOARD_PORT` (`3001`) on `BIND_ADDR` (default `127.0.0.1`). Inside Docker Compose, the dashboard must use the internal service URL (e.g. `http://gateway:3000`), not `localhost`.
- **`AUTH_MODE` / credentials mismatch:**
  - `AUTH_MODE=jwt` (default): requires signing in; the proxy forwards your session cookie as `Authorization: Bearer <token>`. The gateway validates that JWT with its own `JWT_SECRET`.
  - `AUTH_MODE=open`: skips login and forwards `X-Admin-Secret: $ADMIN_SECRET` with `organization_id` set to `OPEN_ORG_ID` (default `1`). If `ADMIN_SECRET` is unset on the dashboard server, the proxy returns `401`.
- **Browser CORS (direct gateway calls):** `CORS_ORIGINS` defaults to `http://localhost:3001` in `docker-compose.yml`.

### Fix

1. Verify the gateway is up and reachable from the same network/container as the dashboard:
   ```bash
   curl http://localhost:3000/health
   ```
2. Set `GATEWAY_URL` on the dashboard to match the gateway's actual host and `PORT` (or `http://gateway:3000` in Compose).
3. If using `AUTH_MODE=open`, set the **same** `ADMIN_SECRET` on both the gateway and dashboard, and set `OPEN_ORG_ID` if your org id is not `1`.
4. If using `AUTH_MODE=jwt`, sign in again and confirm `JWT_SECRET` matches on both services.

---

## 5. `MASTER_KEY` / `JWT_SECRET` errors at startup (and first auth)

### What you see

- **Gateway startup (`NODE_ENV=production`, `apps/gateway/src/config/secrets.ts`):** exits with code `1`:
  - `[FATAL SECURITY ERROR] Missing required environment variables in production: ...` (checks `DATABASE_URL`, `ADMIN_SECRET`, `ENCRYPTION_KEY`, `MASTER_KEY`)
  - `[FATAL SECURITY ERROR] MASTER_KEY is using a known insecure default. Set a unique, random MASTER_KEY in production.`
  - `[FATAL SECURITY ERROR] MASTER_KEY must be at least 32 characters in production.`
  - `[FATAL SECURITY ERROR] ENCRYPTION_KEY must be at least 32 characters in production.`
- **Gateway BYOK vault (`NODE_ENV=production` or `GATEWAY_REQUIRE_AUTH=true`, `apps/gateway/src/services/vault.ts`):** throws:
  - `[FATAL] MASTER_KEY is not set. Cannot encrypt/decrypt provider API keys. Set MASTER_KEY in your environment.`
- **Gateway management API (`apps/gateway/src/middleware/adminAuth.ts`):** HTTP `401` when a Bearer token is sent:
  - `Bearer tokens are disabled: JWT_SECRET is not configured on the gateway.`
- **Dashboard (`NODE_ENV=production` or `STRICT_AUTH=true`, `apps/dashboard/lib/auth.ts`):** throws on first auth call:
  - `[FATAL SECURITY] JWT_SECRET is not set. Set a strong, unique JWT_SECRET in production.`
  - `[FATAL SECURITY] JWT_SECRET is too short (<n> chars). Minimum 32 characters required.`
  - `[FATAL SECURITY] JWT_SECRET is using a known insecure default. Set a unique, random JWT_SECRET.`
- **Docker Compose:** refuses to start if `ADMIN_SECRET`, `ENCRYPTION_KEY`, `MASTER_KEY`, or `JWT_SECRET` is missing in `.env`.
- **Development mode:** logs `[SECURITY WARNING]` messages and continues using insecure placeholders.

### Why

Production checks reject missing, short (`< 32` characters), or known-default secrets so encrypted BYOK provider keys (`MASTER_KEY`, AES-256-GCM) and dashboard session tokens (`JWT_SECRET`, HS256) are protected.

A couple of subtle behaviors to watch for:
- `apps/gateway/src/config/secrets.ts` does **not** validate `JWT_SECRET` at gateway startup (only `DATABASE_URL`, `ADMIN_SECRET`, `ENCRYPTION_KEY`, and `MASTER_KEY`). A missing or short `JWT_SECRET` on the gateway therefore lets the process boot cleanly and only fails lazily with HTTP `401` when a Bearer token hits `/v1/admin/*`.
- The dashboard (`apps/dashboard/lib/auth.ts`) falls back to `ADMIN_SECRET` if `JWT_SECRET` is unset, whereas the gateway (`apps/gateway/src/middleware/adminAuth.ts`) specifically requires `JWT_SECRET` to be set and at least 32 characters long.

### Fix

1. Generate a complete `.env` automatically:
   ```bash
   node scripts/setup.mjs
   ```
   Or generate individual 32+ character secrets yourself (for example, `openssl rand -hex 32`).
2. Set the **same** `JWT_SECRET`, `ADMIN_SECRET`, and `MASTER_KEY` on both the gateway and the dashboard (`docker-compose.yml` requires `MASTER_KEY` on both so BYOK provider keys saved from Settings can be decrypted by the gateway).
3. Do not change `MASTER_KEY` after storing BYOK provider keys without re-encrypting them—if the key doesn't match, `decryptApiKey()` fails silently and returns the raw encrypted blob instead of the plaintext API key.
