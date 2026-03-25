# Redis session sidecar runbook

This is the **fastest usable delivery** for Scheme B on the current OpenClaw build.

## What this is

A **Redis session mirror / restore sidecar** for OpenClaw session files.

- OpenClaw still writes local `sessions.json`
- the sidecar mirrors those files into Redis
- on startup or recovery, the sidecar can restore missing local files from Redis

This gives a practical **short-term session persistence / recovery** path in lab.

## What this is not

This is **not**:

- a native OpenClaw Redis session backend
- an authoritative multi-writer session store
- a long-term memory / vector search solution

Boundary to keep in mind:

- **OpenClaw remains disk-backed for sessions**
- Redis is the **mirror / restore layer**

## Files

- `ops/scheme-b/redis-session/redis-session-sync.mjs`
- `ops/scheme-b/redis-session/env/redis-session-sync.env.example`
- `ops/scheme-b/redis-session/systemd/openclaw-redis-session-sync.service.example`
- `ops/scheme-b/redis-session/LAB-SMOKE-20260325.md`
- `ops/scheme-b/isolated-cluster/docker-compose.yml`

## Recommended lab path

If the goal is "**跑通一个就行**", use the isolated Compose lab.

That path already wires the sidecar into lifecycle:

- `pull-all` on container start
- then `watch --restore-missing`

## Quick start: isolated lab

### 1. Prepare env

```bash
cd /root/.openclaw/workspace-larkbot1/ops/scheme-b/isolated-cluster
cp .env.example .env
```

Recommended defaults from `.env.example`:

```bash
OPENCLAW_PORT=28789
REDIS_PORT=26379
SESSION_TTL_SECONDS=172800
MYSQL_PORT=23306
MEM9_PORT=28091
```

### 2. Prepare runtime dirs

```bash
mkdir -p runtime/redis runtime/mysql runtime/openclaw-home runtime/openclaw-workspace
```

### 3. Start the lab

```bash
docker compose --env-file .env up -d --build
```

### 4. Check status

```bash
docker compose --env-file .env ps
docker compose --env-file .env logs -f openclaw-gateway redis-session-sync
```

### 5. What the sidecar is doing in this lab

Inside `docker-compose.yml`, the sidecar runs:

```bash
node /app/redis-session-sync.mjs pull-all --verbose \
  && exec node /app/redis-session-sync.mjs watch --restore-missing --verbose
```

The Redis session env in this lab is:

```bash
REDIS_URL=redis://redis:6379/0
OPENCLAW_AGENTS_ROOT=/state/agents
OPENCLAW_REDIS_PREFIX=openclaw:session-store
OPENCLAW_REDIS_HOST_SCOPE=isolated-lab
OPENCLAW_REDIS_TTL_SECONDS=${SESSION_TTL_SECONDS}
```

From the host, the same Redis is exposed as:

```bash
redis://127.0.0.1:26379/0
```

## Manual host runbook

Use this when you want to run the sidecar outside Docker Compose.

### 1. Prepare env file

Start from:

```bash
/root/.openclaw/workspace-larkbot1/ops/scheme-b/redis-session/env/redis-session-sync.env.example
```

Example:

```bash
REDIS_URL=redis://127.0.0.1:26379/0
OPENCLAW_AGENTS_ROOT=/root/.openclaw-scheme-b-lab/agents
OPENCLAW_REDIS_PREFIX=openclaw:session-store
OPENCLAW_REDIS_HOST_SCOPE=scheme-b-lab
OPENCLAW_REDIS_TTL_SECONDS=172800
```

### 2. Push current local session files into Redis

```bash
node /root/.openclaw/workspace-larkbot1/ops/scheme-b/redis-session/redis-session-sync.mjs \
  push-all \
  --redis-url redis://127.0.0.1:26379/0 \
  --agents-root /root/.openclaw-scheme-b-lab/agents \
  --host scheme-b-lab \
  --ttl-seconds 172800 \
  --verbose
```

### 3. Verify local vs Redis

