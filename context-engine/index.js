import fs from 'node:fs/promises';
import { createClient } from 'redis';

const DEFAULT_CONFIG = {
  redisUrl: 'redis://127.0.0.1:26379/0',
  prefix: 'oc:scheme-b-lab',
  hotLimit: 8,
  assembleTail: 2,
  warmChars: 1200,
  contextTtlSeconds: 172800,
  bootstrapFromTranscript: true,
  sessionMeta: { enabled: true },
};

function mergeConfig(input = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...input,
    sessionMeta: {
      ...DEFAULT_CONFIG.sessionMeta,
      ...(input.sessionMeta ?? {}),
    },
  };
}

function normalizeText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
          return block.text;
        }
        if (block && typeof block === 'object' && typeof block.content === 'string') {
          return block.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function estimateTokens(messages, extra = '') {
  const chars = messages.reduce((sum, msg) => sum + JSON.stringify(msg).length, extra.length);
  return Math.max(1, Math.ceil(chars / 4));
}

function uniqueBySignature(messages) {
  const seen = new Set();
  const out = [];
  for (const msg of messages) {
    const signature = messageSignature(msg);
    if (seen.has(signature)) continue;
    seen.add(signature);
    out.push(msg);
  }
  return out;
}

function messageSignature(message) {
  if (message && typeof message === 'object' && typeof message.id === 'string' && message.id.trim()) {
    return `id:${message.id}`;
  }
  return JSON.stringify({
    role: message?.role,
    content: normalizeText(message?.content),
    tool_name: message?.tool_name,
    toolName: message?.toolName,
  });
}

function trimMessages(messages, limit) {
  return messages.slice(Math.max(0, messages.length - limit));
}

function buildWarmSummary(messages, warmChars) {
  const textMessages = messages
    .filter((msg) => ['user', 'assistant', 'system'].includes(msg?.role))
    .map((msg) => ({ role: msg.role, text: normalizeText(msg.content).trim() }))
    .filter((entry) => entry.text);

  const lastUser = [...textMessages].reverse().find((msg) => msg.role === 'user')?.text ?? '';
  const lastAssistant = [...textMessages].reverse().find((msg) => msg.role === 'assistant')?.text ?? '';
  const recent = textMessages.slice(-6).map((msg) => `${msg.role}: ${msg.text}`);

  let summary = [
    'Short-term Redis context snapshot:',
    lastUser ? `- Latest user intent: ${lastUser}` : null,
    lastAssistant ? `- Latest assistant state: ${lastAssistant}` : null,
    recent.length > 0 ? '- Recent turns:\n' + recent.map((line) => `  ${line}`).join('\n') : null,
  ]
    .filter(Boolean)
    .join('\n');

  if (summary.length > warmChars) {
    summary = summary.slice(0, Math.max(0, warmChars - 1)).trimEnd() + '…';
  }
  return {
    summary,
    lastUser,
    lastAssistant,
    updatedAt: new Date().toISOString(),
    recentRoles: messages.slice(-8).map((msg) => msg?.role).filter(Boolean),
  };
}

async function readJsonLines(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line));
    } catch {
      // ignore malformed line
    }
  }
  return out;
}

function parseStoredMessages(items) {
  const out = [];
  for (const item of items) {
    try {
      out.push(JSON.parse(item));
    } catch {
      // ignore malformed item
    }
  }
  return out;
}

async function setWithOptionalTtl(client, key, value, ttlSeconds) {
  if (ttlSeconds && ttlSeconds > 0) {
    await client.set(key, value, { EX: ttlSeconds });
  } else {
    await client.set(key, value);
  }
}

async function expireIfNeeded(client, key, ttlSeconds) {
  if (ttlSeconds && ttlSeconds > 0) {
    await client.expire(key, ttlSeconds);
  }
}

class RedisClientManager {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.clientPromise = null;
  }

  async getClient() {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        const client = createClient({ url: this.config.redisUrl });
        client.on('error', (err) => this.logger?.warn?.(`context-state-engine redis error: ${String(err)}`));
        await client.connect();
        return client;
      })();
    }
    return this.clientPromise;
  }

  async ping() {
    const client = await this.getClient();
    return client.ping();
  }

  async dispose() {
    if (!this.clientPromise) return;
    try {
      const client = await this.clientPromise;
      await client.quit();
    } catch (err) {
      this.logger?.warn?.(`context-state-engine redis quit failed: ${String(err)}`);
    } finally {
      this.clientPromise = null;
    }
  }
}

export class RedisContextStateEngine {
  constructor({ client, logger, config }) {
    this.client = client;
    this.logger = logger;
    this.config = mergeConfig(config);
    this.info = {
      id: 'openclaw-context-state-engine',
      name: 'Redis Context State Engine',
      version: '0.0.1',
      ownsCompaction: false,
    };
  }

  keys(sessionKey, sessionId) {
    const contextKey = sessionKey?.trim() || `session:${sessionId}`;
    return {
      contextKey,
      hot: `${this.config.prefix}:ctx:${contextKey}:hot`,
      warm: `${this.config.prefix}:ctx:${contextKey}:warm`,
      meta: `${this.config.prefix}:session:${contextKey}:meta`,
    };
  }

