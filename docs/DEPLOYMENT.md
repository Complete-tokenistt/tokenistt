# Deploy and operate Tokenistt

This is the operator guide for running Tokenistt beyond your own laptop. It describes what the Docker Compose
stack does today, including its limits. Nothing here is a managed service: you run it, you back it up.

Use a fixed Compose project name (`-p tokenistt` below) for the lifetime of an installation. Compose uses it to name
containers, networks and volumes. For an existing installation, keep the current project name so the stack keeps
using its Postgres and gateway queue volumes.

## 1. First run

```sh
node scripts/setup.mjs                               # writes .env with fresh secrets; never overwrites an existing value
docker compose -p tokenistt up --build -d --wait
docker compose -p tokenistt ps
```

Open <http://localhost:3001/login>. The first visit shows **Set up Tokenistt**: enter an organization name, your
email, a password, and the setup token, which is `ADMIN_SECRET` from your `.env`. That creates the owner account and
closes the setup form. Further users join by invitation from an owner or admin.

Defaults are deliberately conservative:

| Setting | Default | Meaning |
|---|---|---|
| `BIND_ADDR` | `127.0.0.1` | Gateway (3000) and dashboard (3001) listen on this machine only |
| `AUTH_MODE` | `jwt` | Sign-in required. `open` means no login: throwaway local installs only |
| Postgres, Redis | not published | Reachable only on the Compose network. Redis requires `REDIS_PASSWORD` |
| `METRICS_TOKEN` | required | `/metrics` needs `Authorization: Bearer <token>` |

To reach the database from the host: `docker compose -p tokenistt exec postgres psql -U tokenistt tokenistt`.

To run another installation alongside it, give the second project its own directory, generated `.env`, project name
and host ports (`GATEWAY_PORT`, `DASHBOARD_PORT`). Set its `PUBLIC_GATEWAY_URL` to the address developers will use.

Set `MOCK_PROVIDER=0` for a deployment serving real traffic, configure provider keys, and verify one metered request
through the gateway before directing clients to it.

## 2. Serving other machines (TLS)

Tokenistt does not terminate TLS itself. The Compose file includes an optional Caddy profile:

```sh
# .env
DOMAIN=tokenistt.example.com                       # must resolve to this host; ports 80/443 open
PUBLIC_GATEWAY_URL=https://tokenistt.example.com
CORS_ORIGINS=https://tokenistt.example.com
TRUST_PROXY=1                                      # one proxy in front of the gateway

docker compose -p tokenistt --profile tls up -d --wait
```

Caddy obtains a certificate automatically. It forwards the developer-facing gateway paths (`/v1/chat/completions`,
`/v1/batch/chat/completions`, `/v1/messages`, `/v1/embeddings`, `/v1/models`, `/v1/model-connections`, `/v1/openapi.json`, `/v1/ingest/*`, `/v1/sync`,
`/v1/logs`, `/v1/usage/*`, `/v1/admin/*`, `/health`, `/ready`) to the gateway and everything else to the dashboard.
Developers and the CLI use `https://<DOMAIN>` as the gateway address.

- `/metrics` is not exposed on the public address.
- `/v1/admin/*` is reachable so managers can use `tokenistt usage`, `tokenistt cost` and `tokenistt auth status`
  with a signed-in dashboard token. Requests carrying the operator `X-Admin-Secret` header are refused at the proxy:
  use the operator secret only from the private network.
- `DOMAIN=localhost` gives a locally trusted certificate, handy for trying the profile.

Using your own proxy (nginx, ALB, Traefik) instead: keep `BIND_ADDR=127.0.0.1`, proxy to ports 3000 and 3001, set
`TRUST_PROXY` to the number of proxies so rate limits see real client IPs, and apply the same path rules. Keep
`COOKIE_SECURE` on. If you must serve the dashboard over plain HTTP on a trusted network, set `COOKIE_SECURE=false`,
otherwise browsers drop the session cookie and login appears to do nothing.

## 3. Health and monitoring

- `GET /health` (gateway): liveness. 200 while the process serves requests; `status` is `degraded` and `database`
  is `unreachable` when Postgres is down.
