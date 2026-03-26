import fs from 'node:fs/promises';
import { createClient } from 'redis';

const DEFAULT_CONFIG = {
  redisUrl: 'redis://127.0.0.1:26379/0',
  prefix: 'oc:scheme-b-lab',
  hotLimit: 8,
  assembleTail: 5,
  warmChars: 1200,
  contextTtlSeconds: 172800,
  sessionMetaTtlSeconds: 0,
  bootstrapFromTranscript: true,
  transcriptFallbackMode: 'tail-only',
  sessionMeta: { enabled: true },
};

function normalizeTranscriptFallbackMode(value) {
  return value === 'window' ? 'window' : 'tail-only';
}

function mergeConfig(input = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...input,
    transcriptFallbackMode: normalizeTranscriptFallbackMode(input.transcriptFallbackMode),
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

function selectTranscriptFallbackMessages(messages, config) {
  if (config.transcriptFallbackMode === 'window') {
    return uniqueBySignature(trimMessages(messages, config.hotLimit));
  }
  return uniqueBySignature(trimMessages(messages, config.assembleTail));
}

function collapseWhitespace(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function clipText(text, maxChars = 160) {
  const collapsed = collapseWhitespace(text);
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…';
}

function splitTextFragments(text) {
  return text
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[。！？.!?])\s+/))
    .map(collapseWhitespace)
    .filter(Boolean);
}

function pushUnique(list, value, limit = Infinity) {
  if (!value || list.includes(value) || list.length >= limit) return;
  list.push(value);
}

function extractTextEntries(messages) {
  return messages
    .map((msg) => ({
      role: msg?.role ?? 'unknown',
      text: normalizeText(msg?.content).trim(),
      id: typeof msg?.id === 'string' ? msg.id : undefined,
      toolName: msg?.tool_name ?? msg?.toolName ?? undefined,
    }))
    .filter((entry) => entry.text);
}

function extractArtifactRefs(messages, limit = 5) {
  const refs = [];
  const patterns = [
    /https?:\/\/[^\s)]+/g,
    /(?:\/root\/|~\/|\.\.\/|\.\/)[^\s'"`]+/g,
    /[A-Za-z0-9._/-]+\.(?:md|json|jsonl|png|jpg|jpeg|pdf|docx|txt)\b/g,
  ];

  for (const msg of messages.slice(-12)) {
    const text = normalizeText(msg?.content);
    if (!text) continue;
    for (const pattern of patterns) {
      for (const match of text.match(pattern) ?? []) {
        pushUnique(refs, match, limit);
      }
    }
  }

  return refs;
}

function extractOpenLoops(textEntries, fallbackGoal, limit = 4) {
  const loops = [];
  const actionablePattern = /(TODO|待办|后续|下一步|还要|需要|继续|开始|补|改|修|验证|接入|整理|归档|删除|迁移|处理|推进|做)/i;
  const donePattern = /(完成|已完成|成功|已改|已同步|已经|matched|bootstrapped|connected|loaded)/i;

  for (let i = textEntries.length - 1; i >= 0; i -= 1) {
    const entry = textEntries[i];
    for (const fragment of splitTextFragments(entry.text)) {
      const snippet = clipText(fragment, 120);
      if (actionablePattern.test(snippet) && !donePattern.test(snippet)) {
        pushUnique(loops, snippet, limit);
      }
    }
  }

  if (loops.length === 0 && fallbackGoal) {
    pushUnique(loops, `继续推进：${clipText(fallbackGoal, 100)}`, limit);
  }

  return loops;
}

function extractRecentToolConclusions(textEntries, limit = 4) {
  const conclusions = [];
  const conclusionPattern = /(已|已经|成功|完成|当前|结果|验证|确认|切到|挂到|改成|接到|证明|跑通|bootstrap|assemble|context engine|redis)/i;

  for (const entry of textEntries.slice(-8)) {
    const toolish = ['tool', 'system'].includes(entry.role) || Boolean(entry.toolName);
    if (entry.role === 'user' && !toolish) continue;
    for (const fragment of splitTextFragments(entry.text)) {
      const snippet = clipText(fragment, 120);
      if (toolish || conclusionPattern.test(snippet)) {
        pushUnique(conclusions, snippet, limit);
      }
    }
  }

  return conclusions;
}

