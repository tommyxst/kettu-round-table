# 圆桌讨论室 — 前后端通信协议（方案 1 定稿）

> 本文档是后端脚本（`src/main/*.js` → `sh.kettu/main.js`）与前端自定义页面（`sh.kettu/ui/*`）之间唯一的数据契约。
> 收卷方式已确定为**方案 1**：插件通过 `sessions.content` 直接读取**本插件自建的圆桌席位会话**回复，并支持非盲答阶段实时流式输出（仅推 `reply` 正文，不推思考过程与工具日志）。

---

## 一、前端发往脚本的指令（`kettu.postMessage`）

| `type` | 参数字段 | 行为说明 |
|---|---|---|
| `ui:init` | `{}` | 页面打开后首次握手，脚本返回 `catalog`、`index`，若存在活跃房间或历史房间则顺便返回首房 `room` |
| `catalog:refresh` | `{}` | 刷新可用 Agent、模型、思考档位、项目列表、角色列表与配额上限 |
| `room:open` | `{ roomId: string }` | 打开指定圆桌，返回该房间的 `room` 状态 |
| `body:load` | `{ bodyId: string }` | 按需读取某条回复正文或总结正文（若对应席位仍处于盲答隐藏期，拒绝返回） |
| `room:create` | `{ title, mode, toolPolicy, projectKey?, brief, seats, maxRounds?, startImmediately? }` | 创建新圆桌（2–4 个席位）；若 `startImmediately` 为 true，创建后直接发起第 1 轮 |
| `brief:update` | `{ roomId, brief: { topic, goals?, constraints?, evidence? } }` | 更新议题材料，版本号 +1，仅对下一轮生效 |
| `round:start` | `{ roomId, kind: 'discuss' \| 'blind_r1' \| 'cross_exam', targetSeatIds?, userPrompt?, blind?, anonymize?, interruptRunning? }` | 发起新一轮讨论、首轮盲答或匿名交叉质疑 |
| `round:reveal` | `{ roomId, roundNo }` | 提前亮牌：停止仍在运行的席位，立刻公开已回复席位的内容 |
| `exec:stop` | `{ roomId, roundNo, execId? }` | 停止正在运行的主轮次或正在运行的总结任务 |
| `round:synthesize` | `{ roomId, roundNo, chairSeatId }` | 指定房内一位空闲席位，基于已亮牌轮次生成五段式总结 |
| `seat:focus` | `{ roomId, seatId }` | 点击跳转查看该席位的原始会话（`ui.focusSession`） |
| `seat:retry` | `{ roomId, roundNo, seatId }` | 对某位失败或被取消的席位重新发起本轮回答 |
| `seat:unbind` | `{ roomId, seatId }` | 解除该席位与旧会话的绑定（保留原会话，释放拦截钩子） |
| `seat:toggle_mute` | `{ roomId, seatId, muted: boolean }` | 静音或恢复某席位（仅影响后续轮次） |
| `room:archive` | `{ roomId, archiveSessions: boolean }` | 归档房间；勾选时同时归档本插件创建的席位会话 |
| `room:delete` | `{ roomId }` | 删除已归档/空闲的圆桌记录 |

### `room:create` 细项

- `mode`: `'discussion'`（自由讨论）| `'review'`（严肃评审）
- `toolPolicy`: `'brief_only'`（仅看题面，禁工具）| `'scoped_review'`（受限查证，仅允许在绑定项目内读文件和搜索）
- `brief`: `{ topic: string, goals?: string, constraints?: string, evidence?: Array<{ id?: string, label: string, content: string }> }`
- `seats`: 2–4 项，每项 `{ label: string, agent: string, model?: string, effort?: string, role?: string, personaPrompt?: string }`

---

## 二、脚本推往前端的消息（`ui.postMessage`）

### 1. `type: 'catalog'`

```json
{
  "type": "catalog",
  "agents": [
    {
      "id": "codex",
      "name": "Codex",
      "harness": "codex",
      "harnessName": "Codex",
      "isDefault": false,
      "state": "ready",
      "modes": ["read-only", "workspace-write", "agent", "agent-full-access"],
      "models": [
        { "id": "gpt-6.3-astra", "label": "gpt-6.3-astra", "efforts": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] }
      ],
      "limitsSummary": "5小时余 91% · 每周余 97%"
    }
  ],
  "projects": [
    { "projectKey": "your-project", "projectName": "your-project", "projectPath": "/path/to/your-project" }
  ],
  "roles": [
    { "name": "code-reviewer", "title": "代码审查员" }
  ],
  "limits": { "atOnce": null, "perDay": null, "working": 0, "startedToday": 0, "widestMode": "default" }
}
```

