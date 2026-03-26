# openclaw-context-state-engine

Lab-only prototype for **using the Context Engine slot as the short-term context source**.

See also: [`RUNBOOK.md`](./RUNBOOK.md)

## Goal

Move online short-term context away from the growing session transcript and into Redis-managed:

- `hot` state: recent message window
- `warm` state: compact structured summary + working-state fields
- `session meta`: thin-session metadata mirror

Version `0.0.5` makes the prototype more **shell-session + Redis-context**:

- if Redis short-term state already exists, bootstrap will not replay the transcript
- if session meta says Redis is authoritative, missing hot state will not automatically resurrect old transcript history
- session meta now explicitly marks `sessionShellMode=true` and `sessionsJsonRole=discovery-shell`
- warm state is now a structured object (`goal`, `summary`, `openLoops`, `recentToolConclusions`, `artifactRefs`, `lastUserIntent`, ...)
- assemble now prefers `redis-hot` / `redis-warm + live tail` before any transcript fallback
- transcript fallback defaults to `tail-only`, not a wider session window
- when the same `sessionKey` receives a new `sessionId`, bootstrap treats it as a reset boundary and clears prior Redis hot/warm state for that shell session
- `compact()` now performs **light Redis compaction**: trims hot state to the live tail window and refreshes structured warm state instead of relying on transcript summary as the main path

This does **not** remove OpenClaw's current `sessions.json` / transcript requirement from runtime bootstrap.
It does make the **assembled model context** come primarily from Redis short-term state.

## Key model

- `prefix:ctx:<sessionKey>:hot`
- `prefix:ctx:<sessionKey>:warm`
- `prefix:session:<sessionKey>:meta`

Recommended TTL split:

- `contextTtlSeconds`: hot/warm short-term state
- `sessionMetaTtlSeconds`: thin-session metadata sentinel (can be longer-lived or no TTL)
- `transcriptFallbackMode`: `tail-only` by default so assemble does not widen back into full session history when Redis state is missing

## Current scope

- bootstrap from transcript on first use only when Redis has no authoritative state
- write hot/warm state after each turn
- assemble from Redis hot state + live tail
- warm state carries both a renderable `summary` and structured fields (`goal`, `openLoops`, `recentToolConclusions`, `artifactRefs`, `lastUserIntent`)
- `compact()` trims Redis hot state down to the live tail window and refreshes warm state, instead of persisting transcript-first summaries as the primary behavior
- warm summary injected via `systemPromptAddition`
- thin session metadata mirrored to Redis
- session meta can outlive hot/warm TTL so the engine remembers Redis has taken over short-term context
- `sessions.json` is treated as a compatibility shell / discovery aid, not the context source of truth

## Non-goals for this prototype

- replacing OpenClaw's on-disk session store
- distributed locking / ownership
- full semantic summarization
- authoritative multi-writer state

## Lab wiring

Extension target:

- `/root/.openclaw-scheme-b-lab/extensions/openclaw-context-state-engine`

Config slot:

```json
{
  "plugins": {
    "slots": {
      "contextEngine": "openclaw-context-state-engine"
    },
    "entries": {
      "openclaw-context-state-engine": {
        "enabled": true,
        "config": {
          "bootstrapFromTranscript": false,
          "transcriptFallbackMode": "tail-only",
          "assembleTail": 5
        }
      }
    }
  }
}
```

## Validation

Validated in the Scheme B lab only:

- `npm install && node ./scripts/smoke.mjs`
- Redis keys written under `oc:scheme-b-lab:test:*`
- smoke now verifies seven phases:
  - bootstrap from transcript into Redis hot/warm/meta
  - warm state contains structured working-state fields (`goal`, `openLoops`, `recentToolConclusions`, `artifactRefs`, `lastUserIntent`)
  - **cold-start / restart**: a fresh engine instance can continue from Redis hot/warm after a simulated gateway restart
  - deleting the transcript file does not break assemble while Redis state is still present
  - shell-session mode (`bootstrapFromTranscript=false`) -> meta is still created and assemble uses only the small live tail, not a wider session window
  - light compaction trims Redis hot state down to `assembleTail` and keeps the structured warm state alive
  - a new `sessionId` on the same `sessionKey` clears prior Redis state and starts a fresh shell-session boundary
  - hot/warm removed while meta survives -> assemble uses only the live tail instead of replaying old transcript
- lab gateway loads the plugin cleanly with:

```bash
OPENCLAW_HOME=/root/.openclaw-scheme-b-lab \
OPENCLAW_STATE_DIR=/root/.openclaw-scheme-b-lab \
OPENCLAW_CONFIG_PATH=/root/.openclaw-scheme-b-lab/openclaw.lab.json \
node /usr/local/lib/node_modules/openclaw/dist/index.js gateway --bind loopback --port 28789
```

## Lab transcript cleanup

For the current lab decision, transcript cleanup is handled outside the runtime with a small helper script.
It deletes **unreferenced** `*.jsonl` files older than the configured age.

```bash
cd /root/.openclaw/workspace-larkbot1/ops/scheme-b/context-engine
node ./scripts/prune-transcripts.mjs --agents-root /root/.openclaw-scheme-b-lab/agents --max-age-seconds 600
```

Use `--dry-run` first if you want to inspect candidates.

Current boundary still stands:

- runtime still opens the transcript/session file first
- Context Engine now becomes the **assembled short-term context source**
- session/transcript remains the compatibility + audit layer for this phase
- without core changes, the runtime still prepares pipeline messages before `assemble()`; this prototype narrows model-facing usage down to Redis state + a very small live tail
