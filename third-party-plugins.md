# Third-party plugin shortlist for Scheme B

## Goal

Find third-party OpenClaw plugins relevant to:

- shared or persistent memory
- Redis-backed memory
- long-context persistence
- isolated/self-hosted deployment choices

## Primary candidates

### 1. mem9
- Repo: `https://github.com/mem9-ai/mem9`
- Fit: best architectural match for **shared long-term memory** across agents
- Strengths:
  - OpenClaw-oriented plugin path
  - stateless agent plugins
  - tenant model for isolation
  - intended for shared memory pools
- Caveat:
  - strongest official path is still around mnemo-server + TiDB-style storage
  - plain MySQL needs the Scheme-B shim or further adaptation

### 2. openclaw-redis-agent-memory
- Repo: `https://github.com/redis-developer/openclaw-redis-agent-memory`
- Fit: best Redis-native **long-term memory** option found
- Strengths:
  - Redis vector search
  - auto-recall + auto-capture
  - manual memory tools
  - multi-tenancy / namespace support
- Caveat:
  - solves memory, not native OpenClaw session storage
  - usually expects a separate Redis memory server flow

### 3. lossless-claw
- Repo: `https://github.com/Martian-Engineering/lossless-claw`
- Fit: best context-compaction plugin found
- Strengths:
  - preserves long histories better than sliding-window compaction
  - can reduce context loss inside long-running sessions
- Caveat:
  - not a replacement for external persistent shared memory

## Secondary candidates

### 4. MemOS Cloud OpenClaw Plugin
- Repo: `https://github.com/MemTensor/MemOS-Cloud-OpenClaw-Plugin`
- Fit: fast lifecycle memory integration
- Caveat: cloud-oriented, weaker fit for a fully isolated self-hosted cluster

### 5. OpenClaw Supermemory
- Repo: `https://github.com/supermemoryai/openclaw-supermemory`
- Fit: easy SaaS long-term memory
- Caveat: not aligned with the self-hosted isolation goal

## Recommendation for this project

### Keep as active candidates
- `mem9`
- `openclaw-redis-agent-memory`
- `lossless-claw` (as a complement, not as the main memory backend)

### Recommended decision tree

- if the requirement is **self-hosted MySQL long-term memory** -> stay on Scheme B shim first
- if the requirement shifts to **Redis as long-term memory too** -> evaluate `openclaw-redis-agent-memory`
- if the requirement shifts to **best semantic shared memory** -> move toward `mem9 + TiDB`
- if the issue is mostly **context window loss** instead of persistence -> add `lossless-claw`