function mergeStringLists(primary = [], secondary = [], limit = Infinity) {
  const merged = [];
  for (const value of [...primary, ...secondary]) {
    if (typeof value !== 'string') continue;
    pushUnique(merged, clipText(value, 160), limit);
  }
  return merged;
}

function sanitizeRecentTurns(turns = [], limit = 5) {
  return turns
    .filter((turn) => turn && typeof turn === 'object')
    .map((turn) => ({
      role: typeof turn.role === 'string' ? turn.role : 'unknown',
      text: clipText(String(turn.text ?? ''), 140),
    }))
    .filter((turn) => turn.text)
    .slice(0, limit);
}

function renderWarmSummary(state, warmChars) {
  let summary = [
    'Short-term Redis context snapshot:',
    state.goal ? `- Goal: ${state.goal}` : null,
    state.lastUserIntent ? `- Latest user intent: ${state.lastUserIntent}` : null,
    state.lastAssistantState ? `- Latest assistant state: ${state.lastAssistantState}` : null,
    state.openLoops?.length > 0 ? '- Open loops:\n' + state.openLoops.map((item) => `  - ${item}`).join('\n') : null,
    state.recentToolConclusions?.length > 0 ? '- Recent tool / system conclusions:\n' + state.recentToolConclusions.map((item) => `  - ${item}`).join('\n') : null,
    state.artifactRefs?.length > 0 ? '- Artifact refs:\n' + state.artifactRefs.map((item) => `  - ${item}`).join('\n') : null,
    state.recentTurns?.length > 0 ? '- Recent turns:\n' + state.recentTurns.map((turn) => `  ${turn.role}: ${turn.text}`).join('\n') : null,
  ]
    .filter(Boolean)
    .join('\n');

  if (summary.length > warmChars) {
    summary = summary.slice(0, Math.max(0, warmChars - 1)).trimEnd() + '…';
  }
  return summary;
}

function buildWarmState(messages, warmChars) {
  const textEntries = extractTextEntries(messages);
  const lastUserEntry = [...textEntries].reverse().find((msg) => msg.role === 'user');
  const lastAssistantEntry = [...textEntries].reverse().find((msg) => msg.role === 'assistant');
  const lastUserIntent = lastUserEntry ? clipText(lastUserEntry.text, 160) : '';
  const lastAssistantState = lastAssistantEntry ? clipText(lastAssistantEntry.text, 160) : '';
  const goal = lastUserIntent || lastAssistantState || 'Keep the current conversation moving with Redis-backed short-term context.';
  const openLoops = extractOpenLoops(textEntries.slice(-8), goal, 4);
  const recentToolConclusions = extractRecentToolConclusions(textEntries.slice(-8), 4);
  const artifactRefs = extractArtifactRefs(messages, 5);
  const recentTurns = textEntries.slice(-5).map((entry) => ({
    role: entry.role,
    text: clipText(entry.text, 140),
  }));

  const warmState = {
    goal,
    openLoops,
    recentToolConclusions,
    artifactRefs,
    lastUserIntent,
    lastAssistantState,
    recentTurns,
    updatedAt: new Date().toISOString(),
    recentRoles: messages.slice(-8).map((msg) => msg?.role).filter(Boolean),
  };

  return {
    ...warmState,
    summary: renderWarmSummary(warmState, warmChars),
  };
}

