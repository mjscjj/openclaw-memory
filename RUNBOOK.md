# Context Engine Lab Runbook

## 1. Purpose

This directory contains the **Scheme B lab prototype** for making OpenClaw short-term context come primarily from Redis instead of local session/transcript files.

Current scope:

- short-term context = Redis hot/warm/session-meta
- long-term memory = Redis memory plugin
- `sessions.json` = compatibility shell / discovery aid
- transcript `.jsonl` = audit / fallback

This is a **lab-only** prototype. It does **not** modify the main OpenClaw gateway.

---

## 2. Key Paths

### Workspace source

- Source code: `/root/.openclaw/workspace-larkbot1/ops/scheme-b/context-engine`
- Progress notes: `/root/.openclaw/workspace-larkbot1/memory/2026-03-26.md`

### Lab runtime

- Lab OpenClaw home: `/root/.openclaw-scheme-b-lab`
- Lab config: `/root/.openclaw-scheme-b-lab/openclaw.lab.json`
- Mounted context-engine plugin: `/root/.openclaw-scheme-b-lab/extensions/openclaw-context-state-engine`
- Lab workspace: `/root/.openclaw-scheme-b-lab/workspace`
- Lab session store shell: `/root/.openclaw-scheme-b-lab/agents/{agentId}/sessions/sessions.json`

---

## 3. Current Wiring

### Plugin slots

- `plugins.slots.contextEngine = openclaw-context-state-engine`
- `plugins.slots.memory = openclaw-redis-agent-memory`

### Context-engine config

- `redisUrl = redis://127.0.0.1:26379/0`
- `prefix = oc:scheme-b-lab`
- `hotLimit = 8`
- `assembleTail = 5`
- `warmChars = 1200`
- `contextTtlSeconds = 172800`
- `sessionMetaTtlSeconds = 0`
- `bootstrapFromTranscript = false`
- `transcriptFallbackMode = tail-only`

### Memory plugin config

- `serverUrl = http://127.0.0.1:28000`
- `namespace = scheme-b-lab`
- `userId = larkbot1-lab`
- `autoRecall = true`
- `autoCapture = false`

---

## 4. Behavioral Intent

### What is intentionally true right now

- online short-term context should come from Redis, not `sessions.json`
- `sessions.json` is kept only as a thin shell / compatibility layer
- transcript fallback is intentionally narrow (`tail-only`)
- shell-session mode treats a new `sessionId` on the same `sessionKey` as a reset boundary
- `compact()` trims Redis hot state and refreshes Redis warm state
- transcript cleanup is handled out-of-band with a helper script

### What is intentionally **not** in scope yet

- multi-gateway correctness
- ownership / lock
- core OpenClaw source changes
- replacing the on-disk session store completely
- moving long-term memory recall orchestration into this custom context-engine

---

## 5. Validation

### Smoke test

Run:

```bash
cd /root/.openclaw/workspace-larkbot1/ops/scheme-b/context-engine
node ./scripts/smoke.mjs
```

The smoke covers:

1. bootstrap from transcript into Redis hot/warm/meta
2. structured warm-state fields exist
3. **cold-start / restart case**: a fresh engine instance can continue from Redis hot/warm after "gateway restart"
4. transcript file removed while Redis state still exists -> assemble still works
5. shell-session mode with `bootstrapFromTranscript=false`
6. light Redis compaction trims hot state to `assembleTail`
7. same `sessionKey` + new `sessionId` -> reset boundary clears old Redis state
8. hot/warm removed while meta survives -> assemble uses only the small live tail

### Lab gateway load check

```bash
OPENCLAW_HOME=/root/.openclaw-scheme-b-lab \
OPENCLAW_STATE_DIR=/root/.openclaw-scheme-b-lab \
OPENCLAW_CONFIG_PATH=/root/.openclaw-scheme-b-lab/openclaw.lab.json \
node /usr/local/lib/node_modules/openclaw/dist/index.js gateway --bind loopback --port 28789
```

Expected signs:

- `redis-memory: plugin registered (server: http://127.0.0.1:28000, namespace: scheme-b-lab)`
- `openclaw-context-state-engine` loads successfully

---

## 6. Transcript Cleanup

### Dry-run

```bash
cd /root/.openclaw/workspace-larkbot1/ops/scheme-b/context-engine
node ./scripts/prune-transcripts.mjs --agents-root /root/.openclaw-scheme-b-lab/agents --max-age-seconds 600 --dry-run
```

### Apply cleanup

```bash
cd /root/.openclaw/workspace-larkbot1/ops/scheme-b/context-engine
node ./scripts/prune-transcripts.mjs --agents-root /root/.openclaw-scheme-b-lab/agents --max-age-seconds 600
```

Current rule:

- only delete `*.jsonl`
- only if older than 600 seconds
- only if no longer referenced by `sessions.json`

---

## 7. Current Boundary Statement

This prototype proves:

> OpenClaw short-term context can be moved to Redis with a custom Context Engine while leaving `sessions.json` as a thin compatibility shell.

It does **not** yet prove:

> a production-ready stateless multi-gateway cluster.

---

## 8. If You Resume Later

Start here, in order:

1. `README.md` — what the prototype does
2. `RUNBOOK.md` — how the lab is wired and validated
3. `scripts/smoke.mjs` — executable validation cases
4. `scripts/prune-transcripts.mjs` — transcript lifecycle policy
5. `memory/2026-03-26.md` — current progress log
