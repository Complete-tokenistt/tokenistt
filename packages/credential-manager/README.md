# Tokenistt Credential Manager (Prompt 11 — Phase 5)

A secure vault for customers' **real provider API keys** (OpenAI `sk-...`,
Anthropic `sk-ant-api03-...`, etc.). Keys are encrypted at rest via
**HashiCorp Vault Transit** or **AWS KMS**, support **rotation without
downtime**, and are **isolated per tenant** (orgs never share keys).

## Your requirements → implementation

| Requirement | Where |
| --- | --- |
| **HashiCorp Vault or AWS KMS** | `src/backends/vault.ts` (Transit) / `src/backends/kms.ts` (KMS); selectable via `CRED_BACKEND` |
| **Encrypt at rest (`sk-ant-api03-…`)** | `src/service.ts` encrypts before storing; only opaque ciphertext is persisted (`data/credentials.json`) |
| **Rotation without downtime** | `rotate()` appends a new version + flips active; prior versions retained for gateway fallback; `rotateRoot()` rotates the Vault/KMS root key |
| **Organization namespaces** | Per-org crypto key (Vault `tokenistt-<orgId>` / KMS key per org / HKDF-derived local key) and organization identifier validation |

## Run

```bash
cd packages/credential-manager
export CRED_SERVICE_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
export MASTER_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")

# Dev (no Vault/KMS needed — AES-256-GCM, local master key):
CRED_BACKEND=local npm start

# Production — Vault:
CRED_BACKEND=vault VAULT_ADDR=http://localhost:8200 VAULT_TOKEN=<token> npm start

# Production — AWS KMS:
CRED_BACKEND=kms AWS_REGION=us-east-1 AWS_KMS_KEY_ARN_PREFIX=arn:aws:kms:...:key/ npm start
```

## API

Every credential route requires `Authorization: Bearer $CRED_SERVICE_TOKEN`. The token grants
operator access across organization namespaces. Give it only to trusted backend services.

```bash
# Store a customer's Anthropic key for org "acme"
curl -X POST localhost:4000/v1/credentials \
  -H "Authorization: Bearer $CRED_SERVICE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"orgId":"acme","provider":"anthropic","apiKey":"sk-ant-api03-xxxx"}'

# Retrieve the active (decrypted) key — for the gateway, on a trusted network
curl -H "Authorization: Bearer $CRED_SERVICE_TOKEN" localhost:4000/v1/credentials/acme/anthropic

# List versions (metadata only, no plaintext)
curl -H "Authorization: Bearer $CRED_SERVICE_TOKEN" localhost:4000/v1/credentials/acme/anthropic/versions

# Rotate the provider key (keeps old versions)
curl -X POST localhost:4000/v1/credentials/acme/anthropic/rotate \
  -H "Authorization: Bearer $CRED_SERVICE_TOKEN" \
  -H 'content-type: application/json' -d '{"apiKey":"sk-ant-api03-NEWxxxx"}'

# Rotate the root key (Vault transit / KMS key rotation) — transparent to blobs
curl -X POST -H "Authorization: Bearer $CRED_SERVICE_TOKEN" localhost:4000/v1/credentials/acme/rotate-root

# Delete
curl -X DELETE -H "Authorization: Bearer $CRED_SERVICE_TOKEN" localhost:4000/v1/credentials/acme/anthropic
```

## Security notes

- **At rest:** only the ciphertext blob is stored. The plaintext key exists in
  memory only during encrypt/decrypt; the root key never leaves Vault/KMS.
- **Isolation:** even with the same `MASTER_KEY`, org A cannot decrypt org B's
  blob (per-org key derivation). With Vault/KMS, isolation is enforced by the
  vault itself via per-org keys/policies.
- **Rotation:** the gateway should read the active version and fall back to the
  previous version if a call fails — this gives zero-downtime rotation.
- **Transport:** the service binds to loopback by default. Set `CRED_BIND_HOST`
  only on a private service network with authenticated TLS. The active-key
  endpoint returns plaintext for the gateway and sets `Cache-Control: no-store`.
- **Backend is fixed per environment:** the stored ciphertext is backend-specific
  (Vault vs KMS vs local) — don't switch backends on existing data.
- The `local` backend is **dev-only**; use `vault` or `kms` in production.