- `GET /ready` (gateway): 503 until startup completes, and while a configured database or required Redis
  (`REDIS_REQUIRED=true`, the Compose default) is unavailable. Use it to take an instance out of rotation.
- `GET /api/health` (dashboard): 200, or 503 when the database is unreachable.
- `GET /metrics` (gateway, bearer `METRICS_TOKEN`): Prometheus text format.

The gateway fails open: if Postgres is down, requests still proxy and usage events queue to a file on the
`gateway_tx_queue` volume, replaying when the database returns. If Redis restarts, the client reconnects and `/ready`
recovers without restarting the gateway. Keep the queue volume: events queued while the database is down exist only
there.

## 4. Backups

Postgres is the system of record. Back up three things, and record the deployed Git commit or image digests with them:

1. **The database**
   ```sh
   docker compose -p tokenistt exec -T postgres pg_dump -U tokenistt -Fc -f /tmp/tokenistt.dump tokenistt
   docker compose -p tokenistt cp postgres:/tmp/tokenistt.dump ./tokenistt-$(date +%F).dump
   ```
2. **Your `.env`**, above all `MASTER_KEY`. It encrypts provider keys and connector credentials. A database backup
   without the matching `MASTER_KEY` cannot decrypt them, and there is **no key-rotation tool yet**.
3. The `gateway_tx_queue` volume if you care about events queued during an outage. Quiesce writes for a coordinated
   backup of the database and queue.

Test every backup by restoring it into an isolated project before you need it (see section 6).

## 5. Upgrading

```sh
# back up first (section 4)
git pull                                            # or check out the release tag
node scripts/setup.mjs                              # adds any new required secrets to .env, changes nothing else
docker compose -p tokenistt up --build -d --wait    # the migrate service applies new SQL before the gateway starts
```

Migrations run under an advisory lock, one transaction per file, and are recorded in `schema_migrations`. There are
no down-migrations. Read the release notes before upgrading across several versions.

## 6. Roll back

For an application-only change with a compatible schema, bring up the previously recorded release using the same
project and original configuration. Where the old application needs the old schema, restore the pre-upgrade backup to
a fresh Postgres volume in an isolated project, then switch traffic after verification:

```sh
docker compose -p tokenistt-restore up -d --wait postgres
docker compose -p tokenistt-restore cp ./tokenistt.dump postgres:/tmp/tokenistt.dump
docker compose -p tokenistt-restore exec -T postgres createdb -U tokenistt tokenistt_restored
docker compose -p tokenistt-restore exec -T postgres pg_restore -U tokenistt --no-owner -d tokenistt_restored /tmp/tokenistt.dump
docker compose -p tokenistt-restore exec -T postgres psql -U tokenistt -d tokenistt_restored -c 'SELECT count(*) FROM users'
```

Point the previous release's gateway and dashboard at the restored database with the original `MASTER_KEY`, and verify
sign-in, request history and current usage totals before switching traffic. Keep the failed deployment and its volumes
until queued or post-backup writes are accounted for.

## 7. Data retention

By default **nothing is ever deleted**: `transactions` is the immutable record of spend. The gateway creates monthly
partitions ahead of time. To cap growth, opt in:

```sh
TRANSACTIONS_RETENTION_MONTHS=24
```

Once a day the gateway then drops monthly partitions that ended more than 24 months ago. This is irreversible, and
reports for those months will no longer be reproducible from raw requests, so export first if you need them. Hourly
rollups (`hourly_spend`) are not pruned.

## 8. Limits you should know about

- One Postgres instance, no replication or multi-region story. Plan on backups, not failover.
- One gateway container is the tested topology. Running several replicas is not supported yet: the connector scheduler
  and maintenance jobs would run on each, and the on-disk event queue is per replica.
- No SSO (OIDC/SAML) and no Postgres row-level security. Access is the dashboard's email and password, invitations,
  and personal or application keys.
- Containers run as root and are not resource-limited by default. Add limits and a log driver that fits your platform.
- See [ENTERPRISE_READINESS.md](ENTERPRISE_READINESS.md) for the acceptance checks and remaining work.
