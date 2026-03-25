# Secondary gateway plan (preferred)

## Decision

Preferred topology is **not** a full extra OpenClaw cluster.
Instead, run a **second gateway** on the same host with:

- a different `gateway.port`
- a different `OPENCLAW_STATE_DIR`
- a different `OPENCLAW_CONFIG_PATH`
- no reuse of the live session store path/state directory

This is lighter, faster, and matches the requirement: **do not crash the current live assistant**.

## Why this is enough

We only need isolation for:

- gateway process/runtime
- session store files
- experimental config
- Redis/MySQL integration tests

We do **not** need a whole second production-style cluster unless later testing proves host-level separation is still insufficient.

## Recommended lab paths

Use a separate lab state root such as:

```text
/root/.openclaw-scheme-b-lab
```

Inside it:

```text
/root/.openclaw-scheme-b-lab/
├── openclaw.lab.json
├── agents/
├── workspace/
└── logs/
```

## Minimal env

```bash
export OPENCLAW_HOME=/root/.openclaw-scheme-b-lab
export OPENCLAW_STATE_DIR=/root/.openclaw-scheme-b-lab
export OPENCLAW_CONFIG_PATH=/root/.openclaw-scheme-b-lab/openclaw.lab.json
```

## Start the second gateway

Use a different port, for example `28789`:

```bash
OPENCLAW_HOME=/root/.openclaw-scheme-b-lab \
OPENCLAW_STATE_DIR=/root/.openclaw-scheme-b-lab \
OPENCLAW_CONFIG_PATH=/root/.openclaw-scheme-b-lab/openclaw.lab.json \
node /usr/local/lib/node_modules/openclaw/dist/index.js gateway --bind loopback --port 28789
```

## What should stay shared vs isolated

### Isolated
- OpenClaw state dir
- session store files
- workspace used for the lab gateway
- gateway port
- gateway logs
- experimental plugin config

### May be shared
- Redis instance (with different prefixes/db if desired)
- MySQL instance (with separate database or tenant)
- model provider credentials

### Should not be copied at first boot
- live Feishu / Telegram / Discord channel credentials
- live browser/device pairings

## Validation order

1. create lab state dir
2. write lab config
3. boot second gateway on `28789`
4. confirm current live gateway is still healthy
5. add Redis session mirror
6. add MySQL memory shim
7. only then decide whether any channel binding should point to the lab gateway

## Preferred next step

Create the lab config from the current live config by:

- keeping model/provider settings
- changing gateway bind/port
- removing or disabling live channels
- pointing state/session files at the lab state root
- keeping memory changes scoped to the lab only
