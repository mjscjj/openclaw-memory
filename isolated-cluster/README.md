# Isolated OpenClaw lab cluster

## Purpose

This directory is the **safe lab** for Scheme B.

It exists so we can validate:

- Redis-backed **short-term session recovery**
- MySQL-backed **long-term memory shim**
- third-party memory plugin choices

without touching the current live assistant runtime.

## Isolation guarantees

This lab is designed to avoid self-footgunning:

- separate Docker Compose project
- separate host ports
- separate runtime directories under `./runtime/`
- separate OpenClaw config file
- no reuse of the live host `~/.openclaw`
- keep gateway bind on `loopback`

## Files

- `.env.example` — lab environment template
- `docker-compose.yml` — isolated stack
- `config/openclaw.lab.json` — minimal lab OpenClaw config

## Stack contents

- `redis` — session mirror target
- `mysql` — long-term memory DB
- `mysql-memory` — mem9-compatible Scheme-B API shim
- `openclaw-gateway` — isolated OpenClaw runtime
- `redis-session-sync` — session mirror / restore sidecar

## Bring-up checklist

### 1. Prepare env

```bash
cd ops/scheme-b/isolated-cluster
cp .env.example .env
```

Then edit secrets/ports in `.env`.

### 2. Prepare runtime directories

```bash
mkdir -p runtime/redis runtime/mysql runtime/openclaw-home runtime/openclaw-workspace
```

### 3. Validate Compose config

```bash
docker compose --env-file .env config
```

### 4. Start the lab

```bash
docker compose --env-file .env up -d --build
```

### 5. Check status

```bash
docker compose --env-file .env ps
docker compose --env-file .env logs -f openclaw-gateway redis-session-sync mysql-memory
```

## Important notes

### The lab OpenClaw config is intentionally minimal

Before using the lab for real conversations, add the model/provider configuration you want into `config/openclaw.lab.json`.

### Do not copy live channel tokens yet

Only add live Feishu / Telegram / Discord credentials after:

- the lab gateway starts cleanly
- Redis mirror is verified
- MySQL shim passes smoke tests

### Session behavior

On this OpenClaw build, Redis is **not** the native session store.
The `redis-session-sync` service only mirrors/restores `sessions.json`.
For the exact sidecar bring-up and recovery steps, see `../redis-session/RUNBOOK.md`.

### Memory behavior

The MySQL service is a **Scheme-B compatibility shim**.
Search is currently keyword-based, not full vector retrieval.

## Recommended validation order

1. boot the stack
2. verify the lab gateway is reachable on the lab port only
3. provision a tenant against `mysql-memory`
4. run the shim smoke test
5. create a lab session
6. confirm Redis mirror keys are created
7. simulate restart + restore

## Tear down

```bash
docker compose --env-file .env down
```

To remove all lab state too:

```bash
rm -rf runtime/
```

Do that only if you intentionally want a clean reset.