```bash
node /root/.openclaw/workspace-larkbot1/ops/scheme-b/redis-session/redis-session-sync.mjs \
  verify \
  --redis-url redis://127.0.0.1:26379/0 \
  --agents-root /root/.openclaw-scheme-b-lab/agents \
  --host scheme-b-lab
```

### 4. Restore missing local `sessions.json` from Redis

```bash
node /root/.openclaw/workspace-larkbot1/ops/scheme-b/redis-session/redis-session-sync.mjs \
  pull-all \
  --redis-url redis://127.0.0.1:26379/0 \
  --agents-root /root/.openclaw-scheme-b-lab/agents \
  --host scheme-b-lab \
  --verbose
```

### 5. Run continuous mirror/watch

```bash
node /root/.openclaw/workspace-larkbot1/ops/scheme-b/redis-session/redis-session-sync.mjs \
  watch \
  --redis-url redis://127.0.0.1:26379/0 \
  --agents-root /root/.openclaw-scheme-b-lab/agents \
  --host scheme-b-lab \
  --ttl-seconds 172800 \
  --restore-missing \
  --verbose
```

## Recommended lifecycle

For a usable lab setup, treat the sidecar like this:

### Startup / recovery

Run:

```bash
pull-all
```

Purpose:

- restore missing local `sessions.json`
- recover after accidental local loss
- make Redis-backed recovery available before lab traffic resumes

### During runtime

Run:

```bash
watch --restore-missing
```

Purpose:

- continuously mirror changed local session files into Redis
- opportunistically restore missing local files before polling

### Spot checks

Run:

```bash
verify
```

Purpose:

- confirm local and Redis copies match
- confirm Redis keys exist for expected agents
- confirm restore worked after a failure drill

## Redis parameters

### Redis address

Pass with either:

- `--redis-url <url>`
- or `REDIS_URL=<url>`

Examples:

- host: `redis://127.0.0.1:26379/0`
- inside Compose: `redis://redis:6379/0`

### TTL

Pass with either:

- `--ttl-seconds 172800`
- or `OPENCLAW_REDIS_TTL_SECONDS=172800`

Recommended lab TTL:

- `172800` seconds = **48h**

Important caveat from smoke:

- `push-all` with TTL sets Redis expiration correctly
- `watch` **without** TTL rewrites keys using plain `SET`, which removes TTL

So if you want expiring mirrored keys, pass the **same TTL to every write path**, especially:

- `push-all`
- `watch`

### Prefix

- CLI: `--prefix openclaw:session-store`
- env: `OPENCLAW_REDIS_PREFIX=openclaw:session-store`

Default key shape:

```text
openclaw:session-store:<host-scope>:<agentId>
```

### Host scope

- CLI: `--host scheme-b-lab`
- env: `OPENCLAW_REDIS_HOST_SCOPE=scheme-b-lab`

Use a distinct host scope for the lab so its mirrored keys stay separated from anything else.

## systemd option

Example unit file already exists at:

```text
ops/scheme-b/redis-session/systemd/openclaw-redis-session-sync.service.example
```

Its model is the recommended one:

- `ExecStartPre = pull-all`
- `ExecStart = watch --restore-missing`

That is the right lifecycle if you want the sidecar attached to a host-managed lab gateway.

## Verified lab status

The sidecar path has already been smoke-verified in lab for:

- `push-all` ✅
- `pull-all` ✅
- `verify` ✅
- `watch` ✅

Evidence:

- `ops/scheme-b/redis-session/LAB-SMOKE-20260325.md`

## Operational boundaries

Good fit:

- single-host lab recovery
- short-term session retention in Redis
- restore after local `sessions.json` loss
- keeping lab session state easy to inspect and recover

Not a good fit:

- treating Redis as the native OpenClaw session backend
- multiple OpenClaw instances writing to the same logical session store
- replacing long-term memory or vector search
- live rollout without separate validation

## Bottom line

If the requirement is **fastest deliverable**, this is the path:

1. start the isolated lab
2. let the sidecar do `pull-all` on boot
3. keep `watch --restore-missing` running
4. use `verify` for checks

That gives a usable Redis-backed **session mirror / restore** workflow today, without touching live and without patching OpenClaw core.
