# Redis session options for OpenClaw 2026.3.13

## Bottom line

There is **no native Redis-backed OpenClaw session store** in the installed build.

What exists today is a **disk file contract**:

- config schema exposes `session.store` as a **string path**
- path helpers resolve that field to a local filesystem path
- session load/save code uses `fs.readFileSync`, `JSON.parse`, `fs.promises.mkdir`, and atomic file writes

## Evidence checked

### Config/docs

- `/usr/local/lib/node_modules/openclaw/docs/gateway/configuration-reference.md`
  - documents `session.store` as `~/.openclaw/agents/{agentId}/sessions/sessions.json`
- `/usr/local/lib/node_modules/openclaw/dist/reply-Bm8VrLQh.js`
  - session schema contains `store: z.string().optional()`
- `/usr/local/lib/node_modules/openclaw/dist/plugin-sdk/config/sessions/paths.d.ts`
  - `resolveStorePath(store?: string, opts?: { agentId?: string; env?: NodeJS.ProcessEnv }): string`
- `/usr/local/lib/node_modules/openclaw/dist/paths-DBVuZIGo.js`
  - `resolveStorePath()` expands `~`, `{agentId}`, and returns a resolved local path
- `/usr/local/lib/node_modules/openclaw/dist/reply-Bm8VrLQh.js`
  - `loadSessionStore()` reads `sessions.json` from disk
  - `saveSessionStore()` / `updateSessionStore()` write `sessions.json` back to disk

### Dependency check

No first-party Redis client is declared for OpenClaw itself:

- `redis` → absent
- `ioredis` → absent
- `@redis/client` → absent

## Option matrix

### Option 1 — Native OpenClaw Redis backend

**Status:** not available on 2026.3.13  
**Pros:** ideal if it existed  
**Cons:** it does not exist in this build  
**Verdict:** not actionable

### Option 2 — Patch/fork OpenClaw session-store internals to Redis

**How:** replace the `loadSessionStore` / `saveSessionStore` / `updateSessionStore` file contract with Redis calls.

**Pros:** clean long-term architecture
**Cons:** invasive, version-coupled, higher regression risk, harder to carry forward on upgrade
**Verdict:** only worth doing if Redis must become the source of truth inside OpenClaw itself

### Option 3 — Redis-backed filesystem/FUSE layer under `sessions.json`

**How:** make OpenClaw think it is writing a file while the file is actually backed by some Redis-aware filesystem layer.

**Pros:** no OpenClaw code change
**Cons:** operationally awkward, extra moving pieces, poor debuggability, more failure modes than the value it adds
**Verdict:** not recommended

### Option 4 — Sidecar mirror/restore process (recommended)

**How:** keep OpenClaw unchanged and disk-backed, but mirror each agent's `sessions.json` into Redis and restore it back to disk before/while OpenClaw runs.

**Pros:**

- no OpenClaw patch required
- no live config rewrite required
- practical on a **single current host**
- easy to validate with diffs/checksums
- easy to remove if native support lands later

**Cons:**

- Redis is a compatibility layer, not a native backend
- local disk remains the live writer while OpenClaw is running
- not appropriate as a multi-writer/shared-active-active solution

**Verdict:** best scheme-B path on this version

## Recommended scheme B

Use **Option 4**:

1. keep OpenClaw session storage disk-backed
2. mirror `~/.openclaw/agents/*/sessions/sessions.json` into Redis
3. optionally apply a TTL in Redis for short-term retention
4. restore missing session files from Redis before the gateway starts
5. keep transcripts on disk as-is

That gives Redis-backed **short-term recovery/persistence** for the current host without pretending the runtime has native Redis support.

## Why this fits the stated goal

The goal was **Redis as short-term session storage for the current OpenClaw host**, not a cross-host shared session fabric. The sidecar approach matches that scope:

- it survives service restarts if disk state is lost or reset
- it can expire naturally via Redis TTL
- it avoids touching OpenClaw internals on 2026.3.13

## Files prepared here

- `ops/scheme-b/redis-session/redis-session-sync.mjs`
  - built-in Node-only Redis mirror/restore tool
- `ops/scheme-b/redis-session/env/redis-session-sync.env.example`
  - environment template
- `ops/scheme-b/redis-session/systemd/openclaw-redis-session-sync.service.example`
  - systemd sidecar template
- `ops/scheme-b/redis-session/SUMMARY.md`
  - execution summary and next steps