### 2. `type: 'index'`

```json
{
  "type": "index",
  "activeRoomId": "room_abc",
  "rooms": [
    {
      "id": "room_abc",
      "title": "缓存架构评审",
      "mode": "review",
      "toolPolicy": "scoped_review",
      "projectName": "kettu-round-table",
      "status": "running",
      "currentRound": 1,
      "seatCount": 3,
      "attentionCount": 0,
      "updatedAt": 1798630000000,
      "archived": false
    }
  ]
}
```

### 3. `type: 'room'`

- `open?: boolean`：主动打开、初始化或新建房间时为 `true`，后台状态广播时为 `false`（前端若当前正在查看其他房间，收到 `open: false` 时不切换当前画面）。

```json
{
  "type": "room",
  "open": true,
  "room": {
    "id": "room_abc",
    "title": "缓存架构评审",
    "mode": "review",
    "toolPolicy": "scoped_review",
    "projectKey": "your-project",
    "projectName": "your-project",
    "projectPath": "/path/to/your-project",
    "archived": false,
    "maxRounds": 4,
    "lastRoundNo": 1,
    "createdAt": 1798630000000,
    "updatedAt": 1798630000000,
    "brief": {
      "version": 1,
      "topic": "...",
      "goals": "...",
      "constraints": "...",
      "evidence": [{ "id": "E01", "label": "架构说明", "content": "..." }]
    },
    "seats": [
      {
        "seatId": "s1",
        "label": "Codex 评审",
        "agent": "codex",
        "model": "gpt-6.3-astra",
        "effort": "high",
        "role": null,
        "personaPrompt": "重点挑架构风险和边界条件",
        "sessionId": "uuid-or-null",
        "guardLabel": "只读模式 + 路径拦截",
        "muted": false
      }
    ],
    "totals": { "inputTokens": 1200, "outputTokens": 450, "estUsd": null, "partialCost": true }
  },
  "rounds": [
    {
      "roundNo": 1,
      "kind": "blind_r1",
      "blind": true,
      "anonymized": false,
      "userPrompt": null,
      "briefVersion": 1,
      "createdAt": 1798630000000,
      "settledOutcome": null,
      "seats": [
        {
          "seatId": "s1",
          "displayLabel": "Codex 评审",
          "sessionStatus": "busy",
          "doing": "read",
          "replyStatus": "pending",
          "visibility": "hidden",
          "bodyId": null,
          "summary": null,
          "stance": null,
          "bodyPreview": null,
          "bodyChars": 0,
          "error": null,
          "durationMs": null
        }
      ],
      "synthesis": null
    }
  ]
}
```

### 4. `type: 'seat:activity'`

轻量状态更新（由 `session.activityChanged` 节流推送）：
`{ type: 'seat:activity', roomId, roundNo, seatId, execId: string | null, sessionStatus, doing, waiting }`

### 5. `type: 'seat:stream'`

实时流式回复增量（**仅在非盲答公开轮或总结阶段推送，盲答期严禁推送**；只含 `reply` 正文，不含思考或工具输出）：
`{ type: 'seat:stream', roomId, roundNo, seatId, execId: string | null, text: string, replace: boolean }`

### 6. `type: 'body'`

响应 `body:load`：
`{ type: 'body', bodyId: string, text: string, summary?: string, stance?: string }`

### 7. `type: 'toast'`

操作反馈：
`{ type: 'toast', tone: 'info' | 'success' | 'warning' | 'danger', text: string }`

---

## 三、开发约束（前后端共同遵守）

1. **所有界面文案和文档必须通俗易懂**，禁止使用黑话或生造词。
2. **盲答隔离**：盲答轮（`visibility === 'hidden'`）严禁推送 `seat:stream`，且 `room` 里隐藏 `bodyId`、`summary`、`stance`、`bodyPreview`，`body:load` 同步拦截未亮牌的 `bodyId`。
3. **只读自建会话**：后端每次调用 `sessions.read` / `sessions.stop` / `sessions.archive` / `sessions.send` 以及处理 `session.output` / 拦截钩子时，必须确认 `sessionId` 在本插件自建席位登记表内，绝不触碰用户其他会话。
4. **界面遵循 Kettu 设计范式**：仅用 Kettu 注入的 CSS 变量，严禁把模型输出或用户输入塞进 `innerHTML`（全部用纯 DOM + `textContent` 安全渲染 Markdown）。
