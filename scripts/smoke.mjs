import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createClient } from 'redis';
import { RedisContextStateEngine } from '../index.js';

const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:26379/0';
const prefix = process.env.PREFIX ?? 'oc:scheme-b-lab:test';

const client = createClient({ url: redisUrl });
client.on('error', (err) => console.error('[smoke] redis error', err));
await client.connect();

const sessionId = 'smoke-session';
const sessionKey = 'agent:larkbot1:smoke';
const shellSessionId = 'shell-session';
const shellSessionKey = 'agent:larkbot1:shell';
const keyBase = `${prefix}:`;
const existing = await client.keys(`${keyBase}*`);
if (existing.length) await client.del(existing);

const engine = new RedisContextStateEngine({
  client,
  logger: console,
  config: {
    redisUrl,
    prefix,
    hotLimit: 6,
    assembleTail: 5,
    warmChars: 800,
    contextTtlSeconds: 3600,
    sessionMetaTtlSeconds: 0,
    bootstrapFromTranscript: true,
    transcriptFallbackMode: 'tail-only',
    sessionMeta: { enabled: true },
  },
});

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-context-engine-'));
const transcriptPath = path.join(tmpDir, 'session.jsonl');
const transcriptMessages = [
  { role: 'user', content: '我们讨论 Context Engine 代替短期 session。', id: 'u1' },
  { role: 'assistant', content: '短期上下文应该放 Redis hot/warm state。', id: 'a1' },
  { role: 'user', content: '继续推进实验网关的原型。', id: 'u2' }
];
await fs.writeFile(transcriptPath, transcriptMessages.map((msg) => JSON.stringify(msg)).join('\n') + '\n', 'utf8');

const bootstrap = await engine.bootstrap({
  sessionId,
  sessionKey,
  sessionFile: transcriptPath,
});

const assembledAfterBootstrap = await engine.assemble({
  sessionId,
  sessionKey,
  messages: [{ role: 'user', content: '继续推进实验网关的原型。', id: 'u2' }],
  tokenBudget: 4000,
});

const restartClient = createClient({ url: redisUrl });
restartClient.on('error', (err) => console.error('[smoke:restart] redis error', err));
await restartClient.connect();
const restartedEngine = new RedisContextStateEngine({
  client: restartClient,
  logger: console,
  config: {
    redisUrl,
    prefix,
    hotLimit: 6,
    assembleTail: 5,
    warmChars: 800,
    contextTtlSeconds: 3600,
    sessionMetaTtlSeconds: 0,
    bootstrapFromTranscript: true,
    transcriptFallbackMode: 'tail-only',
    sessionMeta: { enabled: true },
  },
});
const assembledAfterRestart = await restartedEngine.assemble({
  sessionId,
  sessionKey,
  messages: [{ role: 'user', content: 'gateway 重启后继续。', id: 'u2r' }],
  tokenBudget: 4000,
});
if (assembledAfterRestart.messages.length !== 4) {
  throw new Error(`expected restart assemble to retain redis hot state, got ${assembledAfterRestart.messages.length}`);
}
await restartedEngine.dispose();
await restartClient.quit();

const hotKey = `${prefix}:ctx:${sessionKey}:hot`;
const warmKey = `${prefix}:ctx:${sessionKey}:warm`;
const warmStateAfterBootstrap = JSON.parse(await client.get(warmKey));
for (const requiredField of ['goal', 'summary', 'openLoops', 'recentToolConclusions', 'artifactRefs', 'lastUserIntent']) {
  if (!(requiredField in warmStateAfterBootstrap)) {
    throw new Error(`missing warm state field: ${requiredField}`);
  }
}

await fs.rm(transcriptPath, { force: true });

const assembledAfterTranscriptDelete = await engine.assemble({
  sessionId,
  sessionKey,
  messages: [{ role: 'user', content: '删掉 transcript 后继续。', id: 'u4' }],
  tokenBudget: 4000,
});
if (assembledAfterTranscriptDelete.messages.length < 4) {
  throw new Error(`expected transcript deletion path to continue from Redis context, got ${assembledAfterTranscriptDelete.messages.length}`);
}

await client.del([hotKey, warmKey]);

const assembledAfterStateExpiry = await engine.assemble({
  sessionId,
  sessionKey,
  messages: [{ role: 'user', content: '新的当轮输入。', id: 'u3' }],
  tokenBudget: 4000,
});

const shellEngine = new RedisContextStateEngine({
  client,
  logger: console,
  config: {
    redisUrl,
    prefix,
    hotLimit: 8,
    assembleTail: 5,
    warmChars: 800,
    contextTtlSeconds: 3600,
    sessionMetaTtlSeconds: 0,
    bootstrapFromTranscript: false,
    transcriptFallbackMode: 'tail-only',
    sessionMeta: { enabled: true },
  },
});

const shellBootstrap = await shellEngine.bootstrap({
  sessionId: shellSessionId,
  sessionKey: shellSessionKey,
  sessionFile: transcriptPath,
});

const longPipelineMessages = [
  { role: 'user', content: '历史 turn 1', id: 'h1' },
  { role: 'assistant', content: '历史 turn 2', id: 'h2' },
  { role: 'user', content: '历史 turn 3', id: 'h3' },
  { role: 'assistant', content: '历史 turn 4', id: 'h4' },
  { role: 'user', content: '当前 turn A', id: 'c1' },
  { role: 'assistant', content: '当前 turn B', id: 'c2' }
];

