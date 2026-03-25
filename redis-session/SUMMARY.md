# Redis session mirror summary

## Decision

For the installed OpenClaw build (`2026.3.13`), there is **no native Redis-backed session store**.

So Scheme B uses a **sidecar mirror/restore pattern** instead:

- OpenClaw keeps writing `sessions.json` to local disk
- a companion process mirrors those files into Redis
- on restore/startup, the sidecar can repopulate missing session stores from Redis

This gives Redis-backed **short-term session persistence/recovery** without patching OpenClaw internals.

For the quickest operational path, use `RUNBOOK.md`.

## Files

- `RUNBOOK.md` — fastest-path delivery guide for lab bring-up and sidecar lifecycle
- `redis-session-options.md` — evidence and option analysis
- `redis-session-sync.mjs` — mirror / restore / verify / watch utility
- `env/redis-session-sync.env.example` — environment template
- `systemd/openclaw-redis-session-sync.service.example` — host service example

## Commands

### Push current disk state into Redis

```bash
node redis-session-sync.mjs push-all --redis-url redis://127.0.0.1:6379/0 --verbose
```

### Restore missing local stores from Redis

```bash
node redis-session-sync.mjs pull-all --redis-url redis://127.0.0.1:6379/0 --verbose
```

### Verify local vs Redis

```bash
node redis-session-sync.mjs verify --redis-url redis://127.0.0.1:6379/0
```

### Continuous watch/mirror

```bash
node redis-session-sync.mjs watch --redis-url redis://127.0.0.1:6379/0 --restore-missing --verbose
```

## Key format

```text
<prefix>:<host-scope>:<agentId>
```

Default prefix:

```text
openclaw:session-store
```

## Operational boundaries

### Good fit

- single-host recovery
- preserving session metadata across service restarts
- short-term retention via Redis TTL
- isolated lab cluster experimentation

### Bad fit

- active/active multi-writer session sharing
- pretending Redis is the authoritative store inside OpenClaw
- cross-host write concurrency without a patched OpenClaw backend

## Recommended TTL

- default lab TTL: **48h**
- increase only if session recovery across longer outages matters more than Redis footprint

## Safety rule

Do not replace the live host's session path or patch OpenClaw itself until the isolated lab cluster has passed restore/verify/smoke checks.
ed restore/verify/smoke checks.
