
# Relay Desk chat demo

Relay Desk is a fictional SaaS site for showing what website chatbot spend buys. Chat and classification use the real OpenAI `gpt-4o-mini` model through Tokenistt. Starting a trial and upgrading record conversions with opaque IDs and collect no email or payment information.

## Run locally

1. Start the gateway with PostgreSQL, Redis, and an OpenAI provider key. Run `npm run migrate` from the repository root.
2. Create a dedicated demo organization and issue a virtual key for it. Sign into the dashboard for that organization.
3. Set `TOKENISTT_VIRTUAL_KEY` to the demo virtual key and `DEMO_COOKIE_SECRET` to a unique secret of at least 32 characters. Set `GATEWAY_URL` if the gateway runs somewhere other than `http://127.0.0.1:3000`.
4. Run `node examples/saas-chat-demo/server.mjs` with Node 20 or later. Open `http://127.0.0.1:3090` and the dashboard's Customer Economics page.

The server binds to loopback, permits 12 chat messages per signed visitor and 120 total per process, and can make two model calls per message. The demo panel tracks gateway-reported cost for this server process. Browser cookies identify the visitor while the demo server holds session, counters and conversion state in memory. To begin a clean demo after restarting the server, use a fresh browser session.

## Seed the dashboard

Use an isolated demo organization, separate from production. Set `SIMULATED_VIRTUAL_KEY` to a key for that demo organization, set `CONFIRM_DEMO_ORG=yes`, and run `node examples/saas-chat-demo/simulate.mjs`. It records invented traffic through ingest without making provider calls. The dashboard flags it, and **Live traffic only** filters it out. Running the simulator twice creates two independent batches.

## Three-minute walkthrough

1. Start with the total chat AI spend, then ask the Relay Desk chatbot about pricing. Watch the per-visitor spend and classifier overhead update.
2. Refresh Customer Economics and open the visitor's timeline. Start a trial and upgrade. Refresh again and open the customer with the same earlier model calls.
3. Show the cost per lead and customer alongside the spend on visitors who never converted. Then compare topic costs and conversion counts. Call out that the patterns in any seeded traffic are invented and topic conversion rates show correlation.
4. Toggle **Live traffic only** and check the dashboard against the real conversation.

## Known limits

- The gateway resolves links as they exist when the report is read, including conversions after the selected cost period. First-seen dates come from the available transaction ledger.
- Clearing a cookie creates a new visitor. Sessions display one topic, using the latest label. The demo sends message text to the configured model provider for both the reply and classification.
- Reported spend covers model calls through Tokenistt. Unpriced calls are flagged and excluded from dollar totals.
- The demo does not include production consent or visitor-tracking privacy controls.