  async bootstrap({ sessionId, sessionKey, sessionFile }) {
    const { hot, warm, meta } = this.keys(sessionKey, sessionId);
    const exists = await this.client.exists(hot);
    if (exists) {
      return { bootstrapped: false, reason: 'hot-state-exists' };
    }
    if (!this.config.bootstrapFromTranscript) {
      return { bootstrapped: false, reason: 'bootstrap-disabled' };
    }

    try {
      const messages = await readJsonLines(sessionFile);
      if (!messages.length) {
        return { bootstrapped: false, reason: 'empty-session-file' };
      }
      const hotMessages = trimMessages(uniqueBySignature(messages), this.config.hotLimit);
      if (hotMessages.length) {
        await this.client.del(hot);
        await this.client.rPush(hot, hotMessages.map((msg) => JSON.stringify(msg)));
        await expireIfNeeded(this.client, hot, this.config.contextTtlSeconds);
      }
      const warmState = buildWarmSummary(hotMessages, this.config.warmChars);
      await setWithOptionalTtl(this.client, warm, JSON.stringify(warmState), this.config.contextTtlSeconds);
      if (this.config.sessionMeta.enabled) {
        await setWithOptionalTtl(this.client, meta, JSON.stringify({ sessionId, sessionKey, updatedAt: new Date().toISOString(), source: 'bootstrap' }), this.config.contextTtlSeconds);
      }
      return { bootstrapped: true, importedMessages: hotMessages.length };
    } catch (err) {
      return { bootstrapped: false, reason: `bootstrap-error:${String(err)}` };
    }
  }

  async ingest({ sessionId, sessionKey, message }) {
    await this.ingestBatch({ sessionId, sessionKey, messages: [message] });
    return { ingested: true };
  }

  async ingestBatch({ sessionId, sessionKey, messages }) {
    const { hot, warm, meta } = this.keys(sessionKey, sessionId);
    const stored = await this.client.lRange(hot, 0, -1);
    const merged = trimMessages(uniqueBySignature([...parseStoredMessages(stored), ...messages]), this.config.hotLimit);
    await this.client.del(hot);
    if (merged.length) {
      await this.client.rPush(hot, merged.map((msg) => JSON.stringify(msg)));
      await expireIfNeeded(this.client, hot, this.config.contextTtlSeconds);
    }
    const warmState = buildWarmSummary(merged, this.config.warmChars);
    await setWithOptionalTtl(this.client, warm, JSON.stringify(warmState), this.config.contextTtlSeconds);
    if (this.config.sessionMeta.enabled) {
      await setWithOptionalTtl(this.client, meta, JSON.stringify({ sessionId, sessionKey, updatedAt: new Date().toISOString(), source: 'ingestBatch' }), this.config.contextTtlSeconds);
    }
    return { ingestedCount: messages.length };
  }

  async afterTurn({ sessionId, sessionKey, messages, prePromptMessageCount }) {
    const { hot, warm, meta } = this.keys(sessionKey, sessionId);
    const hotMessages = trimMessages(uniqueBySignature(messages), this.config.hotLimit);
    await this.client.del(hot);
    if (hotMessages.length) {
      await this.client.rPush(hot, hotMessages.map((msg) => JSON.stringify(msg)));
      await expireIfNeeded(this.client, hot, this.config.contextTtlSeconds);
    }
    const warmState = {
      ...buildWarmSummary(hotMessages, this.config.warmChars),
      prePromptMessageCount,
      hotMessageCount: hotMessages.length,
      sessionId,
      sessionKey,
    };
    await setWithOptionalTtl(this.client, warm, JSON.stringify(warmState), this.config.contextTtlSeconds);
    if (this.config.sessionMeta.enabled) {
      await setWithOptionalTtl(this.client, meta, JSON.stringify({ sessionId, sessionKey, updatedAt: new Date().toISOString(), source: 'afterTurn', hotMessageCount: hotMessages.length }), this.config.contextTtlSeconds);
    }
  }

  async assemble({ sessionId, sessionKey, messages, tokenBudget }) {
    const { hot, warm } = this.keys(sessionKey, sessionId);
    const stored = await this.client.lRange(hot, 0, -1);
    const hotMessages = parseStoredMessages(stored);
    const liveTail = trimMessages(messages, this.config.assembleTail);
    const assembledMessages = uniqueBySignature(hotMessages.length ? [...hotMessages, ...liveTail] : trimMessages(messages, this.config.hotLimit));
    const warmStateRaw = await this.client.get(warm);
    const warmState = warmStateRaw ? JSON.parse(warmStateRaw) : null;
    const systemPromptAddition = warmState?.summary || undefined;
    return {
      messages: assembledMessages,
      estimatedTokens: estimateTokens(assembledMessages, systemPromptAddition ?? ''),
      systemPromptAddition,
      tokenBudget,
    };
  }

  async compact() {
    return {
      ok: true,
      compacted: false,
      reason: 'redis-short-term-state-in-use; transcript compaction left to runtime fallback',
    };
  }

  async dispose() {
    // Shared client is owned by plugin service / manager.
  }
}

const plugin = {
  id: 'openclaw-context-state-engine',
  name: 'OpenClaw Context State Engine',
  description: 'Redis-backed short-term context engine prototype for Scheme B lab',
  kind: 'context-engine',
  register(api) {
    const config = mergeConfig(api.pluginConfig ?? {});
    const manager = new RedisClientManager(config, api.logger);

    api.registerContextEngine('openclaw-context-state-engine', async () => {
      const client = await manager.getClient();
      return new RedisContextStateEngine({ client, logger: api.logger, config });
    });

    api.registerService({
      id: 'openclaw-context-state-engine',
      start: async () => {
        await manager.ping();
        api.logger.info?.(`context-state-engine: connected to ${config.redisUrl}`);
      },
      stop: async () => {
        await manager.dispose();
      },
    });
  },
};

export default plugin;
