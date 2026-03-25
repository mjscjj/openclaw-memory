# Scheme B implementation plan

## Objective

Build a **single-host dual-gateway lab** to validate two things without risking the current live assistant instance:

1. **short-term session storage via Redis** (using a mirror/restore sidecar, because native Redis session backend is absent in OpenClaw 2026.3.13)
2. **long-term memory via MySQL** (using a mem9-compatible Scheme-B shim)

This plan explicitly avoids touching the current live `~/.openclaw` runtime, live gateway port, or live channel credentials until the lab passes acceptance.

---

## Hard constraints

### 1) Do not break the current assistant

The existing assistant must stay on its current runtime, config, state, and gateway.

### 2) OpenClaw 2026.3.13 has no native Redis session backend

The installed build still treats `session.store` as a disk file contract (`sessions.json`).
So Redis can only be introduced safely as a **sidecar mirror/restore layer** on this version.

### 3) Long-term memory must stay private/self-hosted

Third-party SaaS memory providers are useful references, but the preferred path for this plan is **self-hosted**.

---

## Deliverables already present

### Redis short-term session track

- `ops/scheme-b/redis-session/redis-session-options.md`
- `ops/scheme-b/redis-session/redis-session-sync.mjs`
- `ops/scheme-b/redis-session/env/redis-session-sync.env.example`
- `ops/scheme-b/redis-session/systemd/openclaw-redis-session-sync.service.example`
- `ops/scheme-b/redis-session/SUMMARY.md`

### MySQL long-term memory track

- `ops/scheme-b/mysql-memory/src/server.mjs`
- `ops/scheme-b/mysql-memory/schema.sql`
- `ops/scheme-b/mysql-memory/scripts/provision-tenant.mjs`
- `ops/scheme-b/mysql-memory/scripts/smoke.sh`
- `ops/scheme-b/mysql-memory/.env.example`
- `ops/scheme-b/mysql-memory/Dockerfile`
- `ops/scheme-b/mysql-memory/SUMMARY.md`

### Isolation track

- `ops/scheme-b/isolated-cluster/README.md`
- `ops/scheme-b/isolated-cluster/docker-compose.yml`
- `ops/scheme-b/isolated-cluster/.env.example`
- `ops/scheme-b/isolated-cluster/config/openclaw.lab.json`

---

## Third-party plugin research summary

### Best fit for self-hosted shared memory

#### A. `mem9-ai/mem9`
- Best fit for a self-hosted shared-memory architecture
- Designed for OpenClaw + other agents
- Officially oriented around `mnemo-server` + TiDB/MySQL-compatible deployments
- Good long-term direction if we later upgrade from the MySQL shim to a fuller server

**Use in this plan:** conceptual target / compatibility reference

#### B. `openclaw-redis-agent-memory`
- Redis-backed long-term memory plugin using Redis vector search
- Good if we decide to keep **both short-term and long-term** data in Redis-backed infra
- Does **not** solve OpenClaw session storage natively

**Use in this plan:** alternative path, not primary

### Useful but not the primary fit

#### C. `@martian-engineering/lossless-claw`
- Context compaction / DAG summarization
- Solves long-context recall inside OpenClaw
- Does not replace external persistent shared memory by itself

#### D. `@memtensor/memos-cloud-openclaw-plugin`
- Cloud lifecycle memory plugin
- Fast to test, but not self-hosted by default

#### E. `@supermemory/openclaw-supermemory`
- Cloud memory provider
- Operationally simple, but not aligned with the isolation/self-hosting goal

### Recommendation

For this project, keep the evaluation order:

1. **Redis session mirror sidecar** for short-term session recovery
2. **MySQL shim** for long-term memory in the isolated lab
3. **mem9/TiDB** as the future upgrade path if we want stronger semantic search later
4. keep `openclaw-redis-agent-memory` as the fallback design if we want Redis to own long-term memory too

---

## Target architecture

