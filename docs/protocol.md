# 圆桌讨论室 — 前后端通信协议（方案 1 定稿）

> 本文档是后端脚本（`src/main/*.js` → `sh.kettu/main.js`）与前端自定义页面（`sh.kettu/ui/*`）之间唯一的数据契约。
> 收卷方式已确定为**方案 1**：插件通过 `sessions.content` 持续按 `entry` 累积**本插件自建席位会话**的 `session.output`（仅 `kind === 'reply'`）作为正常 `session.turnEnded` 路径下的正式发言正文，避免把工具调用日志和思考过程混入正文（盲答期仅在内存缓冲、严禁推送 `seat:stream`；未公开或异常终止的盲答席位会持久化标记 `taintedSessionId`，即使 `turnEnded` 排空、插件重启或旧版快照升级，后续公开轮也必须轮换全新会话，配额不足时直接拒绝派发）；仅在进程重启恢复、巡检补收、未完整追踪或流式分片截断时回退到 `sessions.read` 并剥离工具块与宿主提示行。

---

## 一、前端发往脚本的指令（`kettu.postMessage`）

| `type` | 参数字段 | 行为说明 |
|---|---|---|
| `ui:init` | `{}` | 页面打开后首次握手，脚本返回 `catalog`、`index`，若存在活跃房间或历史房间则顺便返回首房 `room` |
| `catalog:refresh` | `{}` | 刷新可用 Agent、模型、思考档位、项目列表、角色列表与配额上限 |
| `room:open` | `{ roomId: string }` | 打开指定圆桌，返回该房间的 `room` 状态 |
| `body:load` | `{ bodyId: string }` | 按需读取某条回复正文或总结正文（若对应席位仍处于盲答隐藏期，拒绝返回） |
| `room:create` | `{ title, mode, toolPolicy, projectKey?, workspaceMode?, requestId?, projectName?, brief, seats, maxRounds?, startImmediately? }` | 创建新圆桌（2–4 个席位）；若 `startImmediately` 为 true，创建后直接发起第 1 轮 |
| `workspace:cancel` | `{ requestId: string }` | 取消正在等待第 1 席位模型起名或 `projects.add` 宿主确认卡的建房请求；迟到回调不会触发建房或派发 |
| `brief:update` | `{ roomId, brief: { topic, goals?, constraints?, evidence? } }` | 更新议题材料，版本号 +1，仅对下一轮生效（新建讨论项目同步刷新 `brief.md` 与 `evidence/`） |
| `round:start` | `{ roomId, kind: 'discuss' \| 'blind_r1' \| 'cross_exam', targetSeatIds?, userPrompt?, blind?, anonymize?, interruptRunning? }` | 发起新一轮讨论、首轮盲答或匿名交叉质疑 |
| `round:reveal` | `{ roomId, roundNo }` | 提前亮牌：停止仍在运行的席位，立刻公开已回复席位的内容 |
| `exec:stop` | `{ roomId, roundNo, execId? }` | 停止正在运行的主轮次或正在运行的总结任务 |
| `round:synthesize` | `{ roomId, roundNo, chairSeatId }` | 指定房内一位空闲席位，基于已亮牌轮次生成五段式总结 |
| `seat:focus` | `{ roomId, seatId }` | 点击跳转查看该席位的原始会话（`ui.focusSession`；前端在 `blindConfirmNeeded === true` 时先弹二次确认） |
| `seat:retry` | `{ roomId, roundNo, seatId }` | 对某位失败或被取消的席位重新发起本轮回答 |
| `seat:unbind` | `{ roomId, seatId }` | 解除该席位与旧会话的绑定：若原会话仍在运行或状态未确认，先尝试 `sessions.stop` 并复核；未确认停止时保留绑定与拦截钩子（活动任务标记为 `stop_unknown`），确认停止后才解绑并释放拦截 |
| `seat:toggle_mute` | `{ roomId, seatId, muted: boolean }` | 静音或恢复某席位（仅影响后续轮次） |
| `room:archive` | `{ roomId, archiveSessions: boolean }` | 归档空闲房间（归档前核验所有绑定席位会话均已确认停止）；勾选时同时归档本插件创建的席位会话 |
| `room:delete` | `{ roomId }` | 删除已归档/空闲的圆桌记录（删除前同样核验无仍在运行的绑定席位会话） |

### `room:create` 细项

