#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import process from 'node:process';
import { createHash } from 'node:crypto';

const DEFAULT_PREFIX = 'openclaw:session-store';
const DEFAULT_INTERVAL_MS = 2000;

function usage(exitCode = 0) {
  const text = `Redis session mirror for disk-backed OpenClaw session stores.

Usage:
  node redis-session-sync.mjs <command> [options]

Commands:
  push-all   Mirror local sessions.json files into Redis.
  pull-all   Restore sessions.json files from Redis (missing files by default).
  verify     Compare local stores vs Redis envelopes.
  watch      Poll local stores and push changes into Redis.

Options:
  --redis-url <url>       Redis URL, e.g. redis://127.0.0.1:6379/0
  --agents-root <path>    Defaults to ~/.openclaw/agents
  --prefix <prefix>       Defaults to ${DEFAULT_PREFIX}
  --host <name>           Host scope in Redis keys. Defaults to ${os.hostname()}
  --ttl-seconds <n>       Optional Redis TTL for mirrored keys
  --interval-ms <n>       Poll interval for watch. Defaults to ${DEFAULT_INTERVAL_MS}
  --force                 For pull-all: overwrite differing local files
  --restore-missing       For watch: pull missing files from Redis before polling
  --verbose               Print per-file actions

Redis key format:
  <prefix>:<host>:<agentId>
`;
  console[exitCode === 0 ? 'log' : 'error'](text.trimEnd());
  process.exit(exitCode);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function keyFor(prefix, host, agentId) {
  return `${prefix}:${host}:${agentId}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fileExists(filePath) {
  try {
    await fsp.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function writeFileAtomic(filePath, content) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tempPath, content, 'utf8');
  await fsp.rename(tempPath, filePath);
}

async function listAgentStoreFiles(agentsRoot) {
  const root = path.resolve(expandHome(agentsRoot));
  let dirents = [];
  try {
    dirents = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const agentId = dirent.name;
    const storePath = path.join(root, agentId, 'sessions', 'sessions.json');
    if (await fileExists(storePath)) results.push({ agentId, storePath });
  }
  results.sort((a, b) => a.agentId.localeCompare(b.agentId));
  return results;
}

async function readLocalEnvelope(entry, host) {
  const json = await fsp.readFile(entry.storePath, 'utf8');
  JSON.parse(json);
  const stats = await fsp.stat(entry.storePath);
  return {
    version: 1,
    kind: 'openclaw-session-store-mirror',
    host,
    agentId: entry.agentId,
    storePath: entry.storePath,
    capturedAt: new Date().toISOString(),
    fileMtimeMs: stats.mtimeMs,
    bytes: Buffer.byteLength(json, 'utf8'),
    sha256: sha256(json),
    json,
  };
}

function parseEnvelope(raw, key) {
  const envelope = JSON.parse(raw);
  if (!envelope || typeof envelope !== 'object') {
    throw new Error(`invalid envelope at ${key}: not an object`);
  }
  if (envelope.version !== 1) {
    throw new Error(`invalid envelope at ${key}: unsupported version ${String(envelope.version)}`);
  }
  if (typeof envelope.agentId !== 'string' || !envelope.agentId) {
    throw new Error(`invalid envelope at ${key}: missing agentId`);
  }
  if (typeof envelope.json !== 'string') {
    throw new Error(`invalid envelope at ${key}: missing json payload`);
  }
  JSON.parse(envelope.json);
  return envelope;
}

class RedisProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RedisProtocolError';
  }
}

function encodeRedisCommand(parts) {
  const chunks = [`*${parts.length}\r\n`];
  for (const part of parts) {
    const value = String(part);
    chunks.push(`$${Buffer.byteLength(value, 'utf8')}\r\n${value}\r\n`);
  }
  return Buffer.from(chunks.join(''), 'utf8');
}

function parseRedisReply(buffer, offset = 0) {
  if (offset >= buffer.length) return null;
  const prefix = String.fromCharCode(buffer[offset]);
  const lineEnd = buffer.indexOf('\r\n', offset + 1, 'utf8');
  if (lineEnd === -1) return null;
  const line = buffer.toString('utf8', offset + 1, lineEnd);
  if (prefix === '+') {
    return { value: line, offset: lineEnd + 2 };
  }
  if (prefix === '-') {
    return { value: new RedisProtocolError(line), offset: lineEnd + 2 };
  }
  if (prefix === ':') {
    return { value: Number.parseInt(line, 10), offset: lineEnd + 2 };
  }
  if (prefix === '$') {
    const length = Number.parseInt(line, 10);
    if (length === -1) return { value: null, offset: lineEnd + 2 };
    const start = lineEnd + 2;
    const end = start + length;
    if (buffer.length < end + 2) return null;
    return { value: buffer.toString('utf8', start, end), offset: end + 2 };
  }
  if (prefix === '*') {
    const count = Number.parseInt(line, 10);
    if (count === -1) return { value: null, offset: lineEnd + 2 };
    const values = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i += 1) {
      const parsed = parseRedisReply(buffer, cursor);
      if (!parsed) return null;
      values.push(parsed.value);
      cursor = parsed.offset;
    }
    return { value: values, offset: cursor };
  }
  throw new RedisProtocolError(`unsupported RESP prefix: ${prefix}`);
}

class RedisClient {
  constructor(urlString) {
    const parsed = new URL(urlString);
    if (!['redis:', 'rediss:'].includes(parsed.protocol)) {
      throw new Error(`unsupported Redis URL protocol: ${parsed.protocol}`);
    }
    this.url = parsed;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pendingReads = [];
    this.closed = false;
  }

  async connect() {
    const port = this.url.port ? Number.parseInt(this.url.port, 10) : 6379;
    const host = this.url.hostname || '127.0.0.1';
    const options = { host, port };
    const socket = this.url.protocol === 'rediss:'
      ? tls.connect(options)
      : net.createConnection(options);
    this.socket = socket;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.flushPendingReads();
    });
    socket.on('error', (error) => {
      this.rejectPendingReads(error);
    });
    socket.on('close', () => {
      this.closed = true;
      this.rejectPendingReads(new Error('Redis connection closed'));
    });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
      if (socket instanceof tls.TLSSocket) socket.once('secureConnect', resolve);
    });
    const username = decodeURIComponent(this.url.username || '');
    const password = decodeURIComponent(this.url.password || '');
    if (password) {
      if (username) await this.call('AUTH', username, password);
      else await this.call('AUTH', password);
    }
    const dbPath = this.url.pathname.replace(/^\//, '').trim();
    if (dbPath) await this.call('SELECT', dbPath);
    await this.call('PING');
  }

  flushPendingReads() {
    while (this.pendingReads.length > 0) {
      const parsed = parseRedisReply(this.buffer);
      if (!parsed) return;
      this.buffer = this.buffer.subarray(parsed.offset);
      const waiter = this.pendingReads.shift();
      if (!waiter) return;
      waiter.resolve(parsed.value);
    }
  }

  rejectPendingReads(error) {
    while (this.pendingReads.length > 0) {
      const waiter = this.pendingReads.shift();
      waiter.reject(error);
    }
  }

  async readReply() {
    const parsed = parseRedisReply(this.buffer);
    if (parsed) {
      this.buffer = this.buffer.subarray(parsed.offset);
      return parsed.value;
    }
    if (this.closed) throw new Error('Redis connection is closed');
    return await new Promise((resolve, reject) => {
      this.pendingReads.push({ resolve, reject });
    });
  }

  async call(...parts) {
    if (!this.socket) throw new Error('Redis client not connected');
    await new Promise((resolve, reject) => {
      this.socket.write(encodeRedisCommand(parts), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    const reply = await this.readReply();
    if (reply instanceof RedisProtocolError) throw reply;
    return reply;
  }

  async close() {
    if (!this.socket) return;
    const socket = this.socket;
    this.socket = null;
    await new Promise((resolve) => {
      socket.once('close', resolve);
      socket.end();
      setTimeout(resolve, 250).unref?.();
    });
  }
}

async function scanKeys(client, pattern) {
  const keys = [];
  let cursor = '0';
  do {
    const reply = await client.call('SCAN', cursor, 'MATCH', pattern, 'COUNT', '100');
    if (!Array.isArray(reply) || reply.length !== 2) {
      throw new Error(`unexpected SCAN reply for pattern ${pattern}`);
    }
    cursor = String(reply[0]);
    const batch = Array.isArray(reply[1]) ? reply[1] : [];
    for (const key of batch) keys.push(String(key));
  } while (cursor !== '0');
  keys.sort();
  return keys;
}

function resolveConfig(args) {
  const command = args._[0];
  if (!command || ['-h', '--help', 'help'].includes(command)) usage(0);
  if (!['push-all', 'pull-all', 'verify', 'watch'].includes(command)) {
    console.error(`Unknown command: ${command}`);
    usage(1);
  }
  const redisUrl = args['redis-url'] || process.env.REDIS_URL;
  if (!redisUrl) {
    console.error('Missing --redis-url (or REDIS_URL)');
    usage(1);
  }
  return {
    command,
    redisUrl,
    agentsRoot: path.resolve(expandHome(args['agents-root'] || process.env.OPENCLAW_AGENTS_ROOT || '~/.openclaw/agents')),
    prefix: args.prefix || process.env.OPENCLAW_REDIS_PREFIX || DEFAULT_PREFIX,
    host: args.host || process.env.OPENCLAW_REDIS_HOST_SCOPE || os.hostname(),
    ttlSeconds: args['ttl-seconds'] != null ? Number.parseInt(String(args['ttl-seconds']), 10) : (process.env.OPENCLAW_REDIS_TTL_SECONDS ? Number.parseInt(process.env.OPENCLAW_REDIS_TTL_SECONDS, 10) : undefined),
    intervalMs: args['interval-ms'] != null ? Number.parseInt(String(args['interval-ms']), 10) : DEFAULT_INTERVAL_MS,
    force: Boolean(args.force),
    restoreMissing: Boolean(args['restore-missing']),
    verbose: Boolean(args.verbose),
  };
}

function localStorePath(agentsRoot, agentId) {
  return path.join(agentsRoot, agentId, 'sessions', 'sessions.json');
}

async function pushEnvelope(client, key, envelope, ttlSeconds) {
  const serialized = JSON.stringify(envelope);
  if (ttlSeconds && ttlSeconds > 0) {
    await client.call('SET', key, serialized, 'EX', String(ttlSeconds));
  } else {
    await client.call('SET', key, serialized);
  }
}

async function commandPushAll(client, cfg) {
  const entries = await listAgentStoreFiles(cfg.agentsRoot);
  const results = [];
  for (const entry of entries) {
    try {
      const envelope = await readLocalEnvelope(entry, cfg.host);
      const key = keyFor(cfg.prefix, cfg.host, entry.agentId);
      await pushEnvelope(client, key, envelope, cfg.ttlSeconds);
      if (cfg.verbose) console.log(`push ${entry.agentId} ${envelope.sha256}`);
      results.push({ agentId: entry.agentId, sha256: envelope.sha256, status: 'pushed' });
    } catch (error) {
      results.push({ agentId: entry.agentId, status: 'error', error: String(error.message || error) });
    }
  }
  console.log(JSON.stringify({
    command: 'push-all',
    agentsRoot: cfg.agentsRoot,
    count: results.length,
    results,
  }, null, 2));
}

async function fetchRedisEnvelopes(client, cfg) {
  const pattern = `${cfg.prefix}:${cfg.host}:*`;
  const keys = await scanKeys(client, pattern);
  const envelopes = [];
  for (const key of keys) {
    const raw = await client.call('GET', key);
    if (raw == null) continue;
    envelopes.push({ key, envelope: parseEnvelope(String(raw), key) });
  }
  envelopes.sort((a, b) => a.envelope.agentId.localeCompare(b.envelope.agentId));
  return envelopes;
}

async function commandPullAll(client, cfg) {
  const items = await fetchRedisEnvelopes(client, cfg);
  const results = [];
  for (const item of items) {
    const targetPath = localStorePath(cfg.agentsRoot, item.envelope.agentId);
    const exists = await fileExists(targetPath);
    const currentJson = exists ? await fsp.readFile(targetPath, 'utf8') : null;
    const currentSha = currentJson == null ? null : sha256(currentJson);
    const incomingSha = item.envelope.sha256 || sha256(item.envelope.json);
    if (exists && currentSha === incomingSha) {
      results.push({ agentId: item.envelope.agentId, status: 'already-matched', path: targetPath });
      continue;
    }
    if (exists && !cfg.force) {
      results.push({ agentId: item.envelope.agentId, status: 'skipped-existing', path: targetPath, localSha256: currentSha, redisSha256: incomingSha });
      continue;
    }
    await writeFileAtomic(targetPath, item.envelope.json);
    results.push({ agentId: item.envelope.agentId, status: exists ? 'overwritten' : 'restored', path: targetPath, sha256: incomingSha });
    if (cfg.verbose) console.log(`${exists ? 'overwrite' : 'restore'} ${item.envelope.agentId} ${incomingSha}`);
  }
  console.log(JSON.stringify({
    command: 'pull-all',
    agentsRoot: cfg.agentsRoot,
    count: results.length,
    force: cfg.force,
    results,
  }, null, 2));
}

async function commandVerify(client, cfg) {
  const localEntries = await listAgentStoreFiles(cfg.agentsRoot);
  const redisItems = await fetchRedisEnvelopes(client, cfg);
  const redisByAgent = new Map(redisItems.map((item) => [item.envelope.agentId, item]));
  const results = [];
  for (const entry of localEntries) {
    const json = await fsp.readFile(entry.storePath, 'utf8');
    const localSha = sha256(json);
    const redisItem = redisByAgent.get(entry.agentId);
    if (!redisItem) {
      results.push({ agentId: entry.agentId, status: 'missing-in-redis', path: entry.storePath, localSha256: localSha });
      continue;
    }
    const redisSha = redisItem.envelope.sha256 || sha256(redisItem.envelope.json);
    results.push({
      agentId: entry.agentId,
      status: localSha === redisSha ? 'matched' : 'mismatch',
      path: entry.storePath,
      localSha256: localSha,
      redisSha256: redisSha,
      redisKey: redisItem.key,
    });
    redisByAgent.delete(entry.agentId);
  }
  for (const [agentId, redisItem] of redisByAgent) {
    results.push({ agentId, status: 'missing-locally', redisKey: redisItem.key, redisSha256: redisItem.envelope.sha256 || sha256(redisItem.envelope.json) });
  }
  results.sort((a, b) => a.agentId.localeCompare(b.agentId));
  console.log(JSON.stringify({
    command: 'verify',
    agentsRoot: cfg.agentsRoot,
    count: results.length,
    results,
  }, null, 2));
}

async function commandWatch(client, cfg) {
  if (cfg.restoreMissing) {
    const items = await fetchRedisEnvelopes(client, cfg);
    for (const item of items) {
      const targetPath = localStorePath(cfg.agentsRoot, item.envelope.agentId);
      if (!(await fileExists(targetPath))) {
        await writeFileAtomic(targetPath, item.envelope.json);
        console.log(`restore-missing ${item.envelope.agentId} ${targetPath}`);
      }
    }
  }
  const seen = new Map();
  console.log(`watching ${cfg.agentsRoot} -> redis ${cfg.prefix}:${cfg.host}:* every ${cfg.intervalMs}ms`);
  while (true) {
    const entries = await listAgentStoreFiles(cfg.agentsRoot);
    for (const entry of entries) {
      try {
        const stat = await fsp.stat(entry.storePath);
        const stamp = `${stat.mtimeMs}:${stat.size}`;
        const previous = seen.get(entry.storePath);
        if (previous === stamp) continue;
        const envelope = await readLocalEnvelope(entry, cfg.host);
        const key = keyFor(cfg.prefix, cfg.host, entry.agentId);
        await pushEnvelope(client, key, envelope, cfg.ttlSeconds);
        seen.set(entry.storePath, stamp);
        console.log(`push ${entry.agentId} ${envelope.sha256}`);
      } catch (error) {
        console.error(`watch error ${entry.agentId}: ${String(error.message || error)}`);
      }
    }
    await sleep(cfg.intervalMs);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = resolveConfig(args);
  const client = new RedisClient(cfg.redisUrl);
  await client.connect();
  try {
    if (cfg.command === 'push-all') await commandPushAll(client, cfg);
    else if (cfg.command === 'pull-all') await commandPullAll(client, cfg);
    else if (cfg.command === 'verify') await commandVerify(client, cfg);
    else if (cfg.command === 'watch') await commandWatch(client, cfg);
  } finally {
    if (cfg.command !== 'watch') await client.close();
  }
}

main().catch((error) => {
  console.error(error?.stack || String(error));
  process.exit(1);
});