```text
                    ┌────────────────────────────┐
                    │ isolated OpenClaw lab      │
                    │ gateway (loopback only)    │
                    │ separate state/workspace   │
                    └─────────────┬──────────────┘
                                  │
                    sessions.json │ disk writes
                                  │
                 ┌────────────────▼──────────────┐
                 │ redis-session sidecar         │
                 │ push / pull / verify / watch  │
                 └────────────────┬──────────────┘
                                  │
                                  ▼
                             Redis 7

                    ┌────────────────────────────┐
                    │ OpenClaw memory plugin /   │
                    │ mem9-compatible API client │
                    └─────────────┬──────────────┘
                                  │ HTTP
                                  ▼
                 ┌───────────────────────────────┐
                 │ MySQL memory shim             │
                 │ mem9-style CRUD/search API    │
                 └────────────────┬──────────────┘
                                  │ SQL
                                  ▼
                               MySQL 8
```

Isolation rules:

- separate Docker Compose project
- separate gateway port
- separate bind-mounted config/state/workspace
- no reuse of live `~/.openclaw`
- no reuse of live channel secrets until lab verification finishes

---

## Execution phases

## Phase 0 — Preflight

### Tasks
- validate Docker / Compose availability
- keep lab gateway bound to loopback
- pick unused host ports
- keep lab runtime under `ops/scheme-b/isolated-cluster/runtime/`

### Exit criteria
- `docker compose config` passes
- runtime directories are isolated from live state

---

## Phase 1 — Isolated cluster bring-up

### Tasks
- launch Redis, MySQL, MySQL shim, isolated OpenClaw gateway, Redis session sidecar
- use dedicated config file for the lab cluster
- do not install or point live channels at the lab yet

### Exit criteria
- services stay healthy
- lab gateway is reachable only on the lab port
- live gateway remains unchanged

---

## Phase 2 — Redis session validation

### Tasks
- create a lab session
- confirm `sessions.json` appears only in lab state
- confirm Redis mirror keys appear
- stop/start the lab gateway
- confirm missing session store can be restored from Redis

### Exit criteria
- `verify` reports matched state
- restart + restore works in lab
- no writes touch the live runtime

---

## Phase 3 — MySQL long-term memory validation

### Tasks
- provision a tenant
- run `scripts/smoke.sh`
- wire lab memory flow to the shim endpoint
- test CRUD + recall behavior
- document degraded keyword-only search limitations

### Exit criteria
- store/search/get/update/delete all pass
- lifecycle ingest writes rows successfully
- lab agent can retrieve stored memory through the intended API path

---

## Phase 4 — Decision gate

### Option A — Promote Scheme B

Promote only if:
- Redis restore is stable
- MySQL shim is acceptable for recall quality
- operational burden is reasonable

### Option B — Upgrade path to mem9 + TiDB

Choose this if:
- semantic/vector retrieval quality is insufficient
- plain-MySQL search is too weak
- we want a more standard multi-agent shared-memory architecture

### Option C — Redis for both layers

Choose `openclaw-redis-agent-memory` if:
- we want to reduce infra diversity
- Redis Stack / vector search is acceptable
- MySQL is no longer a hard requirement

---

## Acceptance checklist

- [ ] isolated lab cluster exists and is startable
- [ ] live OpenClaw runtime remains untouched
- [ ] Redis session mirror survives lab restart scenarios
- [ ] MySQL shim passes smoke tests
- [ ] third-party plugin shortlist documented
- [ ] rollback path is documented

---

## Rollback

Rollback is intentionally simple because the lab is isolated:

1. stop the lab compose project
2. leave the live gateway as-is
3. remove lab runtime volumes/directories if desired
4. do not alter live `openclaw.json`

---

## Immediate next step

Use `ops/scheme-b/isolated-cluster/README.md` as the bring-up checklist for the isolated lab.
roject
2. leave the live gateway as-is
3. remove lab runtime volumes/directories if desired
4. do not alter live `openclaw.json`

---

## Immediate next step

Use `ops/scheme-b/isolated-cluster/README.md` as the bring-up checklist for the isolated lab.
or the isolated lab.
