import { createClient } from 'redis';
import { RedisContextStateEngine } from '../index.js';

const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:26379/0';
const prefix = process.env.PREFIX ?? 'oc:scheme-b-lab:test';

const client = createClient({ url: redisUrl });
client.on('error', (err) => console.error('[smoke] redis error', err));
await client.connect();

const engine = new RedisContextStateEngine({
  client,
  logger: console,
  config: {
    redisUrl,
    prefix,
    hotLimit: 6,
    assembleTail: 2,
    warmChars: 800,
    contextTtlSeconds: 3600,
    bootstrapFromTranscript: false,
    sessionMeta: { enabled: true },
  },
});

const sessionId = 'smoke-session';
const sessionKey = 'agent:larkbot1:smoke';

await engine.afterTurn({
  sessionId,
  sessionKey,
  sessionFile: '/tmp/does-not-matter.jsonl',
  prePromptMessageCount: 0,
  messages: [
    { role: 'user', content: '我们讨论 Context Engine 代替短期 session。', id: 'u1' },
    { role: 'assistant', content: '短期上下文应该放 Redis hot/warm state。', id: 'a1' },
    { role: 'user', content: '继续推进实验网关的原型。', id: 'u2' }
  ]
});

const assembled = await engine.assemble({
  sessionId,
  sessionKey,
  messages: [{ role: 'user', content: '继续推进实验网关的原型。', id: 'u2' }],
  tokenBudget: 4000,
});

console.log(JSON.stringify({
  estimatedTokens: assembled.estimatedTokens,
  messageCount: assembled.messages.length,
  systemPromptAddition: assembled.systemPromptAddition,
  messages: assembled.messages,
}, null, 2));

await engine.dispose();
await client.quit();
