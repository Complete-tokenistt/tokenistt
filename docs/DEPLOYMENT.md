# Deploy and recover Tokenistt

Use a fixed Compose project name for the lifetime of an installation. Compose uses it to name containers, networks,
and volumes. For an existing installation, keep the current project name so the stack keeps using its Postgres and
gateway queue volumes.

## Local deployment

```sh
node scripts/setup.mjs
docker compose -p tokenistt up --build -d --wait
docker compose -p tokenistt ps
```

Open <http://localhost:3001/login> and create the first owner with the setup token in `ADMIN_SECRET`.
The gateway binds to `127.0.0.1:3000` and the dashboard binds to `127.0.0.1:3001` by default.
To run another installation alongside it, give the second project its own directory, generated `.env`, project
name, and host ports. Set its `PUBLIC_GATEWAY_URL` to match the gateway address developers will use.

## Deploy behind a TLS proxy

Use `AUTH_MODE=jwt` and leave `COOKIE_SECURE` on. Keep the backend ports private and terminate HTTPS at your reverse
proxy. Set `PUBLIC_GATEWAY_URL` to the HTTPS gateway origin for setup examples. Configure `CORS_ORIGINS` for any
trusted web applications that call the gateway. Keep administrative and metrics routes on the private network.
The gateway exposes `/health` and protected `/metrics`. The gateway health payload includes database status.

Set `MOCK_PROVIDER=0` for a deployment serving customer traffic. Configure provider keys for those workloads and
verify one metered request through the gateway before directing clients to it. Preserve the gateway queue volume.

## Back up and upgrade

Record the deployed Git commit or container image digests. Securely back up `.env` with the database dump.
The same `MASTER_KEY` is required to decrypt stored credentials. Preserve the gateway queue volume when taking a
backup during an outage. Quiesce writes for a coordinated backup of the database and queue.

```sh
docker compose -p tokenistt exec -T postgres pg_dump -U tokenistt -Fc -f /tmp/tokenistt.dump tokenistt
docker compose -p tokenistt cp postgres:/tmp/tokenistt.dump ./tokenistt.dump
```

Before deploying a new version, test the dump by restoring it into a fresh database on an isolated installation.
From the new release checkout, run setup to add any newly required secrets, then run Compose against the existing
project. The migration service applies pending SQL before the gateway starts.

## Roll back

For an application-only change with a compatible schema, bring up the previously recorded release using the same
project and original configuration. Where the old application needs the old schema, restore the pre-upgrade backup
to a fresh Postgres volume using an isolated project, then switch traffic after verification. Keep the failed
deployment and its volumes until any queued or post-backup writes are accounted for.

```sh
docker compose -p tokenistt-restore cp ./tokenistt.dump postgres:/tmp/tokenistt.dump
docker compose -p tokenistt-restore exec -T postgres createdb -U tokenistt tokenistt_restored
docker compose -p tokenistt-restore exec -T postgres pg_restore -U tokenistt --no-owner -d tokenistt_restored /tmp/tokenistt.dump
docker compose -p tokenistt-restore exec -T postgres psql -U tokenistt -d tokenistt_restored -c 'SELECT count(*) FROM users'
```

Start the isolated restore project's Postgres service before copying the dump. For a rollout, point the previous
release's gateway and dashboard at the restored database, use the original encryption key, and verify sign-in,
request history, and the current usage totals before switching traffic.
