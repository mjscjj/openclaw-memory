# Redis Agent Memory Fix Note (2026-03-25)

## Scope
Lab only. No live config touched.

## Root cause
`agent-memory-server:0.13.1` used LiteLLM for embeddings, but the lab was configured with:

- `EMBEDDING_MODEL=openrouter/openai/text-embedding-3-small`

That caused semantic search / recall to fail with 500:

- `LiteLLMUnknownProvider`
- `Unmapped LLM provider for this endpoint`

A second working path was available in lab already:

- DashScope OpenAI-compatible endpoint
- embedding model `text-embedding-v4`

But it still failed unless `encoding_format=float` was sent on the embedding call.

Separately, the lab copy of `openclaw-redis-agent-memory` had a bug in `memory_store`:

- `memory_recall` filtered by `userId`
- but `memory_store` did **not** write `user_id`

So manually stored memories could be invisible to recall.

---

## Files changed

### Lab config / server
- `/root/.openclaw-scheme-b-lab/agent-memory.env`
- `/root/.openclaw-scheme-b-lab/agent-memory.fixed.env`
- `/root/.openclaw-scheme-b-lab/agent-memory-patches/embeddings.py`

### Lab plugin
- `/root/.openclaw-scheme-b-lab/extensions/openclaw-redis-agent-memory/src/index.ts`
- `/root/.openclaw-scheme-b-lab/extensions/openclaw-redis-agent-memory/dist/index.js`

---

## Effective lab server config

```env
DISABLE_AUTH=true
PORT=8000
LONG_TERM_MEMORY=true
ENABLE_DISCRETE_MEMORY_EXTRACTION=false
ENABLE_TOPIC_EXTRACTION=false
ENABLE_NER=false
OPENAI_API_KEY=<DashScope key>
OPENAI_API_BASE=https://dashscope-intl.aliyuncs.com/compatible-mode/v1
EMBEDDING_MODEL=openai/text-embedding-v4
GENERATION_MODEL=openai/qwen-plus
FAST_MODEL=openai/qwen-plus
SLOW_MODEL=openai/qwen-plus
REDISVL_VECTOR_DIMENSIONS=1024
REDIS_URL=redis://localhost:6379
```

---

## Patch applied

### 1) agent-memory-server embedding compatibility patch
A lab-only file override was added:

`/root/.openclaw-scheme-b-lab/agent-memory-patches/embeddings.py`

Behavior:
- if `api_base` is set
- and model name contains `text-embedding`
- and no explicit `encoding_format` exists
- then force:

```python
encoding_format = "float"
```

This makes DashScope `text-embedding-v4` work through LiteLLM in this image.

### 2) plugin `memory_store` user_id fix
In the lab plugin copy, `memory_store` now writes:

```ts
...(cfg.userId ? { user_id: cfg.userId } : {})
```

into the long-term memory record payload.

This aligns `memory_store` with `memory_recall`'s existing `userId` filter.

---

## Container changes
The broken lab container was preserved as backup:

- backup container: `scheme-b-agent-memory-orig-20260325T045658Z`

The new lab default container is now:

- active container: `scheme-b-agent-memory`
- port: `127.0.0.1:28000 -> 8000`

Start pattern used:

```bash
docker run -d \
  --name scheme-b-agent-memory \
  --restart unless-stopped \
  --env-file /root/.openclaw-scheme-b-lab/agent-memory.fixed.env \
  -p 127.0.0.1:28000:8000 \
  -v /root/.openclaw-scheme-b-lab/agent-memory-patches/embeddings.py:/app/.venv/lib/python3.12/site-packages/agent_memory_server/llm/embeddings.py:ro \
  -v scheme-b-agent-memory-data:/data \
  redislabs/agent-memory-server:0.13.1-standalone
```

---

## Verification

### A. Raw API verification
Store:

```bash
curl -X POST 'http://127.0.0.1:28000/v1/long-term-memory/?namespace=scheme-b-lab' \
  -H 'Content-Type: application/json' \
  --data-binary '{"memories":[{"id":"...","text":"...","user_id":"larkbot1-lab","namespace":"scheme-b-lab","memory_type":"semantic","topics":["preference"]}]}'
```

Recall:

```bash
curl -X POST 'http://127.0.0.1:28000/v1/long-term-memory/search' \
  -H 'Content-Type: application/json' \
  --data-binary '{"text":"...","limit":5,"namespace":{"eq":"scheme-b-lab"},"user_id":{"eq":"larkbot1-lab"}}'
```

Result: `200 OK`, no 500, stored memory is returned.

### B. Plugin-level verification
Executed the lab plugin directly by importing:

- `/root/.openclaw-scheme-b-lab/extensions/openclaw-redis-agent-memory/dist/index.js`

Then called real tool handlers:

- `memory_store`
- `memory_recall`

Verified on default lab server `http://127.0.0.1:28000`.

Successful example:

- stored text:
  - `Lab default 28000 450a4ec9: user likes yuzu soda with salted plum`
- returned id:
  - `05abc74e-9c48-4370-83e0-1a5d553bdde1`
- recall query:
  - `yuzu soda salted plum 450a4ec9`
- recall result:
  - found the just-stored memory

Direct GET by id also confirmed:

- `user_id = larkbot1-lab`

---

## Residual notes
1. On a fresh Redis data volume, startup compaction may log once:
   - `Error during hash-based duplicate compaction: No such index memory_records`

   This happened before the first vector index creation and did **not** block later store/search.

2. `agent-memory-server` still logs model-db warnings for:
   - `openai/qwen-plus`
   - `openai/text-embedding-v4`

   because those model IDs are not in its baked-in `MODEL_CONFIGS`, but runtime behavior is now functional.

3. The plugin TS source was updated, but local devDependencies were not installed in that plugin directory, so `tsc` was unavailable. The lab runtime file `dist/index.js` was patched directly to match the source change.

---

## Current outcome
Lab long-term memory is now working end-to-end:

- `memory_store`: success
- `memory_recall`: success
- just-stored content is searchable and returned
- `user_id` is written and matches recall filtering