- `mode`: `'discussion'`（自由讨论）| `'review'`（严肃评审）
- `toolPolicy`: `'brief_only'`（仅看题面，禁工具）| `'scoped_review'`（受限查证，仅允许在绑定项目内读文件和搜索）
- `brief`: `{ topic: string, goals?: string, constraints?: string, evidence?: Array<{ id?: string, label: string, content: string }> }`
- `seats`: 2–4 项，每项 `{ label: string, agent: string, model?: string, effort?: string, role?: string, personaPrompt?: string }`
- `workspaceMode?`: `'none'`（无项目）| `'existing'`（绑定存量项目，只读）| `'new'`（新建讨论项目，单写者落盘）。旧调用省略时按 `projectKey` / `toolPolicy` 自动推断：只要传入 `projectKey` 或 `toolPolicy === 'scoped_review'` 即视为 `'existing'`，否则为 `'none'`。
- `requestId?`: 前端生成的建房请求编号，用于关联 `workspace:pending`、`workspace:cancel` 与建房完成后的 `room` 响应。
- `projectName?`: 仅 `workspaceMode === 'new'` 生效；自定义侧边栏项目显示名，留空时由第 1 席位模型自动起名。
- 校验规则：`'none'` 对应 `toolPolicy: 'brief_only'`，`'existing'` / `'new'` 对应 `toolPolicy: 'scoped_review'`；仅 `'existing'` 允许传 `projectKey` 且必须带有效 `projectKey`；`'new'` 要求插件已配置 `workspaceRoot`，未配置时直接拒绝并提示；`'none'` 忽略 `projectKey` 与 `projectName`。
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
  "workspaceRoot": "/path/to/roundtable-root",
  "roles": [
    { "name": "code-reviewer", "title": "代码审查员" }
  ],
  "limits": { "atOnce": null, "perDay": null, "working": 0, "startedToday": 0, "widestMode": "default" }
}
```

`workspaceRoot` 来自插件设置项 `folder` 中的 `workspaceRoot`，用于「新建讨论项目」的落盘根目录；未配置时为 `null`。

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
- `requestId?: string`：仅 `room:create` 新建项目完成时随响应带回，供前端匹配请求并关闭新建弹窗。
- `room.workspaceError?: string | null`：归档或工作区落盘失败时记录错误提示；失败不会丢失已收回复，后续该轮重试成功后对应错误会被清除。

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
    "workspaceMode": "new",
    "workspaceDirName": "rt-a1b2c3d4e5f6",
    "workspaceFiles": ["brief.md", "rounds/r1.md"],
    "workspaceError": null,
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
        "guardLabel": "只读模式 + 权限边界检查",
        "blindConfirmNeeded": true,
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
          "error": null,
          "durationMs": null,
          "execId": null
        }
      ],
      "synthesis": null
    }
  ]
}
```

- `room.workspaceMode` 为 `'none'` | `'existing'` | `'new'`；`room.workspaceDirName` 仅在 `'new'` 时为 `rt-<12位十六进制>`，其余为 `null`；`room.workspaceFiles` 仅在 `'new'` 时记录已落盘的公开文件相对路径列表（如 `["brief.md", "evidence/E01.md", "rounds/r1.md", "summary.md"]`），其余为空数组。
- `room.seats[].blindConfirmNeeded`：由后端直接投影的布尔值，当该席位当前绑定会话仍带有未公开盲答上下文（未结算盲答、已停/提前亮牌/异常后的污染会话或排空中盲答会话）时为 `true`，供前端在所有「查看原会话」入口统一触发二次确认；内部隔离字段 `taintedSessionId` 与 `drainingBlindSessionId` 永不对外投影。
- `rounds[].seats[]` 在 `visibility === 'hidden'` 时仅走公开白名单投影（只包含 `seatId`、`displayLabel`、`sessionStatus`、`doing`、`replyStatus`、`visibility`、`durationMs`、`execId` 及固定分类脱敏后的 `error`），不包含 `bodyId`、`summary`、`stance`、`bodyPreview`、`bodyChars` 或宿主原始报错文本。

### 4. `type: 'seat:activity'`

轻量状态更新（由 `session.activityChanged` 节流推送，`doing` 经 `SAFE_SESSION_PHASES` 白名单过滤，非枚举值归一化为 `null`）：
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

### 8. `type: 'workspace:pending'`

新建讨论项目的等待态通知（仅 `workspaceMode === 'new'` 时推送）：

`{ type: 'workspace:pending', requestId, status: 'naming' | 'confirming' | 'declined' | 'expired' | 'failed', message, projectName? }`

- `naming`：正在等待第 1 席位模型生成侧边栏项目显示名。
- `confirming`：已准备好项目路径，正在等待 Kettu 弹出 `projects.add` 原生确认卡（`projectName` 为最终显示名）。
- `declined` / `expired` / `failed`：用户拒绝确认、等待确认超时或流程失败。此时**不静默降级**：保留当前草稿与新建弹窗内容，由用户决定重试或改选「无项目 / 存量项目」；已取消或已失效 `requestId` 的迟到回调必须被忽略，不得触发建房或派发。

---

## 三、新建讨论项目落盘与安全边界

