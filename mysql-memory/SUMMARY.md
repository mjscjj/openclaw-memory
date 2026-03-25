# MySQL memory shim summary

## Purpose

This directory contains a **plain-MySQL compatibility shim** for the mem9/OpenClaw memory flow when you want:

- OpenClaw to keep using a mem9-style API contract
- the backing database to be **plain MySQL 8** instead of TiDB/Postgres/db9
- a self-hosted, fully private memory service for an isolated lab cluster

It is **not** the official mem9 storage backend. It is a Scheme-B compatibility layer.

## What is here

- `src/server.mjs` — HTTP server that exposes mem9-like CRUD/search endpoints
- `schema.sql` — MySQL schema for tenants + memories
- `scripts/provision-tenant.mjs` — creates a tenant/API key
- `scripts/smoke.sh` — end-to-end smoke test
- `.env.example` — local runtime config template
- `Dockerfile` — container image for the isolated lab cluster

## API shape

Implemented endpoints:

- `POST /v1alpha1/mem9s`
- `POST /v1alpha1/mem9s/{tenantID}/memories`
- `GET /v1alpha1/mem9s/{tenantID}/memories`
- `GET /v1alpha1/mem9s/{tenantID}/memories/:id`
- `PUT /v1alpha1/mem9s/{tenantID}/memories/:id`
- `DELETE /v1alpha1/mem9s/{tenantID}/memories/:id`
- `POST /v1alpha2/mem9s/memories`
- `GET /v1alpha2/mem9s/memories`
- `GET /v1alpha2/mem9s/memories/:id`
- `PUT /v1alpha2/mem9s/memories/:id`
- `DELETE /v1alpha2/mem9s/memories/:id`

## Current trade-offs

### What works

- tenant provisioning
- CRUD for long-term memories
- keyword-based search scoring
- degraded lifecycle ingest (`messages[]` -> summary row)
- plain MySQL deployment, easy to self-host

### What is intentionally degraded vs official mem9/TiDB

- no native vector column or cosine similarity in plain MySQL
- no server-side `EMBED_TEXT`
- no true semantic retrieval yet
- search is keyword/scoring based, not hybrid vector search

## Recommended use

Use this shim only in the **isolated OpenClaw lab cluster** until one of these becomes true:

1. native OpenClaw memory + MySQL path becomes sufficient
2. mem9 + TiDB is accepted operationally
3. we add an embedding sidecar and real vector retrieval to this shim

## Validation flow

1. bring up MySQL
2. start this shim
3. provision a tenant
4. run `scripts/smoke.sh`
5. wire the isolated OpenClaw memory plugin to this endpoint
6. verify store/search/update/delete from a lab agent session

## Not for live cutover yet

Do **not** point the current production/self session at this shim before lab validation completes.
