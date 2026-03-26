# Redis 作为 OpenClaw session 存储：插件 / 扩展 / 第三方实现调研

调研时间：2026-03-25 UTC

## 先给硬结论

**结论：截至当前本机已安装 OpenClaw（`2026.3.13`）与公开可见资料，我没有找到一个现成、可验证的插件/扩展/第三方实现，能够把 OpenClaw 的短期 session 直接改成“写 Redis、读也从 Redis 读”的 authoritative session backend。**

目前能确认的只有三类相近物：

1. **OpenClaw 原生 on-disk session store**（`sessions.json` + `*.jsonl`）
2. **Redis long-term memory / vector memory 插件**（不是 session backend）
3. **带 Redis 的部署模板**（README 里可能写“Redis session store”，但代码证据不足；未看到实际 session adapter / backend 实现）

**最接近的可用替代**：
- **sidecar / mirror / restore** 路线
- 也就是 OpenClaw 继续写本地 `sessions.json`，旁路工具把它同步到 Redis，需要时再从 Redis 拉回恢复
- 这条路线能实现“Redis 有一份可恢复副本”，但**不是 authoritative backend**，也**不是多实例共享写同一会话**

---

## 本地（已安装 OpenClaw）证据

### 1) OpenClaw 官方配置文档仍把 session store 定义为磁盘文件

- 证据：`/usr/local/lib/node_modules/openclaw/docs/gateway/configuration-reference.md:1483`
- 原文：

```md
store: "~/.openclaw/agents/{agentId}/sessions/sessions.json"
```

### 2) 官方 session 文档明确写的是 on-disk `sessions.json`

- 证据：`/usr/local/lib/node_modules/openclaw/docs/reference/session-management-compaction.md:44-61`
- 关键内容：

```md
1. Session store (`sessions.json`)
...
## On-disk locations
- Store: `~/.openclaw/agents/<agentId>/sessions/sessions.json`
- Transcripts: `~/.openclaw/agents/<agentId>/sessions/<sessionId>.jsonl`
```

### 3) FAQ 也把 session metadata 位置写死在本地状态目录

- 证据：`/usr/local/lib/node_modules/openclaw/docs/help/faq.md:1348-1350`
- 关键内容：

```md
$OPENCLAW_STATE_DIR/agents/<agentId>/sessions/
$OPENCLAW_STATE_DIR/agents/<agentId>/sessions/sessions.json
```

### 4) 运行时代码直接对 `storePath` 做本地文件读写和文件锁

- 证据：`/usr/local/lib/node_modules/openclaw/dist/reply-Bm8VrLQh.js`
- 关键行：
  - `30184-30232`：`loadSessionStore(storePath)` 里直接 `fs.readFileSync(storePath, "utf-8")`
  - `30258-30414`：`saveSessionStoreUnlocked/saveSessionStore/updateSessionStore` 直接 JSON 序列化并写磁盘
  - `30510-30531`：`withSessionStoreLock(storePath, ...)` 对同一个 `storePath` 做锁

这说明当前运行时代码路径是：

- 读：`fs.readFileSync(sessions.json)`
- 改：内存对象 mutate
- 写：原子写回 `sessions.json`
- 并发控制：文件锁 / 队列

不是 Redis backend 形态。

### 5) 插件槽位里没有 “session backend” 这一类

- 证据 1：`/usr/local/lib/node_modules/openclaw/dist/plugin-sdk/config/types.plugins.d.ts:9-14`
- 证据 2：`/usr/local/lib/node_modules/openclaw/docs/tools/plugin.md:571-577`
- 关键内容：

```ts
export type PluginSlotsConfig = {
  memory?: string;
  contextEngine?: string;
};
```

```md
Supported exclusive slots:
- `memory`
- `contextEngine`
```

也就是说，当前官方插件系统里能明确切换的 slot 只有：
- `memory`
- `contextEngine`

**没有 session store / storage backend slot。**

### 6) 本机已安装扩展目录里也没有 Redis session backend

- 证据：`/usr/local/lib/node_modules/openclaw/extensions`
- 实际看到的相关项只有：
  - `memory-core`
  - `memory-lancedb`
- 没有任何名字接近：
  - `redis-session`
  - `session-redis`
  - `storage-redis`
  - `session-backend-redis`

### 7) 本机 OpenClaw 包本身也没有直接声明 Redis 客户端依赖

- 证据：检查 `/usr/local/lib/node_modules/openclaw/package.json` 的 dependencies / optionalDependencies / devDependencies
- 未发现直接依赖：
  - `redis`
  - `ioredis`
  - `@redis/*`

这条证据本身不是决定性的，但和 docs / dist / 插件槽位一起看，进一步支持“当前没有原生 Redis session backend”。

---

## 公开结果逐项分类

### 1) openclaw-redis-agent-memory

- 名称：`openclaw-redis-agent-memory`
- 类型：**memory plugin**
- 是否真的满足“session 写 Redis、读也从 Redis 读”：**否**
- 证据链接/证据描述：
  - GitHub: https://github.com/redis-developer/openclaw-redis-agent-memory
  - README 明确写的是：
    - `Long-term memory plugin for OpenClaw using Redis vector search`
    - 提供 `memory_recall` / `memory_store` / `memory_forget`
  - `openclaw.plugin.json` 里明确：`"kind": "memory"`
