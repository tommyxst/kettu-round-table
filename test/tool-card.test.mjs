import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { loadPlugin } from '@kettuai/plugin-api/testing'

const agents = [
  { id: 'codex', name: 'Codex', state: 'ready', modes: [{ id: 'read-only' }], models: [{ id: '模型甲', efforts: ['high'] }] },
  { id: 'pi', name: 'Pi', state: 'ready', modes: [], models: [] },
]
const seats = [
  { label: '架构', agent: 'codex', model: '模型甲', effort: 'high' },
  { label: '测试', agent: 'pi' },
]
const roomArgs = {
  title: '双卡片方案评审',
  topic: '如何设计工具进度卡与市场拍板卡？',
  mode: 'review',
  seats: JSON.stringify(seats),
}

function defaultSessions() {
  const list = []
  for (let i = 1; i <= 6; i++) {
    list.push({ id: 'codex-' + i, agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null })
    list.push({ id: 'pi-' + i, agent: 'pi', mode: null, state: 'ready', projectKey: null })
  }
  return list
}

function setup(options = {}) {
  let seq = 0
  const replies = {}
  const dynamicSessions = options.sessions ?? defaultSessions()
  const h = loadPlugin('.', {
    now: 1000,
    sessions: dynamicSessions,
    workspace: { agents, projects: [] },
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      assert.equal(name, 'start_session')
      const id = input.agent + '-' + (++seq)
      return { data: { id } }
    },
    sessionsRead: ({ id }) => ({ turns: [{ assistant: replies[id] ?? '' }] }),
    sessionsSend: ({ id }) => ({ id, delivered: 'sent' }),
    ...options,
  })
  const end = async (id, text, endedAt = 2000, outcome = 'end_turn') => {
    replies[id] = text
    const s = dynamicSessions.find(x => x.id === id)
    if (s) s.lastTurn = { endedAt, outcome }
    await h.emit('session.turnEnded', {
      session: { id, lastTurn: { endedAt, outcome } },
      outcome,
      durationMs: 1200,
      usage: { inputTokens: 20, outputTokens: 10, estUsd: 0.01 },
    })
  }
  const output = (sessionId, text, kind = 'reply') =>
    h.emit('session.output', { sessionId, chunks: [{ kind, text }] })
  const cardData = (tool, subject = {}) =>
    h.hook('view.data', {
      view: 'roundtable-progress',
      params: {},
      subject: { slot: 'thread.tool-card', id: 'roundtable-tool-card', tool, ...subject },
    })
  const cardAction = (action, tool) =>
    h.hook('view.action', {
      view: 'roundtable-progress',
      action,
      params: {},
      subject: { slot: 'thread.tool-card', id: 'roundtable-tool-card', tool },
    })
  const ui = async (type, roomId, fields = {}) => {
    await h.emit('ui.message', { view: 'roundtable', frame: 'test', params: {}, message: { type, roomId, ...fields } })
    return h.posted.at(-1)?.message
  }
  return { h, end, output, cardData, cardAction, ui, sessions: dynamicSessions, replies }
}

test('权限保持原 13 项零新增，工具卡仅挂状态变更工具且 create_room 默认不开页', async () => {
  const manifest = JSON.parse(readFileSync('plugin.json', 'utf8'))
  const ext = manifest.extensions['sh.kettu']
  assert.deepEqual(ext.permissions, [
    'tools', 'workspace.read', 'sessions.summary', 'sessions.content',
    'sessions.start', 'sessions.control', 'usage.read', 'system.notify',
    'projects.paths', 'projects.add', 'files.write', 'requests.check', 'background',
  ])
  const slot = ext.slots.find(s => s.slot === 'thread.tool-card')
  assert.ok(slot)
  assert.equal(slot.view, 'roundtable-progress')
  assert.deepEqual(slot.when.tools, ['create_room', 'send_followup', 'finish_round'])
  assert.ok(ext.views.some(v => v.id === 'roundtable-progress' && v.kind === 'page'))

  const { h } = setup()
  const created = await h.tool('create_room', roomArgs)
  assert.equal(h.opened.length, 0)
  assert.deepEqual(created.card, { v: 1, roundNo: 1, action: 'create' })
})

test('盲答保密白名单：正文、流式草稿与启动失败原始报错均不泄露到工具卡、回退页、get_room 与推送', async () => {
  const CANARY_REPLY = 'CANARY_SECRET_REPLY_991'
  const CANARY_DRAFT = 'CANARY_SECRET_DRAFT_882'
  const CANARY_ERR = 'CANARY_RAW_HOST_ERROR_773'
  let count = 0
  const { h, end, output, cardData } = setup({
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      count++
      if (count === 2) return { failed: true, text: CANARY_ERR, data: null }
      return { data: { id: input.agent + '-' + count } }
    },
  })
  const created = await h.tool('create_room', roomArgs)
  await output('codex-1', CANARY_DRAFT)
  await h.advance(100)
  const midCard = await cardData({ name: 'create_room', input: roomArgs, status: 'completed', output: JSON.stringify(created) })
  const midFallback = await h.hook('view.data', { view: 'roundtable-fallback', params: { roomId: created.roomId } })
  const midGet = await h.tool('get_room', { roomId: created.roomId, includeFullText: true })
  const allBeforeReveal = JSON.stringify({ midCard, midFallback, midGet, posted: h.posted })
  assert.doesNotMatch(allBeforeReveal, new RegExp(CANARY_DRAFT + '|' + CANARY_ERR))
  assert.match(JSON.stringify(midCard), /席位启动失败/)

  // 即使停止时已有隐藏回复，同样零泄露
  const env2 = setup()
  const r2 = await env2.h.tool('create_room', roomArgs)
  await env2.end('codex-1', CANARY_REPLY)
  await env2.output('pi-2', CANARY_DRAFT)
  await env2.h.tool('finish_round', { roomId: r2.roomId, action: 'stop' })
  const stopCard = await env2.cardData({ name: 'create_room', input: roomArgs, status: 'completed', output: JSON.stringify(r2) })
  const stopFallback = await env2.h.hook('view.data', { view: 'roundtable-fallback', params: { roomId: r2.roomId } })
  const stopGet = await env2.h.tool('get_room', { roomId: r2.roomId, includeFullText: true })
  const allStopped = JSON.stringify({ stopCard, stopFallback, stopGet, posted: env2.h.posted })
  assert.doesNotMatch(allStopped, new RegExp(CANARY_REPLY + '|' + CANARY_DRAFT))
})

