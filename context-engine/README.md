# openclaw-context-state-engine

Lab-only prototype for **using the Context Engine slot as the short-term context source**.

## Goal

Move online short-term context away from the growing session transcript and into Redis-managed:

- `hot` state: recent message window
- `warm` state: compact structured summary
- `session meta`: thin-session metadata mirror

This does **not** remove OpenClaw's current `sessions.json` / transcript requirement from runtime bootstrap.
It does make the **assembled model context** come primarily from Redis short-term state.

## Key model

- `prefix:ctx:<sessionKey>:hot`
- `prefix:ctx:<sessionKey>:warm`
- `prefix:session:<sessionKey>:meta`

## Current scope

- bootstrap from transcript on first use
- write hot/warm state after each turn
- assemble from Redis hot state + live tail
- warm summary injected via `systemPromptAddition`
- thin session metadata mirrored to Redis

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
    }
  }
}
```

## Validation

Validated in the Scheme B lab only:

- `npm install && node ./scripts/smoke.mjs`
- Redis keys written under `oc:scheme-b-lab:test:*`
- lab gateway loads the plugin cleanly with:

```bash
OPENCLAW_HOME=/root/.openclaw-scheme-b-lab \
OPENCLAW_STATE_DIR=/root/.openclaw-scheme-b-lab \
OPENCLAW_CONFIG_PATH=/root/.openclaw-scheme-b-lab/openclaw.lab.json \
node /usr/local/lib/node_modules/openclaw/dist/index.js gateway --bind loopback --port 28789
```

Current boundary still stands:

- runtime still opens the transcript/session file first
- Context Engine now becomes the **assembled short-term context source**
- session/transcript remains the compatibility + audit layer for this phase