function mergeWarmState(previousState, currentState, warmChars) {
  const merged = {
    goal: currentState?.goal || previousState?.goal || 'Keep the current conversation moving with Redis-backed short-term context.',
    openLoops: mergeStringLists(currentState?.openLoops, previousState?.openLoops, 6),
    recentToolConclusions: mergeStringLists(currentState?.recentToolConclusions, previousState?.recentToolConclusions, 6),
    artifactRefs: mergeStringLists(currentState?.artifactRefs, previousState?.artifactRefs, 6),
    lastUserIntent: currentState?.lastUserIntent || previousState?.lastUserIntent || '',
    lastAssistantState: currentState?.lastAssistantState || previousState?.lastAssistantState || '',
    recentTurns: sanitizeRecentTurns((currentState?.recentTurns?.length ? currentState.recentTurns : previousState?.recentTurns) ?? [], 5),
    updatedAt: new Date().toISOString(),
    recentRoles: mergeStringLists(currentState?.recentRoles, previousState?.recentRoles, 8),
  };

  return {
    ...merged,
    summary: renderWarmSummary(merged, warmChars),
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

function safeJsonParse(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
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
      version: '0.0.5',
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

  async readState(sessionId, sessionKey) {
    const keys = this.keys(sessionKey, sessionId);
    const [storedHot, warmRaw, metaRaw] = await Promise.all([
      this.client.lRange(keys.hot, 0, -1),
      this.client.get(keys.warm),
      this.client.get(keys.meta),
    ]);
    return {
      keys,
      hotMessages: parseStoredMessages(storedHot),
      warmState: safeJsonParse(warmRaw),
      meta: safeJsonParse(metaRaw),
    };
  }

  async persistState({ sessionId, sessionKey, hotMessages, warmState, metaPatch }) {
    const { keys, meta } = await this.readState(sessionId, sessionKey);
    await this.client.del(keys.hot);
    if (hotMessages.length) {
      await this.client.rPush(keys.hot, hotMessages.map((msg) => JSON.stringify(msg)));
      await expireIfNeeded(this.client, keys.hot, this.config.contextTtlSeconds);
    }
    await setWithOptionalTtl(this.client, keys.warm, JSON.stringify(warmState), this.config.contextTtlSeconds);

    if (this.config.sessionMeta.enabled) {
      const nextMeta = {
        ...(meta ?? {}),
        sessionId,
        sessionKey,
        updatedAt: new Date().toISOString(),
        hotMessageCount: hotMessages.length,
        redisAuthoritative: true,
        sessionShellMode: true,
        sessionsJsonRole: 'discovery-shell',
        ...metaPatch,
      };
      await setWithOptionalTtl(this.client, keys.meta, JSON.stringify(nextMeta), this.config.sessionMetaTtlSeconds);
    }

    return { keys };
  }

  async writeState({ sessionId, sessionKey, messages, source, prePromptMessageCount, importedMessages, assembleSource }) {
    const hotMessages = trimMessages(uniqueBySignature(messages), this.config.hotLimit);
    const warmState = {
      ...buildWarmState(hotMessages, this.config.warmChars),
      prePromptMessageCount,
      hotMessageCount: hotMessages.length,
      sessionId,
      sessionKey,
      source,
      importedMessages,
      assembleSource,
    };

    await this.persistState({
      sessionId,
      sessionKey,
      hotMessages,
      warmState,
      metaPatch: {
        source,
        importedMessages,
        prePromptMessageCount,
        lastRedisWriteAt: new Date().toISOString(),
        lastAssembleSource: assembleSource,
      },
    });

    return { hotMessages, warmState };
  }

  async writeMeta(sessionId, sessionKey, patch) {
    if (!this.config.sessionMeta.enabled) return;
    const { keys, meta } = await this.readState(sessionId, sessionKey);
    const next = {
      ...(meta ?? {}),
      sessionId,
      sessionKey,
      updatedAt: new Date().toISOString(),
      ...patch,
    };
    await setWithOptionalTtl(this.client, keys.meta, JSON.stringify(next), this.config.sessionMetaTtlSeconds);
  }

  async bootstrap({ sessionId, sessionKey, sessionFile }) {
    const state = await this.readState(sessionId, sessionKey);
    const hasRedisContext = state.hotMessages.length > 0 || Boolean(state.warmState);

    if (state.meta?.sessionId && state.meta.sessionId !== sessionId) {
      await this.client.del([state.keys.hot, state.keys.warm, state.keys.meta]);
      await this.writeMeta(sessionId, sessionKey, {
        bootstrapStatus: 'session-id-changed-reset',
        bootstrapSource: 'none',
        redisAuthoritative: true,
        sessionShellMode: true,
        sessionsJsonRole: 'discovery-shell',
        previousSessionId: state.meta.sessionId,
        lastResetAt: new Date().toISOString(),
        lastResetReason: 'session-id-changed',
        compactionCount: 0,
      });
      return { bootstrapped: false, reason: 'session-id-changed-reset' };
    }

    if (hasRedisContext) {
      await this.writeMeta(sessionId, sessionKey, {
        bootstrapStatus: 'redis-state-exists',
        bootstrapSource: 'redis',
        redisAuthoritative: true,
        sessionShellMode: true,
        sessionsJsonRole: 'discovery-shell',
      });
      return { bootstrapped: false, reason: 'redis-state-exists' };
    }

    if (state.meta?.redisAuthoritative) {
      await this.writeMeta(sessionId, sessionKey, {
        bootstrapStatus: 'redis-authoritative-empty-state',
        bootstrapSource: state.meta.bootstrapSource ?? 'redis',
        redisAuthoritative: true,
        sessionShellMode: true,
        sessionsJsonRole: 'discovery-shell',
        lastRedisStateMissAt: new Date().toISOString(),
      });
      return { bootstrapped: false, reason: 'redis-authoritative-empty-state' };
    }

    if (!this.config.bootstrapFromTranscript) {
      await this.writeMeta(sessionId, sessionKey, {
        bootstrapStatus: 'bootstrap-disabled',
        bootstrapSource: 'none',
        redisAuthoritative: true,
        sessionShellMode: true,
        sessionsJsonRole: 'discovery-shell',
      });
      return { bootstrapped: false, reason: 'bootstrap-disabled' };
    }

    try {
      const messages = await readJsonLines(sessionFile);
      if (!messages.length) {
        await this.writeMeta(sessionId, sessionKey, {
          bootstrapStatus: 'empty-session-file',
          bootstrapSource: 'none',
          redisAuthoritative: true,
          sessionShellMode: true,
          sessionsJsonRole: 'discovery-shell',
        });
        return { bootstrapped: false, reason: 'empty-session-file' };
      }

      const { hotMessages } = await this.writeState({
        sessionId,
        sessionKey,
        messages,
        source: 'bootstrap-transcript',
        importedMessages: messages.length,
      });

      await this.writeMeta(sessionId, sessionKey, {
        bootstrapStatus: 'bootstrapped-from-transcript',
        bootstrapSource: 'transcript',
        redisAuthoritative: true,
        sessionShellMode: true,
        sessionsJsonRole: 'discovery-shell',
        transcriptBootstrapDoneAt: new Date().toISOString(),
        transcriptImportedMessages: messages.length,
      });

      return { bootstrapped: true, importedMessages: hotMessages.length };
    } catch (err) {
      await this.writeMeta(sessionId, sessionKey, {
        bootstrapStatus: 'bootstrap-error',
        bootstrapSource: 'none',
        redisAuthoritative: true,
        sessionShellMode: true,
        sessionsJsonRole: 'discovery-shell',
        bootstrapError: String(err),
      });
      return { bootstrapped: false, reason: `bootstrap-error:${String(err)}` };
    }
  }

  async ingest({ sessionId, sessionKey, message }) {
    await this.ingestBatch({ sessionId, sessionKey, messages: [message] });
    return { ingested: true };
  }

  async ingestBatch({ sessionId, sessionKey, messages }) {
    const state = await this.readState(sessionId, sessionKey);
    const merged = trimMessages(uniqueBySignature([...state.hotMessages, ...messages]), this.config.hotLimit);
    await this.writeState({
      sessionId,
      sessionKey,
      messages: merged,
      source: 'ingest-batch',
    });
    return { ingestedCount: messages.length };
  }

  async afterTurn({ sessionId, sessionKey, messages, prePromptMessageCount }) {
    await this.writeState({
      sessionId,
      sessionKey,
      messages,
      prePromptMessageCount,
      source: 'after-turn',
    });
  }

  async assemble({ sessionId, sessionKey, messages }) {
    const state = await this.readState(sessionId, sessionKey);
    const liveTail = trimMessages(messages, this.config.assembleTail);
    let assembledMessages;
    let source;

    if (state.hotMessages.length > 0) {
      assembledMessages = uniqueBySignature([...state.hotMessages, ...liveTail]);
      source = 'redis-hot';
    } else if (state.meta?.redisAuthoritative) {
      assembledMessages = uniqueBySignature(liveTail);
      source = state.warmState ? 'redis-warm+tail' : 'redis-tail-only';
    } else {
      assembledMessages = selectTranscriptFallbackMessages(messages, this.config);
      source = this.config.transcriptFallbackMode === 'window' ? 'transcript-fallback-window' : 'transcript-fallback-tail';
    }

    const systemPromptAddition = state.warmState?.summary || undefined;

    if (this.config.sessionMeta.enabled) {
      await this.writeMeta(sessionId, sessionKey, {
        lastAssembleSource: source,
        lastAssembleAt: new Date().toISOString(),
      });
    }

    this.logger?.debug?.(`context-state-engine assemble source=${source} sessionKey=${sessionKey ?? sessionId}`);

    return {
      messages: assembledMessages,
      estimatedTokens: estimateTokens(assembledMessages, systemPromptAddition ?? ''),
      systemPromptAddition,
    };
  }

  async compact({ sessionId, sessionKey, tokenBudget, currentTokenCount, force, compactionTarget, customInstructions }) {
    const state = await this.readState(sessionId, sessionKey);
    const compactKeepMessages = Math.max(1, Math.min(this.config.assembleTail, this.config.hotLimit));
    const hotBefore = state.hotMessages;
    const hasRedisState = hotBefore.length > 0 || Boolean(state.warmState);
    const tokensBefore = currentTokenCount ?? estimateTokens(hotBefore, state.warmState?.summary ?? '');

    if (!hasRedisState) {
      return {
        ok: true,
        compacted: false,
        reason: 'no-redis-context-state',
        result: {
          tokensBefore,
          tokensAfter: tokensBefore,
          details: { hotMessageCountBefore: 0, hotMessageCountAfter: 0 },
        },
      };
    }

    const compactedHotMessages = trimMessages(hotBefore, compactKeepMessages);
    const rebuiltWarm = buildWarmState(hotBefore.length > 0 ? hotBefore : [], this.config.warmChars);
    const mergedWarm = mergeWarmState(state.warmState, rebuiltWarm, this.config.warmChars);
    const warmState = {
      ...mergedWarm,
      sessionId,
      sessionKey,
      source: 'compact',
      compactionTarget: compactionTarget ?? 'budget',
      compactKeepMessages,
      lastCompactionInstructions: customInstructions ? clipText(String(customInstructions), 200) : undefined,
      hotMessageCountBefore: hotBefore.length,
      hotMessageCount: compactedHotMessages.length,
    };
    const tokensAfter = estimateTokens(compactedHotMessages, warmState.summary ?? '');
    const didTrimHot = compactedHotMessages.length < hotBefore.length;
    const shouldCompact = force === true || didTrimHot || (typeof tokenBudget === 'number' && tokenBudget > 0 && tokensBefore > tokenBudget);

    if (!shouldCompact) {
      return {
        ok: true,
        compacted: false,
        reason: 'below-threshold',
        result: {
          summary: warmState.summary,
          tokensBefore,
          tokensAfter,
          details: {
            hotMessageCountBefore: hotBefore.length,
            hotMessageCountAfter: compactedHotMessages.length,
            compactKeepMessages,
          },
        },
      };
    }

    await this.persistState({
      sessionId,
      sessionKey,
      hotMessages: compactedHotMessages,
      warmState,
      metaPatch: {
        source: 'compact',
        lastRedisWriteAt: new Date().toISOString(),
        lastCompactionAt: new Date().toISOString(),
        lastCompactionReason: didTrimHot ? 'trim-hot-window' : 'refresh-warm-state',
        lastCompactionTarget: compactionTarget ?? 'budget',
        lastCompactionInstructions: customInstructions ? clipText(String(customInstructions), 200) : undefined,
        lastCompactionTokensBefore: tokensBefore,
        lastCompactionTokensAfter: tokensAfter,
        compactionCount: (state.meta?.compactionCount ?? 0) + 1,
      },
    });

    return {
      ok: true,
      compacted: true,
      reason: didTrimHot ? 'trimmed-redis-hot-window' : 'refreshed-redis-warm-state',
      result: {
        summary: warmState.summary,
        tokensBefore,
        tokensAfter,
        details: {
          hotMessageCountBefore: hotBefore.length,
          hotMessageCountAfter: compactedHotMessages.length,
          compactKeepMessages,
          openLoops: warmState.openLoops,
          artifactRefs: warmState.artifactRefs,
          recentToolConclusions: warmState.recentToolConclusions,
        },
      },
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
