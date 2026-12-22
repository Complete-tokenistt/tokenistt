# Enterprise deployment and developer workflow

## Target product

An organization can operate Tokenistt on its own infrastructure. An administrator provisions the gateway, dashboard, Postgres and Redis, configures provider credentials, and invites employees. Employees authorize a personal CLI key, connect coding agents or applications, and send measured usage through the gateway. Managers can inspect organization and team spending, request receipts, employee token usage, budgets and audit history. Nano runs on each developer's machine with the CLI and supplies repository context through MCP.

For initial rollout, target a single-region installation serving 1,000 to 10,000 members. Size infrastructure using measured concurrency and actual request rates instead of headcount alone. A readiness claim requires the acceptance checks below to pass in a deployment equivalent to the customer's environment.

## Implementation sequence

1. **Safe deployment.** Idempotent secret setup, isolated Compose projects, database migrations, gateway and dashboard readiness, Redis recovery, backup and restore, TLS reverse proxy and documented environment variables.
2. **Identity and access.** Employee invitations and authenticated personal CLI credentials, organization-scoped resource queries, expiry and revocation, and accurate request attribution. Add managed identity (OIDC/Entra ID is a first integration candidate), automated provisioning/offboarding, team-level permissions, and session invalidation before a large enterprise rollout.
3. **Reliable accounting.** Keep provider-reported tokens and estimated measurements distinct, deduplicate retried usage events, preserve audit records, show unknown pricing explicitly, and verify that totals reconcile with the ledger. Dashboard pagination and organization totals must remain correct when thousands of employees are registered.
4. **Local Nano.** Default to Nano v1, the approximately 366 MB Granite 350M Ollama profile. Provide explicit model installation, status and project synchronization, use a bounded initial context, retain local cache and repository memory, and make model unavailability recoverable. Evaluate evidence selection and review against representative repositories before relying on their output. The larger v1.1 profile is an optional quality comparison.
5. **Operations and scale.** Establish measured service-level objectives, monitor gateway latency/errors and queue age, test Redis and Postgres interruption, provision database connection capacity, tune indexes against representative volumes and move local durable queues to a shared durable delivery mechanism before horizontal gateway scaling. Add rolling upgrades, dependency/security checks and disaster recovery exercises.

## Release acceptance checks

| Area | Acceptance check |
| --- | --- |
| Install and upgrades | Starting a fresh Compose project reaches healthy gateway and dashboard services after migrations. Re-running setup preserves its secrets. A backup restores to an isolated project and successfully upgrades. |
| Identity | Employees sign in and obtain separate, revocable credentials. Expired or revoked credentials fail. An employee cannot access another organization's data or override the identity assigned to a personal key. |
| Accounting | Replay and concurrent ingestion do not double-count events. Token, request and cost totals reconcile with the stored ledger, including across pages and for unpriced models. |
| Local intelligence | From a fresh CLI installation, a developer can install Nano, check runtime status, sync a repo, and retrieve context. Re-running installation reuses existing weights. When Ollama is unavailable the ordinary repository workflow still works. |
| Performance | Exercise at least 1,000 distinct employee credentials and representative concurrent streaming and ingestion traffic. Record gateway overhead, p95/p99 latency, queue lag, DB connections, Redis latency, memory and error rate. Increase load until capacity or an agreed latency target is reached. |
| Resilience | Interrupt Redis, restart the gateway, and interrupt Postgres in staging. Check the agreed budget-policy behavior, queue recovery and ledger reconciliation. Test graceful shutdown during active streams. |
| Identity lifecycle | Verify enterprise identity integration, least-privilege manager/employee permissions, offboarding and audit history with the customer's identity configuration. |

## Deployment boundary

The current server stack is a single gateway, dashboard, Postgres and Redis deployment. The repository has integration and end-to-end tests, but it needs measured load and recovery evidence on representative infrastructure before claiming support for the target population. OIDC/SAML, directory provisioning, team-scoped RBAC and shared durable queues are subsequent implementation work. Keep the actual readiness matrix in [TESTING.md](TESTING.md), with installation and recovery instructions in [DEPLOYMENT.md](DEPLOYMENT.md).

Ship each independently testable improvement in a focused pull request with a verification note. Keep the landing-page repository focused on showcasing the product.
