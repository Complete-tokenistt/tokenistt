# Demo runbook: the runaway agent breaker

Needs Docker, Node 22.13+, `npm install` done once, and `npm run build` done once (the CLI and SDK).
The Claude Code part also needs `claude` on the PATH. **No paid API key is needed.**

## What is real and what is simulated

| Real | Simulated |
|---|---|
| Gateway, breaker, database, dashboard, CLI, alerts, audit log | The model: `scripts/demo/fake-anthropic.mjs` returns scripted tool calls |
| In `demo:claude`: Claude Code itself, the command it runs, the results it sends back, the session the CLI records | Token counts and costs in all demo runs |
| | The older sample data on the dashboard (generated locally) |

Say this out loud during the presentation.

## Setup (15 minutes before)

```powershell
npm run demo -- --reset      # terminal 1: wait for "Demo is ready" (about 2 minutes)
```

To link your local CLI for repository session sync, run `tokenistt --api-url http://localhost:3100 login`
and click **Authorize CLI** in the browser. Use `--no-open` to print the approval link. In your repository,
run `tokenistt init` if needed and `tokenistt sync --enable`. Open **Activity → Agent sessions** on port 3101.

Terminal 2 (the live feed):

```powershell
npm run build -w cli; npm link -w cli     # once
$env:TOKENISTT_API_URL='http://localhost:3100'; $env:TOKENISTT_ADMIN_SECRET='demo-only-admin-secret-0123456789abcdef'; $env:TOKENISTT_ORG_ID='1'
tokenistt breaker watch
```

Open <http://127.0.0.1:3101/demo> and click **Run breaker demo**. Both runs share one key. The timeline shows the stuck request being blocked and the healthy run completing afterward. Choose **Resume** or **Kill** and open the linked breaker incident to show the recorded decision. Use **Connect your tool** to create a key, see a test trace, or verify traffic from your own tool.
These environment variables apply to that terminal only; your saved CLI login is not changed.

## Low-spend dashboard walkthrough

With the standard Docker Compose stack running and the Local workspace already seeded, load recent synthetic activity from the repository root:

```powershell
Get-Content packages/db/seed-dashboard-usage.sql -Raw | docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U tokenistt -d tokenistt
```

Open the dashboard and show spending and tokens on Overview, individual requests in Usage, and the sample budgets, unit economics, and provider invoices. Running the SQL again on the same day reuses the request IDs and refreshes the synthetic invoices.

## Optional terminal walkthrough

1. **Problem (30 s).** "An agent that gets stuck keeps calling the model until somebody notices."
2. **Two agents, one key (60 s).** Terminal 3: `npm run demo:agent`. One makes progress, one repeats a failing test.
3. **The stop (30 s).** After five identical results the stuck run gets a 403. The healthy one keeps going. This is the key point.
4. **Everywhere at once (60 s).** The `watch` terminal, the **Agent runs** page (open the row to show the evidence is only hashes and counts), then **Alerts**.
5. **Decide (45 s).** Click **Resume**: it continues and gets stuck again. Click **Kill**. Show **Audit log**.
6. **A real agent (60 s).** `npm run demo:claude`. Real Claude Code is stopped, shows the Tokenistt message, and the trip row shows its recorded session.

Claude Code prefixes the message with "Failed to authenticate." That is its own wording for any 403. The key is fine.

## If something goes wrong

| Symptom | Fix |
|---|---|
| "Port 3101 (or 3100, 4600) is already in use" | An earlier demo is still running. Close that terminal, or end the `node` process holding the port |
| Gateway or dashboard did not come up | Read `.demo/gateway.log` or `.demo/dashboard.log`. Is Docker running? |
| `demo:agent` is never stopped | **Agent runs** page: set mode to **Enforce** |
| Too many old trips on the page | Restart with `npm run demo -- --reset` |
| `demo:claude` fails | Skip it; `demo:agent` shows the whole loop |
| Restarting quickly | `npm run demo -- --no-build` skips the dashboard build |

Record a backup video of the full segment the day before.

## Questions the jury may ask

- **How is this different from a budget?** A budget limits spend over a period. The breaker looks at how one run behaves and stops only that run, long before a budget is reached.
- **How do you detect a loop without AI?** The request carries its own history. If the same tool call returns the same result in consecutive turns, nothing is progressing. We hash each turn and count.
- **False positives?** A changing result resets the count, a new instruction from a person resets it, and the default mode only alerts. We tested 100 healthy simulated turns with no flags. We have not calibrated on real long sessions.
- **What if the breaker crashes?** Requests go through. Redis, database and breaker faults all fail open.
- **Why 403 and not 429?** Clients retry 429. We checked that Claude Code does not retry the 403.
- **Can an agent get around it?** Yes, in some ways. It only sees model traffic through the gateway. Changing the run id does not escape the per-key rate and token limits. A loop whose output changes every time is caught only by the token, cost or length limits.
- **First of its kind?** We do not claim that. We have not surveyed other tools for it.