- **唯一写入口**：后端仅通过 `files.write` 写入 `workspaceRoot` 下由插件新建的排他随机子目录 `rt-<12位十六进制>`，拒绝路径穿越、符号链接逃逸以及任何写到该目录之外的请求；存量项目始终只读零写入。
- **项目显示名**：侧边栏项目显示名留空时，由第 1 席位模型在临时无工具会话中自动生成，用完即归档；超时或失败时平滑回退到房间标题，不阻塞建房。
- **只写公开文件**：仅落盘 `brief.md`、`evidence/E*.md`、正式亮牌后的 `rounds/r*.md` 与 `summary.md`；盲答未亮牌或 `stopped` 轮严禁落盘。
- **宿主确认**：调用 `projects.add` 把新建目录加入 Kettu 项目列表时，每次都由 Kettu 弹出原生确认卡；用户拒绝则保留草稿，不建房也不派发。

---

## 四、开发约束（前后端共同遵守）

1. **所有界面文案和文档必须通俗易懂**，禁止使用黑话或生造词。
2. **盲答隔离**：盲答轮（`visibility === 'hidden'`）严禁推送 `seat:stream`，且公开投影严格采用白名单（隐藏 `bodyId`、`summary`、`stance`、`bodyPreview`、`bodyChars` 及原始报错），`body:load` 同步拦截未亮牌的 `bodyId`；未公开盲答异常终止、停止、换绑中断或旧快照迁移均持久化隔离 `taintedSessionId`，禁止后续公开轮复用。
3. **只读自建会话**：后端每次调用 `sessions.read` / `sessions.stop` / `sessions.archive` / `sessions.send` 以及处理 `session.output` / 拦截钩子时，必须确认 `sessionId` 在本插件自建席位登记表内，绝不触碰用户其他会话；运行中会话未确认停止前不得释放登记表与拦截。
4. **界面遵循 Kettu 设计范式**：仅用 Kettu 注入的 CSS 变量，严禁把模型输出或用户输入塞进 `innerHTML`（全部用纯 DOM + `textContent` 安全渲染 Markdown）。

---

## 五、对话内原生工具卡与独立市场拍板卡契约

### 1. 内置工具卡（`thread.tool-card` → `roundtable-progress`）

- **挂载范围与权限**：`plugin.json` 仅将 `roundtable-tool-card` 槽位挂载到三个状态变更工具（`create_room`、`send_followup`、`finish_round`），不挂载只读查询工具（`get_room`、`list_rooms`），维持 13 项权限零新增；`create_room` 的 `openView` 默认为 `false`。
- **锚定载荷**：三个状态变更工具返回值均附带 `card: { v: 1, roundNo, action }`（`create_room` 为 `create`、`send_followup` 为 `discuss` | `cross_exam`、`finish_round` 为 `synthesize` | `reveal` | `stop` | `archive`）。
- **严格校验与只读降级**：`resolveToolCardBinding` 核验 `subject.slot === 'thread.tool-card'`、`subject.id === 'roundtable-tool-card'`、工具名与状态枚举、`card.v === 1`、动作合法性，以及输入与输出的 `roomId` / `kind` / `action` / `roundNo` 一致性；任意冲突或缺失可信轮次时降级为只读入口，绝不回退猜测最新轮次或开放跳转。
- **操作收敛与点击校验**：单卡最多 2 个按钮（主操作 `focus:<seat|synthesis>:<roundNo>:<seatId>:<execId>` + `打开圆桌`）。渲染与 `toolCardAction` 共用 `findFocusTarget`，严格校验轮次、任务身份、当前仍需处理（`waiting_user` / `stop_unknown`）与会话归属，拒绝归档卡和过期动作；隐藏盲答席位强制附带 `confirm` 二次确认。
- **五段式总结结构化解析**：`get_room` 对已公开的五段式总结按标准 H2 标题在 12,000 字截断前全量解析，附带 `sections`（为 `decisions` 预留 1,200 字高优预算）、`sectionsTruncated` 与 `decisionCount`（忽略代码块、空结论与嵌套子项）；无法识别至少 2 段时不伪造「无分歧 / 无待拍板」，工具卡折叠展示公开摘要。

### 2. 独立市场回复卡（`cards/review-decision/`）

- 面向 Kettu **Marketplace › Cards** 的独立离线卡片，采用 4 列固定结构 `Topic / Option / Reason / Tradeoff`（同 `Topic` ≥ 2 行渲染为单选组，单行渲染为「已收敛结论」），通过 `npm run check:card`（`scripts/build-card.mjs`）校验，并可通过 `node scripts/build-card.mjs --out <dir> [--force]` 安全导出。
- 交互约束：流式 `done: false` 期间禁用选择与发送并缓存首帧 `d.value` 延迟至 `done: true` 恢复；草稿选择与已发送快照（`sentRecord`）分离保存，选项内容变更自动失效；发送前展示含提交编号（`ref`）的完整消息预览，仅发编号与剥离控制符/双向字符后的短标签，排除 `Reason` / `Tradeoff`。