- 结论：**不可用（它是长期记忆/向量检索插件，不是 session backend）**

### 2) openclaw-deploy

- 名称：`openclaw-deploy`
- 类型：**不相关**（更准确说是部署模板，不是 session backend 插件）
- 是否真的满足“session 写 Redis、读也从 Redis 读”：**未证实；从代码看大概率不满足**
- 证据链接/证据描述：
  - GitHub: https://github.com/eratchev/openclaw-deploy
  - README 写了 `Redis session store`
  - 但仓库公开文件树里看不到独立的 session adapter / Redis backend 实现；主要是：
    - `docker-compose.yml`
    - `entrypoint.sh`
    - 一些 proxy / hardening / backup / docs 文件
  - `entrypoint.sh` 只是在首次启动时调用 `openclaw config set ...` 配基础配置，没有写出任何 Redis session backend 配置
  - 本机 OpenClaw 官方代码仍是 `sessions.json` 文件读写模型
- 结论：**只是相近方案 / 宣称存在，但没有找到可验证实现，不能当成可用 backend 结论**

### 3) openclaw_coolify

- 名称：`openclaw_coolify`
- 类型：**不相关**（部署模板）
- 是否真的满足“session 写 Redis、读也从 Redis 读”：**否 / 至少没有证据支持**
- 证据链接/证据描述：
  - GitHub: https://github.com/melsykin/openclaw_coolify
  - `docker-compose.yml` 里确实有 Redis 服务，并给 OpenClaw 容器注入了 `REDIS_URL=redis://redis:6379`
  - 但 `entrypoint.sh` 生成的 OpenClaw 配置只涉及：
    - `gateway`
    - `web`
    - `agents.defaults`
    - `channels.*`
    - `session.reset.*`
  - **没有任何 session store backend / storage backend 的 Redis 配置写入**
  - 结合本机 OpenClaw 代码：官方 runtime 并不会因为有 `REDIS_URL` 就自动把 session store 切到 Redis
- 结论：**不可用（带 Redis 容器 ≠ OpenClaw session backend 在 Redis）**

---

## 反向证据：为什么我认为“现成 authoritative Redis session backend”目前不存在

### A. 官方 docs / dist 全部指向本地文件 session store

可同时从三层看到一致结论：
- 配置文档：`session.store` 默认是 `sessions.json` 文件路径
- session 文档：明确写 `sessions.json` / `*.jsonl` 是会话元数据和转录
- dist 代码：实际就是 `fs.readFileSync` + JSON + 原子写回 + 文件锁

### B. 官方插件系统没有 session backend 插槽

如果真有“把 session backend 换成 Redis”的正式插件路线，最自然的形态会是：
- 有 `session` / `storage` slot
- 或至少有明确的 provider/backend 抽象

但当前已安装 SDK 类型定义里只有：
- `memory`
- `contextEngine`

### C. 搜索到的 Redis 相关公开插件，落点都在 long-term memory，不在 session store

最清晰的例子就是：
- `openclaw-redis-agent-memory`
- 它的 `kind` 就是 `memory`
- 提供的是 recall/store/forget，而不是 session read/write backend

### D. GitHub / web 搜索能找到“带 Redis 的部署模板”，但找不到可验证的 Redis session adapter/backend

也就是说目前公开生态里更常见的是：
- “部署里顺手放了个 Redis”
- “用 Redis 做 memory / cache / side service”

而不是：
- “OpenClaw session authoritative store = Redis”

---

## 最接近的替代是什么

**最接近、也最现实的替代：sidecar / mirror / restore。**

定义上它属于：
- **sidecar / mirror / sync 工具**
- **不是原生 backend**

能力边界：
- 可以把本地 `sessions.json` / 相关 session 数据同步到 Redis
- 可以在本地丢失后从 Redis 拉回恢复
- 可以做 `push / pull / verify / watch`

但不能宣称：
- OpenClaw 直接把 session authoritative 地写到 Redis
- OpenClaw 每次读 session 都是从 Redis 读
- 多实例安全共享同一份 Redis session store

---

## 最终结论（给父会话直接引用）

1. **有没有现成插件能直接把 OpenClaw session 放进 Redis？**
   - **没有找到。**
   - 至少在当前本机 OpenClaw 版本（`2026.3.13`）和公开可见生态里，**没有找到可验证、可直接使用的 authoritative Redis session backend**。

2. **公开生态里最像的是什么？**
   - **`openclaw-redis-agent-memory`**：但它是 **长期记忆 / vector memory 插件**，不是 session backend。
   - **`openclaw-deploy` / `openclaw_coolify`**：是 **部署模板**，虽然会拉 Redis 或声称 Redis session store，但没有找到足够代码证据证明它们真的把 OpenClaw session authoritative 地放到 Redis。

3. **最接近的替代方案是什么？**
   - **sidecar mirror / restore**。
   - 也就是：OpenClaw 继续写本地 `sessions.json`，旁路工具同步到 Redis，并在需要时恢复回来。
   - 这是目前最接近“Redis 作为 session 存储”的可实施方案，但**严格来说不是原生 Redis session backend**。