test('停止盲答后已隐藏交卷的席位持久化隔离：即使 turnEnded 排空或插件重启也必须换新会话，配额不足时拒绝复用', async () => {
  const env = setup()
  const created = await env.h.tool('create_room', roomArgs)
  assert.deepEqual(created.seats.map(s => s.sessionId), ['codex-1', 'pi-2'])
  // A 席已隐藏交卷，B 席仍在 pending，此时普通停止
  await env.end('codex-1', '未公开盲答内容')
  await env.h.tool('finish_round', { roomId: created.roomId, action: 'stop' })
  // 模拟 B 席迟到 turnEnded 排空
  await env.end('pi-2', '迟到盲答草稿', 2500, 'cancelled')

  // 模拟插件重启：仅保留 storage 构造全新插件实例
  const persisted = Object.fromEntries(env.h.storage.entries())
  assert.equal(persisted['rt:room:' + created.roomId].seats[0].taintedSessionId, 'codex-1')
  assert.equal(persisted['rt:room:' + created.roomId].seats[1].taintedSessionId, 'pi-2')

  // 若配额不足（perDay 仅剩 1），必须明确报错且绝不降级复用脏会话
  const tight = setup({
    storage: structuredClone(persisted),
    sessions: [
      { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
      { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    ],
    sessionLimits: { atOnce: 4, perDay: 1 },
  })
  await assert.rejects(
    tight.h.tool('send_followup', { roomId: created.roomId, prompt: '公开追问' }),
    /新建的会话数量不足/,
  )

  // 配额充足时，重启后的公开轮必须为两席全部新建干净会话，并清除旧 taintedSessionId
  let nextSeq = 10
  const restarted = setup({
    storage: structuredClone(persisted),
    sessions: [
      { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
      { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
      { id: 'codex-11', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
      { id: 'pi-12', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    ],
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      return { data: { id: input.agent + '-' + (++nextSeq) } }
    },
  })
  const next = await restarted.h.tool('send_followup', { roomId: created.roomId, prompt: '公开追问' })
  assert.equal(next.roundNo, 2)
  assert.deepEqual(next.card, { v: 1, roundNo: 2, action: 'discuss' })
  assert.equal(restarted.h.toolCalls.filter(c => c.name === 'start_session').length, 2)
  assert.notEqual(next.seats[0].sessionId, 'codex-1')
  assert.notEqual(next.seats[1].sessionId, 'pi-2')
  assert.equal(restarted.h.storage.get('rt:room:' + created.roomId).seats[0].taintedSessionId, null)
  assert.equal(restarted.h.storage.get('rt:room:' + created.roomId).seats[1].taintedSessionId, null)
})

async function blindConfirmations(env, roomId) {
  const { room } = await env.ui('room:open', roomId)
  return room.seats.map(s => {
    assert.ok(!('taintedSessionId' in s) && !('drainingBlindSessionId' in s))
    return s.blindConfirmNeeded
  })
}

test('提前亮牌时已公开席位可复用，未产出公开正文的被取消席位强制换新会话', async () => {
  const env = setup()
  const created = await env.h.tool('create_room', roomArgs)
  await env.end('codex-1', '已公开观点')
  assert.deepEqual(await blindConfirmations(env, created.roomId), [true, true])
  await env.h.tool('finish_round', { roomId: created.roomId, action: 'reveal' })
  assert.deepEqual(await blindConfirmations(env, created.roomId), [false, true])
  const saved = env.h.storage.get('rt:room:' + created.roomId)
  assert.equal(saved.seats[0].taintedSessionId, null)
  assert.equal(saved.seats[1].taintedSessionId, 'pi-2')

  const next = await env.h.tool('send_followup', { roomId: created.roomId, prompt: '继续讨论' })
  assert.equal(next.seats[0].sessionId, 'codex-1')
  assert.notEqual(next.seats[1].sessionId, 'pi-2')
  assert.deepEqual(await blindConfirmations(env, created.roomId), [false, false])
})

test('正常亮牌后只有失败席位仍提示盲答确认，换绑后取消提示', async () => {
  const env = setup()
  const { roomId } = await env.h.tool('create_room', roomArgs)
  await env.end('codex-1', '已公开')
  await env.end('pi-2', '', 2000, 'cancelled')
  assert.equal(env.h.storage.get(`rt:round:${roomId}:1`).settledOutcome, 'revealed')
  assert.deepEqual(await blindConfirmations(env, roomId), [false, true])
  const next = await env.h.tool('send_followup', { roomId, prompt: '公开讨论' })
  assert.equal(next.seats[1].sessionId, 'pi-3')
  assert.deepEqual(await blindConfirmations(env, roomId), [false, false])
})

test('工具卡边界与安全：运行中不猜房、待确认盲答带 confirm 跳转、防越权点击与历史旧轮锚定', async () => {
  const env = setup()
  // 运行中无 output 不猜测绑定任何房间
  const creating = await env.cardData({ name: 'create_room', input: { title: '新建评审' }, status: 'running' })
  assert.match(JSON.stringify(creating), /正在创建圆桌：新建评审/)
  assert.equal(creating.actions.length, 0)

  // 非 JSON 输出 / 失败 / 已删除安全降级
  const badOut = await env.cardData({ name: 'create_room', input: {}, status: 'completed', output: 'not-json' })
  assert.match(JSON.stringify(badOut), /无法从此次工具输出定位房间/)
  const failedCard = await env.cardData({ name: 'create_room', input: {}, status: 'failed', output: '席位不足' })
  assert.match(JSON.stringify(failedCard), /席位不足/)
  const deletedCard = await env.cardData({
    name: 'create_room', input: {}, status: 'completed',
    output: JSON.stringify({ roomId: 'room_nonexistent', card: { v: 1, roundNo: 1, action: 'create' } }),
  })
  assert.match(JSON.stringify(deletedCard), /已删除/)

  // 盲答等待确认 -> 出现带 confirm 的「去处理」按钮，点击通过归属校验聚焦原会话
  const created = await env.h.tool('create_room', roomArgs)
  const createTool = { name: 'create_room', input: roomArgs, status: 'completed', output: JSON.stringify(created) }
  await env.h.emit('session.needsUser', { session: { id: 'pi-2', waiting: 1, state: 'awaiting_permission' }, reason: 'permission' })
  const waitingCard = await env.cardData(createTool)
  assert.equal(waitingCard.actions.length, 2)
  const focusBtn = waitingCard.actions.find(a => a.id === 'focus:seat:1:s2:')
  assert.ok(focusBtn)
  assert.match(focusBtn.confirm, /尚未亮牌/)

  // 非等待席位和未知动作均被拒绝
  const deniedNonWaiting = await env.cardAction('focus:seat:1:s1:', createTool)
  assert.match(deniedNonWaiting.error, /不需要手动处理/)
  const deniedAction = await env.cardAction('room:delete', createTool)
  assert.match(deniedAction.error, /不支持这项操作/)

  // 合法待确认席位跳转成功
  const okFocus = await env.cardAction(focusBtn.id, createTool)
  assert.match(okFocus.notice, /测试/)
  assert.deepEqual(env.h.opened.at(-1), { kind: 'session', id: 'pi-2' })

  // 亮牌并进入第 2 轮后：第 1 轮旧卡保持紧凑历史态，不显示第 2 轮进度；对第 1 轮发 finish_round 仍锚定 roundNo=1
  await env.end('codex-1', '## 核心结论\n甲方案可行')
  await env.end('pi-2', '## 核心结论\n乙方案更稳')
  const followup = await env.h.tool('send_followup', { roomId: created.roomId, prompt: '展开第 2 轮' })
  assert.deepEqual(followup.card, { v: 1, roundNo: 2, action: 'discuss' })
  const histCard = await env.cardData(createTool)
  assert.match(JSON.stringify(histCard), /第 1 轮/)
  assert.match(JSON.stringify(histCard), /有效回复 2\/2/)
  assert.equal(histCard.actions.length, 1)
  await env.end('codex-1', '第2轮甲', 4000)
  await env.end('pi-2', '第2轮乙', 4000)
  const synthR1 = await env.h.tool('finish_round', { roomId: created.roomId, action: 'synthesize', roundNo: 1, chairSeat: 's1' })
  assert.deepEqual(synthR1.card, { v: 1, roundNo: 1, action: 'synthesize' })
})

test('五段式总结解析优先保住超过 12000 字时的待拍板清单，工具卡折叠展示且非标准格式安全降级', async () => {
  const env = setup()
  const created = await env.h.tool('create_room', { ...roomArgs, mode: 'discussion' })
  await env.end('codex-1', '甲意见')
  await env.end('pi-2', '乙意见')
  const synthRes = await env.h.tool('finish_round', { roomId: created.roomId, action: 'synthesize', chairSeat: 's1' })
  const longBody = [
    '## 已达成共识',
    '核心共识：保留 13 项权限零新增。' + '补'.repeat(7000),
    '## 未解决的核心分歧',
    '分歧在于首版视图选型。' + '详'.repeat(6500),
    '## 少数派保留意见',
    '少数派建议保留自定义卡片路径。',
    '## 证据缺口与冲突',
    '宿主输出格式需真机 Spike 核实。',
    '## 待用户拍板清单',
    '1. 内置工具卡首版选原生 page 还是 custom？',
    '2. 独立市场卡选 4 列评审拍板卡还是全量汇总卡？',
    '3. 状态栏放 P1 还是 P2？',
  ].join('\n\n')
  assert.ok(longBody.length > 13500)
  await env.end('codex-1', longBody, 3500)

  const got = await env.h.tool('get_room', { roomId: created.roomId, includeFullText: true })
  const s = got.rounds[0].synthesis
  assert.equal(s.text.length, 12000)
  assert.doesNotMatch(s.text, /状态栏放 P1 还是 P2/)
  assert.equal(s.decisionCount, 3)
  assert.equal(s.sectionsTruncated, true)
  assert.match(s.sections.decisions, /状态栏放 P1 还是 P2/)
  assert.match(s.sections.consensus, /核心共识/)

  const synthCard = await env.cardData({
    name: 'finish_round',
    input: { roomId: created.roomId, action: 'synthesize' },
    status: 'completed',
    output: JSON.stringify(synthRes),
  })
  const disclosure = synthCard.blocks.find(b => b.type === 'disclosure')
  assert.ok(disclosure)
  assert.equal(disclosure.open, false)
  assert.equal(disclosure.note, '3 项待拍板')
  assert.equal(disclosure.blocks[0].text, '待用户拍板清单')
  assert.match(JSON.stringify(disclosure), /状态栏放 P1 还是 P2/)
  assert.ok(env.h.refreshes.some(r => r?.view === 'roundtable-progress'))

  // 非标准标题总结安全降级，不伪造「无分歧」或「无待拍板」
  const env2 = setup()
  const c2 = await env2.h.tool('create_room', { ...roomArgs, mode: 'discussion' })
  await env2.end('codex-1', '观点一')
  await env2.end('pi-2', '观点二')
  const s2 = await env2.h.tool('finish_round', { roomId: c2.roomId, action: 'synthesize', chairSeat: 's1' })
  await env2.end('codex-1', '这是一段自由格式的总结正文，没有按五个标准标题分节。', 3500)
  const g2 = await env2.h.tool('get_room', { roomId: c2.roomId })
  assert.equal(g2.rounds[0].synthesis.sections, undefined)
  const fallbackCard = await env2.cardData({
    name: 'finish_round', input: { roomId: c2.roomId, action: 'synthesize' },
    status: 'completed', output: JSON.stringify(s2),
  })
  assert.match(JSON.stringify(fallbackCard), /未识别到标准五段标题/)
  assert.doesNotMatch(JSON.stringify(fallbackCard), /无分歧|无待拍板/)
})

function assertIsolated(h, roomId, roundNo, error) {
  const seat = h.storage.get('rt:room:' + roomId).seats[0]
  const task = h.storage.get(`rt:round:${roomId}:${roundNo}`).seats[0]
  assert.equal(task.replyStatus, 'failed')
  assert.match(task.error, error)
  assert.equal(seat.sessionId, 'codex-1')
  assert.equal(seat.taintedSessionId, seat.sessionId)
  assert.equal(seat.drainingBlindSessionId, seat.sessionId)
}

for (const missingTarget of [true, false]) {
  test(missingTarget ? '重启巡检隔离已绑定但派发未完成的盲答' : '重启巡检无法修复登记表时隔离盲答', async () => {
    const env = setup()
    const { roomId } = await env.h.tool('create_room', roomArgs)
    const storage = structuredClone(Object.fromEntries(env.h.storage))
    const sessions = defaultSessions()
    if (missingTarget) {
      storage[`rt:round:${roomId}:1`].seats[0].targetSessionId = null
    } else {
      delete storage['rt:sessions']['codex-1']
      sessions[0].agent = 'other'
    }
    const { h } = setup({ storage, sessions })
    await h.emit('background.wake', { name: 'watchdog' })
    assertIsolated(h, roomId, 1, missingTarget ? /未能完成启动/ : /绑定状态未同步/)
  })
}

test('换绑仅房间已写入时，冷启动立即拦截新会话，拒收旧回复并阻止公开复用', async () => {
  const initial = setup()
  const { roomId } = await initial.h.tool('create_room', roomArgs)
  await initial.end('pi-2', '乙已交卷')
  const storage = structuredClone(Object.fromEntries(initial.h.storage))
  const roomKey = 'rt:room:' + roomId
  const roundKey = `rt:round:${roomId}:1`
  storage[roomKey].seats[0].sessionId = 'codex-3'
  assert.equal(storage[roundKey].seats[0].targetSessionId, 'codex-1')
  assert.equal(storage['rt:sessions']['codex-1'].seatId, 's1')
  const { h, output, end } = setup({ storage, sessionLimits: { perDay: 0 } })

  assert.ok((await h.hook('session.beforeTool', { sessionId: 'codex-3' })).deny)
  assert.ok((await h.hook('session.permissionRequested', { sessionId: 'codex-3' })).deny)
  assert.equal(await h.hook('session.beforeTool', { sessionId: 'codex-1' }), undefined)
  assert.equal(h.storage.get('rt:sessions')['codex-3'], undefined)
  await output('codex-1', '迟到的盲答草稿')
  await end('codex-1', '迟到的盲答正文', 3000)
  assert.equal(h.storage.get(roundKey).seats[0].replyStatus, 'pending')
  assert.equal(h.storage.get(roundKey).seats[0].bodyId, null)

  await h.emit('background.wake', { name: 'watchdog' })
  const task = h.storage.get(roundKey).seats[0]
  const seat = h.storage.get(roomKey).seats[0]
  assert.equal(task.replyStatus, 'failed')
  assert.equal(task.targetSessionId, 'codex-3')
  assert.equal(seat.sessionId, 'codex-3')
  assert.equal(seat.taintedSessionId, 'codex-3')
  assert.equal(seat.drainingBlindSessionId, 'codex-3')
  assert.equal(h.storage.get('rt:sessions')['codex-3'].seatId, 's1')
  assert.equal(h.storage.get('rt:sessions')['codex-1'], undefined)
  assert.ok(h.sessionActions.some(a => a.call === 'sessions.stop' && a.options.id === 'codex-3'))
  await assert.rejects(h.tool('send_followup', { roomId, prompt: '公开追问' }), /新建的会话数量不足/)
  assert.ok(!h.sessionActions.some(a => a.call === 'sessions.send'))
})

test('内存登记仍指向旧席位时按房间拒收迟到事件，巡检修复未登记的新会话', async () => {
  const initial = setup()
  const { roomId } = await initial.h.tool('create_room', roomArgs)
  const storage = structuredClone(Object.fromEntries(initial.h.storage))
  const roomKey = 'rt:room:' + roomId
  const roundKey = `rt:round:${roomId}:1`
  const { h, output, end } = setup({ storage })
  assert.ok((await h.hook('session.beforeTool', { sessionId: 'codex-1' })).deny)
  // 先加载旧登记，再模拟房间记录单独更新，覆盖 activeTask 自身的绑定校验。
  const room = structuredClone(h.storage.get(roomKey))
  room.seats[0].sessionId = 'codex-3'
  h.storage.set(roomKey, room)
  await output('codex-1', '旧草稿')
  await end('codex-1', '旧回复')
  assert.equal(h.storage.get(roundKey).seats[0].replyStatus, 'pending')
  await h.emit('background.wake', { name: 'watchdog' })
  assert.equal(h.storage.get(roundKey).seats[0].replyStatus, 'failed')
  assert.equal(h.storage.get(roomKey).seats[0].taintedSessionId, 'codex-3')
  assert.ok((await h.hook('session.beforeTool', { sessionId: 'codex-3' })).deny)
  assert.equal(await h.hook('session.beforeTool', { sessionId: 'codex-1' }), undefined)
})

for (const archived of [false, true]) {
  test(`盲答换绑后轮次写入中断，旧会话${archived ? '已归档' : '仍可查'}时保留新绑定并隔离`, async () => {
    const env = setup({ sessionsSend() { throw new Error('旧会话发送失败') } })
    const { roomId } = await env.h.tool('create_room', { ...roomArgs, mode: 'discussion' })
    await env.end('codex-1', '公开甲')
    await env.end('pi-2', '公开乙')
    await env.h.tool('send_followup', { roomId, prompt: '盲答', blind: true, targetSeats: 's1' })
    const storage = structuredClone(Object.fromEntries(env.h.storage))
    const key = `rt:round:${roomId}:2`
    assert.equal(storage[key].seats[0].targetSessionId, 'codex-3')
    // room 与登记表已写入，模拟轮次仍为发送前的旧目标。
    Object.assign(storage[key].seats[0], { targetSessionId: 'codex-1', baselineEndedAt: 2000 })
    const sessions = defaultSessions()
    sessions[0].archived = archived
    sessions[0].lastTurn = { endedAt: 3000, outcome: 'end_turn' }
    const current = sessions.find(s => s.id === 'codex-3')
    if (!archived) current.background = { commands: 1 }
    const { h } = setup({
      storage, sessions,
      toolsCall: ({ name }) => ({ data: name === 'list_agents' ? agents : { id: 'codex-5' } }),
    })
    await h.emit('background.wake', { name: 'watchdog' })
    const seat = h.storage.get('rt:room:' + roomId).seats[0]
    const task = h.storage.get(key).seats[0]
    assert.equal(seat.sessionId, 'codex-3')
    assert.equal(seat.taintedSessionId, 'codex-3')
    assert.equal(seat.drainingBlindSessionId, 'codex-3')
    assert.equal(task.targetSessionId, 'codex-3')
    assert.equal(task.replyStatus, 'failed')
    assert.equal(task.sessionStatus, archived ? 'idle' : 'stop_unknown')
    assert.equal(h.storage.get('rt:sessions')['codex-3'].seatId, 's1')
    assert.equal(h.storage.get('rt:sessions')['codex-1'], undefined)
    assert.ok((await h.hook('session.beforeTool', { sessionId: 'codex-3' })).deny)
    assert.ok(h.sessionActions.some(a => a.call === 'sessions.stop' && a.options.id === 'codex-3'))
    const follow = () => h.tool('send_followup', { roomId, prompt: '公开追问', targetSeats: 's1' })
    if (!archived) {
      await assert.rejects(follow(), /请先结束/)
      current.background = null
      await h.emit('background.wake', { name: 'watchdog' })
    }
    assert.equal((await follow()).seats[0].sessionId, 'codex-5')
    assert.ok(!h.sessionActions.some(a => a.call === 'sessions.send' && a.options.id === 'codex-3'))
  })
}

test('休眠会话盲答唤醒且自动重建失败时保留双重隔离', async () => {
  let starts = 0
  const { h, end, sessions } = setup({
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      if (++starts > 2) return { failed: true, text: '重建失败' }
      return { data: { id: input.agent + '-' + starts } }
    },
  })
  const { roomId } = await h.tool('create_room', { ...roomArgs, mode: 'discussion' })
  await end('codex-1', '公开甲')
  await end('pi-2', '公开乙')
  sessions[0].state = 'closed'
  await h.tool('send_followup', { roomId, prompt: '盲答', blind: true, targetSeats: 's1' })
  sessions[0].state = 'failed'
  await h.emit('session.needsUser', { session: sessions[0], reason: 'error' })
  assert.equal(starts, 3)
  assertIsolated(h, roomId, 2, /自动重建会话也未成功/)
})

test('盲答中被归档的席位即使取消归档也不能复用', async () => {
  const { h, end, sessions } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  sessions[0].archived = true
  await h.emit('session.archived', { session: sessions[0] })
  assertIsolated(h, roomId, 1, /已被归档/)
  sessions[0].archived = false
  await end('pi-2', '公开')
  const next = await h.tool('send_followup', { roomId, prompt: '新一轮' })
  assert.equal(next.seats[0].sessionId, 'codex-3')
  assert.equal(next.seats[1].sessionId, 'pi-2')
})

test('旧快照回查历史盲答，缺失目标也隔离，配额不足拒发并持久化迁移', async () => {
  const env = setup()
  const { roomId } = await env.h.tool('create_room', roomArgs)
  await env.end('codex-1', '隐藏内容')
  await env.h.tool('finish_round', { roomId, action: 'stop' })
  const storage = structuredClone(Object.fromEntries(env.h.storage))
  const key = 'rt:room:' + roomId
  for (const seat of storage[key].seats) {
    delete seat.taintedSessionId
    delete seat.drainingBlindSessionId
  }
  delete storage[`rt:round:${roomId}:1`].seats[0].targetSessionId
  const tight = setup({ storage: structuredClone(storage), sessionLimits: { perDay: 1 } })
  await assert.rejects(tight.h.tool('send_followup', { roomId, prompt: '公开追问' }), /新建的会话数量不足/)
  assert.equal(tight.h.sessionActions.length, 0)
  assert.deepEqual(tight.h.storage.get(key).seats.map(s => s.taintedSessionId), ['codex-1', 'pi-2'])
  // 已换绑的席位不承接旧会话的污染，仍有排空标记的席位即使历史已公开也须隔离。
  const [first, second] = storage[`rt:round:${roomId}:1`].seats
  first.targetSessionId = 'previous'
  second.bodyId = 'published'
  second.visibility = 'revealed'
  storage[key].seats[1].drainingBlindSessionId = 'pi-2'
  const mixed = setup({ storage })
  await mixed.h.tool('get_room', { roomId })
  assert.deepEqual(mixed.h.storage.get(key).seats.map(s => s.taintedSessionId), [null, 'pi-2'])
})

for (const status of ['failed', 'cancelled', 'missing']) {
  test(`旧版盲答尚未结算时升级，只隔离已 ${status} 的隐藏席位`, async () => {
    const initial = setup()
    const { roomId } = await initial.h.tool('create_room', roomArgs)
    const storage = structuredClone(Object.fromEntries(initial.h.storage))
    const key = 'rt:room:' + roomId
    const roundKey = `rt:round:${roomId}:1`
    for (const seat of storage[key].seats) {
      delete seat.taintedSessionId
      delete seat.drainingBlindSessionId
    }
    Object.assign(storage[roundKey].seats[0], { replyStatus: status, sessionStatus: 'idle' })
    assert.equal(storage[roundKey].settledOutcome, null)
    assert.equal(storage[roundKey].seats[1].replyStatus, 'pending')
    const env = setup({ storage, sessionLimits: { perDay: 0 } })
    await env.end('pi-2', '正常交卷')
    assert.equal(env.h.storage.get(roundKey).settledOutcome, 'revealed')
    assert.deepEqual(env.h.storage.get(key).seats.map(s => s.taintedSessionId), ['codex-1', null])
    assert.deepEqual(await blindConfirmations(env, roomId), [true, false])
    await assert.rejects(env.h.tool('send_followup', { roomId, prompt: '公开追问' }), /新建的会话数量不足/)
    assert.ok(!env.h.sessionActions.some(a => a.call === 'sessions.send'))
  })
}

test('旧版进行中盲答升级后正常亮牌，不污染会话且可直接公开追问', async () => {
  const initial = setup()
  const { roomId } = await initial.h.tool('create_room', roomArgs)
  const storage = structuredClone(Object.fromEntries(initial.h.storage))
  const key = 'rt:room:' + roomId
  for (const seat of storage[key].seats) {
    delete seat.taintedSessionId
    delete seat.drainingBlindSessionId
  }
  const env = setup({ storage, sessionLimits: { perDay: 0 } })
  assert.deepEqual(await blindConfirmations(env, roomId), [true, true])
  await env.end('codex-1', '甲')
  await env.end('pi-2', '乙')
  assert.equal(env.h.storage.get(`rt:round:${roomId}:1`).settledOutcome, 'revealed')
  assert.deepEqual(env.h.storage.get(key).seats.map(s => s.taintedSessionId), [null, null])
  assert.deepEqual(await blindConfirmations(env, roomId), [false, false])
  const next = await env.h.tool('send_followup', { roomId, prompt: '公开追问' })
  assert.deepEqual(next.seats.map(s => s.sessionId), ['codex-1', 'pi-2'])
})

test('运行中解绑未能确认停止时持久保留拦截，确认后才释放', async () => {
  const { h, sessions, ui } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  const unbind = () => ui('seat:unbind', roomId, { seatId: 's1' })
  const guarded = () => h.hook('session.beforeTool', { sessionId: 'codex-1' })
  const key = 'rt:room:' + roomId
  sessions[0].background = { commands: 1 }
  assert.match((await unbind()).text, /尚未确认会话已停止.*稍后重试/)
  assert.equal(h.sessionActions.at(-1).call, 'sessions.stop')
  assert.equal(h.storage.get(key).seats[0].sessionId, 'codex-1')
  assert.equal(h.storage.get('rt:sessions')['codex-1'].roomId, roomId)
  assert.equal(h.storage.get(`rt:round:${roomId}:1`).seats[0].sessionStatus, 'stop_unknown')
  assert.ok(h.posted.some(p => p.message.rounds?.[0].seats[0].sessionStatus === 'stop_unknown'))
  assert.ok((await guarded()).deny)
  sessions[0].background = null
  await unbind()
  assert.equal(h.storage.get(key).seats[0].sessionId, null)
  assert.equal(h.storage.get('rt:sessions')['codex-1'], undefined)
  assert.equal(await guarded(), undefined)
})

test('重启后查不到会话时保留席位与工具拦截', async () => {
  const env = setup()
  const { roomId } = await env.h.tool('create_room', roomArgs)
  await env.end('codex-1', '甲')
  await env.end('pi-2', '乙')
  const { h, ui } = setup({ storage: Object.fromEntries(env.h.storage), sessions: [] })
  for (const type of ['seat:unbind', 'room:archive', 'room:delete']) {
    assert.equal((await ui(type, roomId, { seatId: 's1' })).tone, 'danger')
    assert.equal(h.storage.get('rt:room:' + roomId).seats[0].sessionId, 'codex-1')
    assert.ok((await h.hook('session.beforeTool', { sessionId: 'codex-1' })).deny)
  }
})

test('已结算的席位重新运行时禁止归档和删除，解绑会主动停止', async () => {
  const { h, sessions, end, ui } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  await end('codex-1', '甲')
  await end('pi-2', '乙')
  sessions[0].state = 'running'
  for (const type of ['room:archive', 'room:delete']) {
    assert.match((await ui(type, roomId)).text, /仍在运行/)
    assert.equal(h.storage.get('rt:sessions')['codex-1'].roomId, roomId)
    assert.ok(h.storage.has(`rt:round:${roomId}:1`))
    assert.ok((await h.hook('session.beforeTool', { sessionId: 'codex-1' })).deny)
  }
  await ui('seat:unbind', roomId, { seatId: 's1' })
  assert.equal(h.sessionActions.at(-1).call, 'sessions.stop')
  assert.equal(h.storage.get('rt:sessions')['codex-1'], undefined)
})

test('停止已亮牌轮的总结不污染公开席位，总结卡显示停止并允许再次发起', async () => {
  const { h, end, cardData } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  await end('codex-1', '甲')
  await end('pi-2', '乙')
  const input = { roomId, action: 'synthesize', chairSeat: 's1' }
  const result = await h.tool('finish_round', input)
  await h.tool('finish_round', { roomId, action: 'stop' })
  const page = await cardData({ name: 'finish_round', status: 'completed', input, output: JSON.stringify(result) })
  assert.match(JSON.stringify(page), /总结已停止，可打开圆桌重新发起总结。/)
  assert.doesNotMatch(JSON.stringify(page), /正在汇总/)
  assert.deepEqual(h.storage.get('rt:room:' + roomId).seats.map(s => s.taintedSessionId), [null, null])
  const next = await h.tool('send_followup', { roomId, prompt: '继续' })
  assert.deepEqual(next.seats.map(s => s.sessionId), ['codex-1', 'pi-2'])
})

test('停止公开重试不污染重试的新会话和原先已亮牌的其他席位', async () => {
  const { h, end, ui } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  await end('codex-1', '已公开')
  await end('pi-2', '', 2000, 'cancelled')
  await ui('seat:retry', roomId, { roundNo: 1, seatId: 's2' })
  await h.tool('finish_round', { roomId, action: 'stop' })
  const key = 'rt:room:' + roomId
  const saved = h.storage.get(key).seats
  assert.equal(saved[1].sessionId, 'pi-3')
  assert.deepEqual(saved.map(s => s.taintedSessionId), [null, null])
  assert.deepEqual(saved.map(s => s.drainingBlindSessionId), [null, null])
  const storage = structuredClone(Object.fromEntries(h.storage))
  delete storage[key].seats[1].taintedSessionId
  const restart = setup({ storage, sessionLimits: { perDay: 0 } })
  const next = await restart.h.tool('send_followup', { roomId, prompt: '继续' })
  assert.deepEqual(next.seats.map(s => s.sessionId), ['codex-1', 'pi-3'])
})

test('无效工具来源、冲突房间、非法元数据和缺失输出轮次均不能聚焦', async () => {
  const { h, cardData, cardAction } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  await h.emit('session.needsUser', { session: { id: 'codex-1' }, reason: 'permission' })
  const tool = { name: 'send_followup', status: 'completed', input: { roomId, roundNo: 1 }, output: JSON.stringify({ roomId, roundNo: 1 }) }
  const focus = 'focus:seat:1:s1:'
  assert.equal((await cardData(tool)).actions[0].id, focus)
  for (const subject of [{ slot: 'file.preview' }, { id: 'other' }, { tool: { ...tool, name: 'get_room' } }, { tool: { ...tool, status: 'forged' } }]) {
    const page = await cardData(tool, subject)
    assert.match(JSON.stringify(page), /状态暂不可用/)
    assert.deepEqual(page.actions.map(a => a.id), ['open-list'])
  }
  for (const output of [
    'invalid', 'prefix ' + tool.output, '{}', JSON.stringify({ roomId: 'room_other', roundNo: 1 }),
    ...[undefined, 0, -1, 1.5, '1'].map(roundNo => JSON.stringify({ roomId, roundNo })),
    ...[null, { v: 2, action: 'discuss', roundNo: 1 }, { v: 1, action: 'create', roundNo: 1 },
      { v: 1, action: 'discuss', roundNo: 0 }].map(card => JSON.stringify({ roomId, roundNo: 1, card })),
  ]) {
    const invalid = { ...tool, output }
    const page = await cardData(invalid)
    assert.match(JSON.stringify(page), /无法从此次工具输出定位房间/)
    assert.deepEqual(page.actions.map(a => a.id), ['open-list'])
    assert.ok((await cardAction(focus, invalid)).error)
  }
  assert.equal(h.opened.length, 0)
})

test('工具卡拒绝输入输出动作或轮次冲突，旧版输出同样检查动作，归档卡拒绝聚焦', async () => {
  const { h, cardData, cardAction } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  await h.emit('session.needsUser', { session: { id: 'codex-1' }, reason: 'permission' })
  const focus = 'focus:seat:1:s1:'
  const makeTool = (name, input, action) => ({
    name, input: { roomId, ...input }, status: 'completed',
    output: JSON.stringify({ roomId, roundNo: 1, card: action && { v: 1, action, roundNo: 1 } }),
  })
  for (const tool of [
    makeTool('send_followup', { kind: 'cross_exam' }, 'discuss'),
    makeTool('finish_round', { action: 'stop' }, 'reveal'),
    makeTool('finish_round', { action: 'stop', roundNo: 2 }, 'stop'),
    makeTool('finish_round', { action: 'stop', roundNo: 2 }),
    makeTool('finish_round', { action: 'discuss' }),
    makeTool('send_followup', { kind: 'archive' }),
  ]) {
    const page = await cardData(tool)
    assert.deepEqual(page.actions.map(a => a.id), ['open-list'])
    assert.match(JSON.stringify(page), /无法从此次工具输出定位房间/)
    assert.ok((await cardAction(focus, tool)).error)
  }
  const archive = makeTool('finish_round', { action: 'archive' }, 'archive')
  assert.deepEqual((await cardData(archive)).actions.map(a => a.id), ['open-room'])
  assert.match((await cardAction(focus, archive)).error, /归档/)
  assert.equal(h.opened.length, 0)
})

test('主轮席位兼任主持时，工具卡精确跳转到等待中的总结并拒绝过期动作', async () => {
  const { h, end, cardData, cardAction } = setup()
  const result = await h.tool('create_room', roomArgs)
  const { roomId } = result
  const tool = { name: 'create_room', status: 'completed', input: roomArgs, output: JSON.stringify(result) }
  await end('codex-1', '甲')
  await end('pi-2', '乙')
  const input = { roomId, action: 'synthesize', chairSeat: 's1' }
  const summary = await h.tool('finish_round', input)
  const wait = () => h.emit('session.needsUser', { session: { id: 'codex-1' }, reason: 'permission' })
  await wait()
  const exec = h.storage.get(`rt:round:${roomId}:1`).synthesis.execId
  const id = `focus:synthesis:1:s1:${exec}`
  assert.equal((await cardData(tool)).actions[0].id, id)
  assert.equal((await cardData({ name: 'finish_round', status: 'completed', input, output: JSON.stringify(summary) })).actions[0].id, id)
  for (const stale of ['focus:seat:1:s1:', 'focus:synthesis:1:s1:', id.replace(':1:', ':2:'), id + 'x']) {
    assert.ok((await cardAction(stale, tool)).error)
  }
  assert.ok((await cardAction(id, tool)).notice)
  assert.deepEqual(h.opened.at(-1), { kind: 'session', id: 'codex-1' })
  await h.tool('finish_round', { roomId, action: 'stop' })
  await h.tool('finish_round', input)
  await wait()
  assert.ok((await cardAction(id, tool)).error)
  assert.equal(h.opened.length, 1)
})

test('活动推送与存储仅接受 doing 枚举值', async () => {
  const { h } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  await h.emit('session.activityChanged', { session: { id: 'codex-1', waiting: 1, doing: 'CANARY_PRIVATE' } })
  await h.advance(100)
  assert.equal(h.posted.find(p => p.message.type === 'seat:activity').message.doing, null)
  assert.equal(h.storage.get(`rt:round:${roomId}:1`).seats[0].doing, null)
  assert.doesNotMatch(JSON.stringify(h.posted), /CANARY_PRIVATE/)
})

test('待拍板计数仅统计顶层列表与表格数据，忽略代码、空结论和普通段落', () => {
  const count = vm.runInNewContext(readFileSync('src/main/utils.js', 'utf8') + '\ncountDecisionItems')
  for (const item of ['无', '暂无', '没有', '无需拍板', '无待拍板', 'none', 'N/A']) {
    assert.equal(count(item), 0)
    assert.equal(count('- ' + item), 0)
  }
  assert.equal(count('这是一段未列清单的正文。'), 0)
  assert.equal(count('1. 第一项\n   - 补充\n   1. 细节\n2. 第二项\n- 无'), 2)
  assert.equal(count('```md\n- 示例\n```\n~~~\n1. 示例\n~~~\n- 真问题'), 1)
  assert.equal(count('| 选项 | 理由 |\n|---|:---:|\n| A | x |\n| B | y |'), 2)
  assert.equal(count('```\n| 选项 | 理由 |\n|---|---|\n| A | x |\n```'), 0)
})
