import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const config = {
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 8091),
  requireApiKey: process.env.MEM9_REQUIRE_API_KEY !== '0',
  searchCandidateLimit: Math.max(50, Number(process.env.MEM9_SEARCH_CANDIDATE_LIMIT || 500)),
  autoSchema: process.env.MEM9_ENABLE_AUTO_SCHEMA !== '0',
  mysql: {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'mem9_scheme_b',
    waitForConnections: true,
    connectionLimit: Number(process.env.MYSQL_CONNECTION_LIMIT || 8),
    namedPlaceholders: false,
    charset: 'utf8mb4',
  },
};

const pool = mysql.createPool(config.mysql);

function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body, null, 2));
}

function text(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const value of tags) {
    const tag = String(value || '').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out.slice(0, 20);
}

function tagsText(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return '';
  return `,${tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).join(',')},`;
}

function parseMaybeJson(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function rowToMemory(row) {
  return {
    id: row.id,
    content: row.content,
    source: row.source,
    tags: parseMaybeJson(row.tags_json, []),
    metadata: parseMaybeJson(row.metadata_json, null),
    version: row.version,
    updated_by: row.updated_by,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    memory_type: row.memory_type,
    state: row.state,
    agent_id: row.agent_id,
    session_id: row.session_id,
    ...(typeof row.score === 'number' ? { score: row.score } : {}),
  };
}

function splitQueryTokens(q) {
  return String(q || '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_-]+/gu)?.filter(Boolean) || [];
}

function scoreMemory(row, queryLower, tokens) {
  if (!queryLower) return 0;
  const content = String(row.content || '').toLowerCase();
  const source = String(row.source || '').toLowerCase();
  const tags = String(row.tags_text || '').toLowerCase();
  const combined = `${content}\n${source}\n${tags}`;
  let score = 0;
  if (combined.includes(queryLower)) score += 20;
  for (const token of tokens) {
    if (content.includes(token)) score += 4;
    if (source.includes(token)) score += 2;
    if (tags.includes(token)) score += 2;
  }
  return score;
}

async function ensureSchema() {
  if (!config.autoSchema) return;
  const schemaPath = path.join(ROOT, 'schema.sql');
  const sql = await fs.readFile(schemaPath, 'utf8');
  for (const statement of sql.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean)) {
    await pool.query(statement);
  }
}

async function tenantExists(tenantId) {
  const [rows] = await pool.query('SELECT id FROM mem9_tenants WHERE id = ? LIMIT 1', [tenantId]);
  return rows.length > 0;
}

async function ensureTenant(tenantId) {
  if (await tenantExists(tenantId)) return true;
  return false;
}

async function createTenant(name = 'scheme-b-tenant') {
  const id = randomUUID();
  await pool.query(
    'INSERT INTO mem9_tenants (id, name, status) VALUES (?, ?, ?) ',
    [id, name, 'active'],
  );
  return { id, name, status: 'active' };
}

function resolveTenantId(req, pathname) {
  const v1 = pathname.match(/^\/v1alpha1\/mem9s\/([^/]+)(?:\/|$)/);
  if (v1) return decodeURIComponent(v1[1]);
  const header = req.headers['x-api-key'];
  return typeof header === 'string' ? header.trim() : '';
}

function resolveAgentId(req, body = {}) {
  const header = req.headers['x-mnemo-agent-id'];
  const fromHeader = typeof header === 'string' ? header.trim() : '';
  return fromHeader || String(body.agent_id || '').trim() || 'agent';
}

function parseSearchParams(urlObj) {
  const q = (urlObj.searchParams.get('q') || '').trim();
  const source = (urlObj.searchParams.get('source') || '').trim();
  const tags = (urlObj.searchParams.get('tags') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const limit = Math.min(200, Math.max(1, Number(urlObj.searchParams.get('limit') || 20)));
  const offset = Math.max(0, Number(urlObj.searchParams.get('offset') || 0));
  return { q, source, tags, limit, offset };
}

async function fetchMemory(tenantId, id) {
  const [rows] = await pool.query(
    `SELECT * FROM mem9_memories WHERE tenant_id = ? AND id = ? AND state <> 'deleted' LIMIT 1`,
    [tenantId, id],
  );
  return rows[0] || null;
}

async function insertMemory(tenantId, input, req) {
  const id = randomUUID();
  const tags = normalizeTags(input.tags);
  const metadata = input.metadata && typeof input.metadata === 'object' ? input.metadata : null;
  const agentId = resolveAgentId(req, input);
  const sessionId = input.session_id ? String(input.session_id) : null;
  const source = input.source ? String(input.source) : null;
  const memoryType = input.memory_type ? String(input.memory_type) : 'pinned';
  const state = input.state ? String(input.state) : 'active';

  await pool.query(
    `INSERT INTO mem9_memories
      (id, tenant_id, content, source, tags_json, tags_text, metadata_json, memory_type, state, agent_id, session_id, version, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    [
      id,
      tenantId,
      String(input.content || '').slice(0, 50000),
      source,
      JSON.stringify(tags),
      tagsText(tags),
      metadata ? JSON.stringify(metadata) : null,
      memoryType,
      state,
      agentId,
      sessionId,
      agentId,
    ],
  );

  return rowToMemory(await fetchMemory(tenantId, id));
}

function buildIngestSummary(input) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const cleaned = messages
    .map((m) => ({
      role: String(m?.role || '').trim() || 'unknown',
      content: String(m?.content || '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((m) => m.content);

  const lastAssistant = [...cleaned].reverse().find((m) => m.role === 'assistant');
  const userTail = cleaned.filter((m) => m.role === 'user').slice(-3).map((m) => m.content.slice(0, 300));

  if (userTail.length && lastAssistant?.content) {
    return `[smart-ingest keyword-only]\nUser context: ${userTail.join(' | ')}\nAssistant outcome: ${lastAssistant.content.slice(0, 1200)}`;
  }

  return cleaned
    .slice(-6)
    .map((m) => `${m.role}: ${m.content.slice(0, 400)}`)
    .join('\n')
    .slice(0, 3000);
}

async function handleIngest(tenantId, input, req) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  if (messages.length === 0) {
    return { status: 'failed', memories_changed: 0, error: 'messages required' };
  }

  const summary = buildIngestSummary(input);
  if (!summary.trim()) {
    return { status: 'partial', memories_changed: 0, warnings: 1 };
  }

  const memory = await insertMemory(
    tenantId,
    {
      content: summary,
      source: input.agent_id || resolveAgentId(req, input),
      tags: ['auto-capture', 'smart-ingest', 'keyword-only'],
      metadata: {
        degraded: true,
        ingest_mode: input.mode || 'smart',
        message_count: messages.length,
      },
      memory_type: 'digest',
      state: 'active',
      agent_id: input.agent_id || resolveAgentId(req, input),
      session_id: input.session_id || null,
    },
    req,
  );

  return {
    status: 'complete',
    memories_changed: 1,
    insight_ids: [memory.id],
    warnings: 1,
  };
}

async function handleSearch(tenantId, search) {
  const clauses = [`tenant_id = ?`, `state <> 'deleted'`];
  const params = [tenantId];

  if (search.source) {
    clauses.push('source = ?');
    params.push(search.source);
  }

  for (const tag of search.tags) {
    clauses.push('LOWER(COALESCE(tags_text, "")) LIKE ?');
    params.push(`%,${tag.toLowerCase()},%`);
  }

  const candidateLimit = Math.max(search.limit + search.offset, config.searchCandidateLimit);
  const sql = `SELECT * FROM mem9_memories WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`;
  params.push(candidateLimit);
  const [rows] = await pool.query(sql, params);

  const queryLower = search.q.toLowerCase();
  const tokens = splitQueryTokens(search.q);
  const scored = rows
    .map((row) => ({ ...row, score: scoreMemory(row, queryLower, tokens) }))
    .filter((row) => !search.q || row.score > 0)
    .sort((a, b) => (b.score - a.score) || (new Date(b.updated_at) - new Date(a.updated_at)));

  const total = scored.length;
  const page = scored.slice(search.offset, search.offset + search.limit).map(rowToMemory);
  return { memories: page, total, limit: search.limit, offset: search.offset };
}

async function handleUpdate(tenantId, id, input, req) {
  const current = await fetchMemory(tenantId, id);
  if (!current) return null;

  const nextTags = input.tags !== undefined ? normalizeTags(input.tags) : parseMaybeJson(current.tags_json, []);
  const nextMetadata = input.metadata !== undefined
    ? (input.metadata && typeof input.metadata === 'object' ? input.metadata : null)
    : parseMaybeJson(current.metadata_json, null);
  const nextContent = input.content !== undefined ? String(input.content).slice(0, 50000) : current.content;
  const nextSource = input.source !== undefined ? String(input.source || '') || null : current.source;
  const updater = resolveAgentId(req, input);

  await pool.query(
    `UPDATE mem9_memories
        SET content = ?,
            source = ?,
            tags_json = ?,
            tags_text = ?,
            metadata_json = ?,
            updated_by = ?,
            version = version + 1
      WHERE tenant_id = ? AND id = ? AND state <> 'deleted'`,
    [
      nextContent,
      nextSource,
      JSON.stringify(nextTags),
      tagsText(nextTags),
      nextMetadata ? JSON.stringify(nextMetadata) : null,
      updater,
      tenantId,
      id,
    ],
  );

  return rowToMemory(await fetchMemory(tenantId, id));
}

async function handleDelete(tenantId, id, req) {
  const updater = resolveAgentId(req);
  const [result] = await pool.query(
    `UPDATE mem9_memories
        SET state = 'deleted', deleted_at = CURRENT_TIMESTAMP, updated_by = ?, version = version + 1
      WHERE tenant_id = ? AND id = ? AND state <> 'deleted'`,
    [updater, tenantId, id],
  );
  return result.affectedRows > 0;
}

async function route(req, res) {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = urlObj;

  if (req.method === 'GET' && pathname === '/healthz') {
    return json(res, 200, { ok: true, service: 'scheme-b-mysql-memory-shim' });
  }

  if (req.method === 'POST' && pathname === '/v1alpha1/mem9s') {
    const body = await readJson(req).catch(() => ({}));
    const tenant = await createTenant(body.name || 'scheme-b-tenant');
    return json(res, 201, { id: tenant.id, claim_url: null, status: tenant.status });
  }

  const tenantId = resolveTenantId(req, pathname);
  if (config.requireApiKey && !tenantId) {
    return json(res, 401, { error: 'missing X-API-Key / tenantID' });
  }
  if (tenantId && !(await ensureTenant(tenantId))) {
    return json(res, 401, { error: 'unknown API key / tenantID' });
  }

  const isV2Collection = pathname === '/v1alpha2/mem9s/memories';
  const isV1Collection = /^\/v1alpha1\/mem9s\/[^/]+\/memories$/.test(pathname);
  const v2Item = pathname.match(/^\/v1alpha2\/mem9s\/memories\/([^/]+)$/);
  const v1Item = pathname.match(/^\/v1alpha1\/mem9s\/[^/]+\/memories\/([^/]+)$/);
  const itemId = decodeURIComponent(v2Item?.[1] || v1Item?.[1] || '');

  if (req.method === 'POST' && (isV2Collection || isV1Collection)) {
    const body = await readJson(req);
    if (Array.isArray(body.messages)) {
      return json(res, 200, await handleIngest(tenantId, body, req));
    }
    if (!String(body.content || '').trim()) {
      return json(res, 400, { error: 'content is required' });
    }
    return json(res, 200, await insertMemory(tenantId, body, req));
  }

  if (req.method === 'GET' && (isV2Collection || isV1Collection)) {
    return json(res, 200, await handleSearch(tenantId, parseSearchParams(urlObj)));
  }

  if (req.method === 'GET' && itemId) {
    const row = await fetchMemory(tenantId, itemId);
    return row ? json(res, 200, rowToMemory(row)) : json(res, 404, { error: 'memory not found' });
  }

  if (req.method === 'PUT' && itemId) {
    const body = await readJson(req);
    const updated = await handleUpdate(tenantId, itemId, body, req);
    return updated ? json(res, 200, updated) : json(res, 404, { error: 'memory not found' });
  }

  if (req.method === 'DELETE' && itemId) {
    const ok = await handleDelete(tenantId, itemId, req);
    return ok ? res.writeHead(204).end() : json(res, 404, { error: 'memory not found' });
  }

  return json(res, 404, { error: 'not found' });
}

async function main() {
  await ensureSchema();
  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  server.listen(config.port, config.host, () => {
    console.log(`mem9 MySQL shim listening on http://${config.host}:${config.port}`);
    console.log(`database=${config.mysql.database} host=${config.mysql.host}:${config.mysql.port}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