const assembledShellMode = await shellEngine.assemble({
  sessionId: shellSessionId,
  sessionKey: shellSessionKey,
  messages: longPipelineMessages,
  tokenBudget: 4000,
});

await shellEngine.afterTurn({
  sessionId: shellSessionId,
  sessionKey: shellSessionKey,
  sessionFile: transcriptPath,
  messages: longPipelineMessages,
  prePromptMessageCount: 0,
  tokenBudget: 4000,
});

const compactResult = await shellEngine.compact({
  sessionId: shellSessionId,
  sessionKey: shellSessionKey,
  sessionFile: transcriptPath,
  force: true,
  currentTokenCount: 999,
  tokenBudget: 400,
  compactionTarget: 'budget',
  customInstructions: 'Keep open loops and recent conclusions in warm state.',
});

const compactedShellHot = (await client.lRange(`${prefix}:ctx:${shellSessionKey}:hot`, 0, -1)).map((item) => JSON.parse(item));
const compactedShellWarm = JSON.parse(await client.get(`${prefix}:ctx:${shellSessionKey}:warm`));
const shellMeta = JSON.parse(await client.get(`${prefix}:session:${shellSessionKey}:meta`));

if (compactedShellHot.length !== 5) {
  throw new Error(`expected compacted shell hot window to be 5, got ${compactedShellHot.length}`);
}
if (!Array.isArray(compactedShellWarm.openLoops)) {
  throw new Error('expected compacted warm state to keep openLoops');
}

const resetSessionId = 'shell-session-2';
const resetBootstrap = await shellEngine.bootstrap({
  sessionId: resetSessionId,
  sessionKey: shellSessionKey,
  sessionFile: transcriptPath,
});
const resetAssembled = await shellEngine.assemble({
  sessionId: resetSessionId,
  sessionKey: shellSessionKey,
  messages: [{ role: 'user', content: 'reset 后新会话。', id: 'r1' }],
  tokenBudget: 4000,
});
const shellMetaAfterReset = JSON.parse(await client.get(`${prefix}:session:${shellSessionKey}:meta`));

if (resetBootstrap.reason !== 'session-id-changed-reset') {
  throw new Error(`expected reset bootstrap reason session-id-changed-reset, got ${resetBootstrap.reason}`);
}
if (resetAssembled.messages.length !== 1) {
  throw new Error(`expected reset assemble to only keep live tail, got ${resetAssembled.messages.length}`);
}

console.log(JSON.stringify({
  bootstrap,
  warmStateAfterBootstrap: {
    goal: warmStateAfterBootstrap.goal,
    summary: warmStateAfterBootstrap.summary,
    openLoops: warmStateAfterBootstrap.openLoops,
    recentToolConclusions: warmStateAfterBootstrap.recentToolConclusions,
    artifactRefs: warmStateAfterBootstrap.artifactRefs,
    lastUserIntent: warmStateAfterBootstrap.lastUserIntent,
    lastAssistantState: warmStateAfterBootstrap.lastAssistantState,
  },
  assembledAfterBootstrap: {
    estimatedTokens: assembledAfterBootstrap.estimatedTokens,
    messageCount: assembledAfterBootstrap.messages.length,
    systemPromptAddition: assembledAfterBootstrap.systemPromptAddition,
    messages: assembledAfterBootstrap.messages,
  },
  assembledAfterRestart: {
    estimatedTokens: assembledAfterRestart.estimatedTokens,
    messageCount: assembledAfterRestart.messages.length,
    systemPromptAddition: assembledAfterRestart.systemPromptAddition,
    messages: assembledAfterRestart.messages,
  },
  assembledAfterTranscriptDelete: {
    estimatedTokens: assembledAfterTranscriptDelete.estimatedTokens,
    messageCount: assembledAfterTranscriptDelete.messages.length,
    systemPromptAddition: assembledAfterTranscriptDelete.systemPromptAddition,
    messages: assembledAfterTranscriptDelete.messages,
  },
  assembledAfterStateExpiry: {
    estimatedTokens: assembledAfterStateExpiry.estimatedTokens,
    messageCount: assembledAfterStateExpiry.messages.length,
    systemPromptAddition: assembledAfterStateExpiry.systemPromptAddition,
    messages: assembledAfterStateExpiry.messages,
  },
  shellBootstrap,
  compactResult,
  compactedShellHot: compactedShellHot.map((msg) => ({ role: msg.role, id: msg.id, content: msg.content })),
  compactedShellWarm: {
    goal: compactedShellWarm.goal,
    openLoops: compactedShellWarm.openLoops,
    recentToolConclusions: compactedShellWarm.recentToolConclusions,
    artifactRefs: compactedShellWarm.artifactRefs,
    hotMessageCount: compactedShellWarm.hotMessageCount,
    compactKeepMessages: compactedShellWarm.compactKeepMessages,
    summary: compactedShellWarm.summary,
  },
  shellMeta,
  resetBootstrap,
  shellMetaAfterReset,
  resetAssembled: {
    estimatedTokens: resetAssembled.estimatedTokens,
    messageCount: resetAssembled.messages.length,
    systemPromptAddition: resetAssembled.systemPromptAddition,
    messages: resetAssembled.messages,
  },
  assembledShellMode: {
    estimatedTokens: assembledShellMode.estimatedTokens,
    messageCount: assembledShellMode.messages.length,
    systemPromptAddition: assembledShellMode.systemPromptAddition,
    messages: assembledShellMode.messages,
  },
}, null, 2));

await engine.dispose();
await shellEngine.dispose();
await client.quit();
await fs.rm(tmpDir, { recursive: true, force: true });
