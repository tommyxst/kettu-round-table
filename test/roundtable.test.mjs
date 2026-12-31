import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadPlugin, loadPluginFromSource } from '@kettuai/plugin-api/testing'

const project = { projectKey: 'a', projectName: '项目甲', projectPath: 'D:\\project-a' }
const agents = [
  { id: 'codex', name: 'Codex', state: 'ready', modes: [{ id: 'read-only' }], models: [{ id: '模型甲', efforts: ['high'] }] },
  { id: 'pi', name: 'Pi', state: 'ready', modes: [], models: [] },
]
const seats = [{ label: '架构', agent: 'codex', model: '模型甲', effort: 'high' }, { label: '测试', agent: 'pi' }]
const create = {
  type: 'room:create', title: '方案评审', mode: 'review', toolPolicy: 'brief_only',
  brief: { topic: '缓存应该放在哪里？' }, seats, startImmediately: true,
}
const fallback = 'roundtable-fallback'

function setup(options = {}, prelude = '') {
  const replies = {}
  const reads = []
  const sessions = agents.map(a => ({
    id: a.id, agent: a.id, mode: a.modes[0]?.id ?? null, state: 'ready', projectKey: null,
  }))
  const config = {
    now: 1000, sessions, workspace: { agents, projects: [project] },
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      assert.equal(name, 'start_session')
      return { data: { id: input.agent } }
    },
    sessionsRead({ id, limit }) {
      reads.push({ id, limit })
      return { turns: [{ assistant: replies[id] }] }
    },
    sessionsSend: ({ id }) => ({ id, delivered: 'sent' }),
    ...options,
  }
  const h = prelude ? loadPluginFromSource({
    manifest: JSON.parse(readFileSync('plugin.json', 'utf8')),
    source: prelude + '\n' + readFileSync('sh.kettu/main.js', 'utf8'),
  }, config) : loadPlugin('.', config)
  const messages = type => h.posted.map(p => p.message).filter(m => m.type === type)
  const last = type => messages(type).at(-1)
  const room = () => last('room').room
  const round = () => last('room').rounds.at(-1)
  const ui = async (type, fields = {}) => {
    const roomId = last('room')?.room.id
    await h.emit('ui.message', { view: 'roundtable', frame: 'test', params: {}, message: { type, roomId, roundNo: 1, ...fields } })
    return h.posted.at(-1)?.message
  }
  const start = async (fields = {}) => {
    const result = await ui('room:create', { ...create, ...fields })
    assert.equal(result.type, 'room', result.text)
  }
  const end = async (id, text, endedAt = 2000, outcome = 'end_turn') => {
    replies[id] = text
    await h.emit('session.turnEnded', {
      session: { id, lastTurn: { endedAt, outcome } }, outcome, durationMs: 900,
      usage: { inputTokens: 30, outputTokens: 12, estUsd: id === 'codex' ? 0.02 : null },
    })
  }
  const output = (sessionId, text, kind = 'reply', replace = false) =>
    h.emit('session.output', { sessionId, chunks: [{ kind, text, replace }] })
  const page = () => h.hook('view.data', { view: fallback, params: {} })
  return { h, ui, start, end, output, messages, last, room, round, page, reads, sessions }
}

test('建房校验席位、项目和题面，不能注入外部会话或提权', async () => {
  const { ui, h, start, room, last } = setup()
  for (const invalid of [
    { seats: seats.slice(0, 1) }, { seats: Array(5).fill(seats[0]) }, { mode: 'other' },
    { toolPolicy: 'scoped_review', projectKey: 'missing' }, { brief: { topic: ' ' } }, { maxRounds: 0 },
    { seats: [seats[0], { ...seats[1], agent: 'unknown' }] },
  ]) {
    assert.equal((await ui('room:create', { ...create, ...invalid })).tone, 'danger')
  }
  assert.equal(h.toolCalls.filter(c => c.name === 'start_session').length, 0)
  await start({ seats: seats.map(s => ({ ...s, sessionId: '外部', mode: 'full-access' })) })
  const inputs = h.toolCalls.filter(c => c.name === 'start_session').map(c => c.input)
  assert.equal(inputs.length, 2)
  assert.ok(inputs.every(i => i.project === null && !('role' in i)))
  assert.equal(inputs.find(i => i.agent === 'codex').mode, 'read-only')
  assert.ok(!('mode' in inputs.find(i => i.agent === 'pi')))
  assert.equal(room().seats[0].sessionId, 'codex')
  h.storage.delete('rt:index')
  h.storage.delete('rt:sessions')
  await ui('ui:init')
  assert.equal(last('index').activeRoomId, room().id)
  assert.equal(h.storage.get('rt:sessions').codex.roomId, room().id)
  assert.equal((await h.hook('session.beforeTool', { sessionId: '外部' })), undefined)
  assert.ok((await h.hook('session.beforeTool', { sessionId: 'codex' })).deny)
  assert.equal((await ui('room:create', create)).tone, 'danger')
})

test('目录同时支持文本和结构化数据，保留所有 Agent/Harness 信息、模型档位、模式与剩余额度', async () => {
  const text = [
    'codex: Codex (Codex), ready, current account; modes read-only, agent; models a [low, high; tiers: standard, fast], b [max]; limits 5 小时 41% left (read 12:00), 每周 90% left (read 12:00)',
    'pi: Pi (Pi), ready; models magpie/group/flash [off, high, max]',
    'antigravity: Google Antigravity (Google Antigravity), ready; modes default, auto; models neon [high, xhigh]',
    'codex~work: Codex Work (Codex), needs_sign_in; models gpt-6.3-astra [low, medium, high, xhigh, max, ultra, persistent]',
    'p1:opencode: OpenCode (OpenCode), ready; models deepseek [low, high]',
    'copilot: GitHub Copilot (GitHub Copilot), not_installed',
    'Roles:', 'explorer: 只读探查',
  ].join('\n')
  const { ui } = setup({
    workspace: {
      agents: [
        { id: 'codex', name: 'Codex', harness: 'codex', state: 'ready', default: true },
        { id: 'pi', name: 'Pi', harness: 'pi', state: 'ready', default: false },
        { id: 'codex~work', name: 'Codex Work', harness: 'codex', state: 'needs_sign_in', default: false },
      ],
      projects: [project],
    },
    toolsCall: () => ({ text }),
    usageLimits: [
      { agentId: 'antigravity', harnessId: 'antigravity', windows: [{ label: '每周', remainingPercent: 0 }] },
    ],
  })
  const { agents: catalogAgents } = await ui('catalog:refresh')
  const byId = Object.fromEntries(catalogAgents.map(a => [a.id, a]))
  assert.deepEqual(catalogAgents.map(a => a.id), ['codex', 'pi', 'codex~work', 'antigravity', 'p1:opencode', 'copilot'])
  assert.equal(byId.codex.harness, 'codex')
  assert.equal(byId.codex.harnessName, 'Codex')
  assert.equal(byId.codex.isDefault, true)
  assert.deepEqual(byId.codex.modes, ['read-only', 'agent'])
  assert.deepEqual(byId.codex.models.map(m => m.efforts), [['low', 'high'], ['max']])
  assert.equal(byId.codex.limitsSummary, '5 小时余 41% · 每周余 90%')
  assert.equal(byId.pi.models[0].id, 'magpie/group/flash')
  assert.equal(byId['codex~work'].harness, 'codex')
  assert.equal(byId['codex~work'].harnessName, 'Codex')
  assert.equal(byId['codex~work'].state, 'needs_sign_in')
  assert.deepEqual(byId['codex~work'].models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
  assert.equal(byId.antigravity.harness, 'antigravity')
  assert.deepEqual(byId.antigravity.models[0].efforts, ['high', 'xhigh'])
  assert.equal(byId.antigravity.limitsSummary, '每周余 0%')
  assert.equal(byId['p1:opencode'].harnessName, 'OpenCode')
  assert.deepEqual(byId['p1:opencode'].models[0].efforts, ['low', 'high'])
  assert.equal(byId.copilot.state, 'not_installed')
  const structured = await setup({ toolsCall: () => ({ data: { agents } }) }).ui('catalog:refresh')
  assert.deepEqual(structured.agents[0].models[0].efforts, ['high'])
})

test('盲答逐条隐藏，拒绝按编号偷看，全员回复后自动亮牌，重复事件不重复计费', async () => {
  const { h, start, ui, end, output, round, room, messages, reads, page } = setup()
  await start()
  await output('codex', '不可见')
  await output('外部', '外部信息')
  await h.advance(200)
  await end('外部', '外部信息')
  await end('codex', '开场\n\n## 核心结论\n不可见\n## 证据\n细节')
  await end('codex', '重复')
  const hidden = round().seats[0]
  assert.equal(hidden.replyStatus, 'replied')
  for (const key of ['bodyId', 'summary', 'bodyPreview', 'stance']) assert.ok(!(key in hidden))
  const bodyId = h.storage.get('rt:round:' + room().id + ':1').seats[0].bodyId
  assert.equal((await ui('body:load', { bodyId })).tone, 'danger')
  assert.equal(messages('seat:stream').length, 0)
  assert.doesNotMatch(JSON.stringify([h.posted, await page(), h.notices]), /不可见|外部信息/)
  assert.deepEqual(reads, [{ id: 'codex', limit: 1 }])
  await end('pi', '首段\n\n第二段')
  assert.equal(round().settledOutcome, 'revealed')
  assert.deepEqual(round().seats.map(t => t.summary), ['不可见', '首段'])
  assert.match((await ui('body:load', { bodyId })).text, /细节/)
  assert.deepEqual(room().totals, { inputTokens: 60, outputTokens: 24, estUsd: 0.02, partialCost: true })
  assert.equal(h.storage.get('rt:index').activeRoomId, null)
  await h.clickNotice(h.notices[0].id)
  assert.equal(h.opened.at(-1).params.roomId, room().id)
})

for (const reveal of [true, false]) {
  test(reveal ? '提前亮牌只公开已回复的席位' : '普通停止后迟到回复和巡检都不会亮牌', async () => {
    const { h, ui, start, end, round, reads } = setup()
    await start()
    await end('codex', '第一条')
    await ui(reveal ? 'round:reveal' : 'exec:stop')
    await end('pi', '迟到')
    await h.advance(600000)
    await ui('room:open')
    assert.equal(round().settledOutcome, reveal ? 'early_revealed' : 'stopped')
    assert.equal(!!round().seats[0].bodyId, reveal)
    assert.equal(round().seats[1].replyStatus, 'cancelled')
    assert.equal(reads.length, 1)
    assert.deepEqual(h.sessionActions, [{ call: 'sessions.stop', options: { id: 'pi' } }])
  })
}

test('已收回复不会被后续错误或超时覆盖，独立重试可停止', async () => {
  const { h, start, ui, end, round } = setup()
  await start()
  await end('codex', '已保存')
  await h.emit('session.needsUser', { session: { id: 'codex' }, reason: 'error' })
  await h.advance(301000)
  assert.equal(round().seats[0].summary, '已保存')
  assert.equal(round().seats[1].replyStatus, 'failed')
  await ui('seat:retry', { seatId: 's2' })
  const { execId } = round().seats[1]
  assert.ok(execId)
  await ui('exec:stop', { execId })
  assert.equal(round().seats[1].replyStatus, 'cancelled')
  assert.equal(round().settledOutcome, 'revealed')
  assert.equal(round().seats[0].summary, '已保存')
})

test('提前亮牌后单独生成总结，推送公开正文，停止后保留主轮结果', async () => {
  const { h, start, ui, end, round, output, last } = setup()
  await start()
  await end('codex', '保留意见')
  await ui('round:reveal')
  await ui('round:synthesize', { chairSeatId: 's1' })
  const { execId } = round().synthesis
  assert.ok(execId)
  assert.match(h.sessionActions.at(-1).options.text, /少数派保留意见/)
  await output('codex', '总结片段')
  await h.advance(100)
  assert.equal(last('seat:stream').execId, execId)
  await ui('exec:stop', { execId })
  await end('codex', '迟到的总结', 3000)
  assert.equal(round().synthesis.replyStatus, 'cancelled')
  assert.equal(round().settledOutcome, 'early_revealed')
  assert.equal(h.sessionActions.at(-1).options.id, 'codex')
})

test('交叉质疑使用匿名发言，过滤跨轮重复结束事件，保留新一轮用量', async () => {
  const { h, start, ui, end, round, reads, sessions } = setup()
  await start()
  await Promise.all([end('codex', '发言甲'), end('pi', '发言乙')])
  sessions[0].lastTurn = { endedAt: 2500 }
  await ui('round:start', { kind: 'cross_exam' })
  assert.equal(round().roundNo, 2)
  const prompt = h.sessionActions.at(-1).options.text
  assert.match(prompt, /席位 A.*发言甲.*席位 B.*发言乙/)
  assert.doesNotMatch(prompt, /架构|测试/)
  await end('codex', '旧发言', 2500)
  await end('pi', '旧发言', 2000)
  assert.equal(reads.length, 2)
  await end('codex', '质疑', 3000)
  assert.equal(round().seats[0].summary, '质疑')
  assert.equal(round().seats[1].replyStatus, 'pending')
})

test('只拦截自有会话，按目录边界核验全部路径，拒绝敏感文件和命令', async () => {
  const { h, start, ui } = setup()
  await start({ toolPolicy: 'scoped_review', projectKey: 'a' })
  assert.equal(h.toolCalls.find(c => c.name === 'start_session').input.project, project.projectPath)
  const hook = (paths, extra = {}, event = 'session.beforeTool') =>
    h.hook(event, { sessionId: 'codex', request: { kind: 'read', paths, command: null, ...extra } })
  for (const path of [
    'D:\\project-b\\x', 'd:/project-a2/test', '../x', 'src\\..\\a', '.env', '.env.local',
    'cert.pem', 'secrets.KEY', '.git\\config', '\\\\server\\file', '\\\\?\\D:\\project-a\\x', 'NUL',
    '.ssh/config', 'id_rsa.pub', 'd:other', 'src/a.txt:stream', 'src/credentials.json',
  ]) assert.ok((await hook(['src/main.js', path])).deny, path)
  assert.equal(await hook(['d:/PROJECT-a/src/a.js']), undefined)
  assert.equal(await hook(['src'], { kind: 'search' }), undefined)
  assert.ok((await hook(['src'], { command: '命令' })).deny)
  assert.ok((await hook(['src'], { kind: 'edit' })).deny)
  assert.ok((await hook([])).ask)
  assert.ok((await hook(['.'], { kind: 'search' })).ask)
  assert.ok((await hook([], {}, 'session.permissionRequested')).deny)
  await ui('seat:unbind', { seatId: 's1' })
  assert.equal(await hook(['.env']), undefined)
})

test('公开轮只推送自己的回复，合并增量并处理整段替换，活动消息节流', async () => {
  const { h, output, start, messages, last } = setup()
  await start({ mode: 'discussion' })
  await output('外部', '无关')
  await output('codex', '思考', 'thinking')
  await output('codex', '日志', 'tool')
  await output('codex', '草稿')
  await output('codex', '修改', 'reply', true)
  await output('codex', '后')
  for (const doing of ['read', 'writing']) await h.emit('session.activityChanged', { session: { id: 'codex', doing } })
  await h.advance(100)
  assert.equal(messages('seat:stream').length, 1)
  assert.equal(last('seat:stream').text, '修改后')
  assert.equal(last('seat:stream').replace, true)
  assert.equal(messages('seat:activity').length, 1)
  assert.equal(last('seat:activity').doing, 'writing')
})

test('等待确认暂停运行计时，重复通知不延长 15 分钟上限，错误立即结算', async () => {
  const { h, start, room, round } = setup()
  await start()
  const wait = () => h.emit('session.needsUser', { session: { id: 'codex' }, reason: 'permission' })
  await wait()
  await h.emit('session.needsUser', { session: { id: 'pi' }, reason: 'error' })
  assert.equal(round().seats[1].replyStatus, 'failed')
  await h.advance(600000)
  await wait()
  assert.equal(round().seats[0].sessionStatus, 'waiting_user')
  await h.advance(300000)
  assert.equal(round().seats[0].replyStatus, 'failed')
  assert.equal(h.storage.get('rt:room:' + room().id).activeRound, null)
  assert.equal(h.sessionActions.at(-1).options.id, 'codex')
})

test('题面按轮冻结，长材料和密集转义后的提示词仍在 6 万字符内', async () => {
  const { h, ui, start, end } = setup()
  await start({ brief: { topic: '最初问题', evidence: [{ label: '材料', content: '中"\\'.repeat(18000) }] } })
  await ui('brief:update', { brief: { topic: '下轮问题' } })
  await end('codex', '正文"\\'.repeat(4000))
  await end('pi', '第二条')
  await ui('round:synthesize', { chairSeatId: 's2' })
  const prompt = h.sessionActions.at(-1).options.text
  assert.ok(prompt.length <= 60000)
  assert.match(prompt, /已截断/)
  assert.match(prompt, /最初问题/)
  assert.doesNotMatch(prompt, /下轮问题/)
  const block = prompt.match(/<([a-f0-9]{24})>\n(.+)\n<\/\1>$/)
  assert.equal(JSON.parse(block[2]).peers.length, 2)
})

test('原生降级页共用命令，支持亮牌、总结全文、归档和删除', async () => {
  const { h, page, start, ui, end, room } = setup()
  assert.ok((await page()).blocks[0].empty)
  await start()
  const action = name => h.hook('view.action', { view: fallback, params: { roomId: room().id }, action: name })
  await end('codex', '可公开摘要')
  assert.ok((await page()).actions.some(a => a.id === 'reveal'))
  await action('reveal')
  assert.match(JSON.stringify(await page()), /可公开摘要/)
  await action('sum-s1')
  await end('codex', '完整总结\n\n末段内容', 3000)
  assert.match(JSON.stringify(await page()), /末段内容/)
  await action('archive')
  assert.equal(room().archived, true)
  await ui('room:delete')
  assert.equal([...h.storage.keys()].filter(k => /^rt:(room|body|round):/.test(k)).length, 0)
})

test('复用与归档前确认会话未漂移，静音只影响下一轮', async () => {
  const { h, start, end, ui, sessions, round } = setup()
  await start({ mode: 'discussion' })
  await ui('seat:toggle_mute', { seatId: 's2', muted: true })
  assert.equal(round().seats.length, 2)
  await end('codex', '完成')
  await end('pi', '完成')
  sessions[0].mode = 'agent'
  assert.equal((await ui('round:start', { kind: 'discuss' })).tone, 'danger')
  assert.equal((await ui('room:archive', { archiveSessions: true })).tone, 'danger')
  assert.equal(h.sessionActions.length, 0)
  sessions[0].mode = 'read-only'
  await ui('round:start', { kind: 'discuss' })
  assert.equal(round().seats.length, 1)
  await end('codex', '第二轮', 3000)
  await ui('room:archive', { archiveSessions: true })
  assert.equal(h.sessionActions.filter(c => c.call === 'sessions.archive').length, 2)
})

test('并发额度不足时不创建空房间，也不启动部分席位', async () => {
  const { ui, h } = setup({ sessionLimits: { atOnce: 1 } })
  assert.equal((await ui('room:create', create)).tone, 'danger')
  assert.deepEqual(h.storage.get('rt:index').rooms, [])
  assert.ok(!h.toolCalls.some(c => c.name === 'start_session'))
})

test('确认恢复后只扣除实际运行时间，巡检能补收遗漏的结束事件', async () => {
  const { h, start, end, sessions, round } = setup()
  await start()
  await h.advance(120000)
  await h.emit('session.needsUser', { session: { id: 'codex' }, reason: 'permission' })
  await end('pi', '等待巡检收取', null)
  sessions[1].lastTurn = { endedAt: 9000, outcome: 'end_turn', durationMs: 8000 }
  await h.advance(360000)
  assert.equal(round().seats[1].replyStatus, 'replied')
  await h.emit('session.activityChanged', { session: { id: 'codex', state: 'running', waiting: 0 } })
  await h.advance(120000)
  assert.equal(round().seats[0].replyStatus, 'pending')
  await h.advance(60000)
  assert.equal(round().seats[0].replyStatus, 'failed')
  assert.equal(round().seats[1].summary, '等待巡检收取')
})

test('停止后尚有后台工作时保留巡检，确认空闲再结束，普通停止始终不亮牌', async () => {
  const { h, start, ui, end, sessions, round, room } = setup()
  await start()
  await end('codex', '仍须保密')
  sessions[1].background = { commands: 1 }
  await ui('exec:stop')
  assert.equal(round().seats[1].sessionStatus, 'stop_unknown')
  assert.equal(h.storage.get('rt:index').activeRoomId, room().id)
  sessions[1].background = null
  await h.advance(60000)
  assert.equal(h.storage.get('rt:index').activeRoomId, null)
  assert.equal(round().settledOutcome, 'stopped')
  assert.equal(round().seats[0].visibility, 'hidden')
  const retryErr = await ui('seat:retry', { roomId: room().id, roundNo: 1, seatId: 's2' })
  assert.equal(retryErr.tone, 'danger')
})

test('流式回复按 entry 独立累计，单段 replace 不会清掉其他片段', async () => {
  const { h, start, ui, messages } = setup()
  await start({ mode: 'discussion' })
  await h.emit('session.output', {
    sessionId: 'codex',
    chunks: [
      { entry: 'e1', kind: 'reply', text: '第一段。' },
      { entry: 'e2', kind: 'reply', text: '草稿' },
      { entry: 'e2', kind: 'reply', text: '第二段。', replace: true },
    ],
  })
  await h.advance(100)
  const streams = messages('seat:stream')
  assert.equal(streams.length, 1)
  assert.equal(streams[0].text, '第一段。第二段。')
  assert.equal(streams[0].replace, true)
  const openMsg = await ui('room:open', { roomId: h.storage.get('rt:index').rooms[0].id })
  assert.equal(openMsg.open, true)
  assert.ok(messages('room').some(m => m.open === false))
})

test('会话休眠为 closed 后仍可正常追问，多轮总结包含之前各轮已公开回复', async () => {
  const sentPrompts = []
  const { start, end, ui, sessions, round } = setup({
    sessionsSend({ id, text }) {
      sentPrompts.push({ id, text })
      return { id, delivered: 'sent' }
    },
  })
  await start({ mode: 'discussion' })
  await end('codex', '第一轮架构意见')
  await end('pi', '第一轮体验意见')
  sessions[0].state = 'closed'
  sessions[0].mode = null
  sessions[1].state = 'closed'
  const r2 = await ui('round:start', { kind: 'discuss', targetSeatIds: ['s2'], userPrompt: '只追问 Pi' })
  assert.equal(r2.type, 'room')
  assert.equal(round().roundNo, 2)
  assert.equal(round().seats.length, 1)
  await end('pi', '第二轮追问补充', 3000)
  await ui('round:synthesize', { roundNo: 2, chairSeatId: 's1' })
  const synthPrompt = sentPrompts.at(-1).text
  assert.match(synthPrompt, /第一轮架构意见/)
  assert.match(synthPrompt, /第二轮追问补充/)
})

const toolNames = ['list_rooms', 'create_room', 'get_room', 'send_followup', 'finish_round']
const roomArgs = { title: create.title, topic: create.brief.topic }

test('工具清单声明权限，所有参数仅用 Kettu 支持的基础类型', () => {
  const manifest = JSON.parse(readFileSync('plugin.json', 'utf8')).extensions['sh.kettu']
  assert.ok(manifest.permissions.includes('tools'))
  assert.deepEqual(manifest.tools.map(t => t.name).sort(), [...toolNames].sort())
  for (const { name, inputSchema } of manifest.tools) {
    assert.match(name, /^[a-z][a-z0-9_]{0,23}$/)
    assert.equal(inputSchema.type, 'object')
    for (const arg of Object.values(inputSchema.properties)) {
      assert.ok(['string', 'number', 'integer', 'boolean'].includes(arg.type))
      assert.ok(Object.keys(arg).every(k => ['type', 'description', 'enum', 'minimum', 'maximum'].includes(k)))
    }
    for (const key of inputSchema.required ?? []) assert.ok(key in inputSchema.properties)
  }
})

test('list_rooms 默认不查目录，按需列出项目、额度和每个智能体的前 8 个模型', async () => {
  const models = Array.from({ length: 12 }, (_, i) => ({ id: 'm' + i, efforts: ['low', 'high'] }))
  const { h } = setup({
    toolsCall: () => ({ data: [{ ...agents[0], models }] }),
    usageLimits: [{ agentId: 'codex', windows: [{ label: '每周', remainingPercent: 60 }] }],
    sessionLimits: { atOnce: 3 },
  })
  assert.deepEqual(await h.tool('list_rooms', {}), { activeRoomId: null, rooms: [] })
  assert.equal(h.toolCalls.length, 0)
  const { catalog } = await h.tool('list_rooms', { includeCatalog: true })
  assert.deepEqual(catalog.projects, [project])
  assert.equal(catalog.limits.atOnce, 3)
  assert.deepEqual(catalog.agents[0], {
    id: 'codex', name: 'Codex', state: 'ready', limitsSummary: '每周余 60%',
    models: models.slice(0, 8).map(m => ({ ...m, label: m.id })),
  })
})

test('create_room 默认按优先顺序自动选席、派发首轮并打开圆桌页', async () => {
  const available = [
    { id: 'other', name: '其他', state: 'ready' }, agents[1],
    { id: 'antigravity', name: 'Antigravity', state: 'ready', models: [{ id: '模型乙', efforts: ['max'] }] },
    agents[0],
  ]
  const { h, last, room, round, reads } = setup({
    workspace: { agents: available },
    toolsCall: ({ name, input }) => name === 'list_agents' ? { data: available } : { data: { id: input.agent } },
  })
  const result = await h.tool('create_room', { ...roomArgs, evidence: '材料正文' }, { session: '外部' })
  assert.deepEqual(result, {
    roomId: room().id, title: create.title, mode: 'discussion', toolPolicy: 'brief_only', status: 'running', roundNo: 1,
    seats: [
      { seatId: 's1', label: 'Codex', agent: 'codex', model: '模型甲', effort: 'high', sessionId: 'codex' },
      { seatId: 's2', label: 'Antigravity', agent: 'antigravity', model: '模型乙', effort: 'max', sessionId: 'antigravity' },
      { seatId: 's3', label: 'Pi', agent: 'pi', model: null, effort: null, sessionId: 'pi' },
    ],
  })
  assert.deepEqual(room().brief.evidence, [{ id: 'E01', label: '参考材料', content: '材料正文' }])
  assert.equal(room().maxRounds, 6)
  assert.equal(round().kind, 'discuss')
  assert.equal(last('room').open, true)
  assert.equal(h.opened.at(-1).view, 'roundtable')
  assert.equal(h.opened.at(-1).params.roomId, result.roomId)
  assert.equal(reads.length, 0)
  const index = await h.tool('list_rooms', {})
  assert.equal(index.activeRoomId, result.roomId)
  assert.equal(index.rooms[0].id, result.roomId)
  await assert.rejects(h.tool('create_room', roomArgs), /先结束/)
})

test('create_room 支持简写、JSON 席位和材料，可只建房不开页', async () => {
  const { h, room, last } = setup()
  const draft = await h.tool('create_room', {
    ...roomArgs, startImmediately: false, openView: false,
    seats: 'codex:模型甲:high:关注成本:拆分估算;\n pi', goals: '降低成本', constraints: '不涨价',
  })
  assert.equal(draft.status, 'idle')
  assert.equal(draft.roundNo, 0)
  assert.equal(h.opened.length, 0)
  assert.equal(last('room').open, false)
  assert.ok(!h.toolCalls.some(c => c.name === 'start_session'))
  assert.equal(room().seats[0].personaPrompt, '关注成本:拆分估算')
  assert.equal(room().brief.goals, '降低成本')
  assert.equal(room().brief.constraints, '不涨价')
  const evidence = [{ label: '报告', content: '内容' }]
  await h.tool('create_room', {
    ...roomArgs, mode: 'review', seats: JSON.stringify(seats), evidence: JSON.stringify(evidence),
    projectKey: project.projectKey, toolPolicy: 'scoped_review',
  })
  assert.deepEqual(room().brief.evidence, [{ id: 'E01', ...evidence[0] }])
  assert.equal(room().maxRounds, 4)
  assert.equal(room().projectKey, project.projectKey)
  assert.deepEqual(room().seats.map(s => s.label), ['架构', '测试'])
})

test('create_room 拒绝就绪智能体不足、错误格式、缺少项目和超限轮数', async () => {
  const one = agents.slice(0, 1)
  const single = setup({ workspace: { agents: one }, toolsCall: () => ({ data: one }) })
  await assert.rejects(single.h.tool('create_room', roomArgs), /至少需要 2 个/)
  const { h } = setup()
  for (const [args, error] of [
    [{ seats: '[{' }, /席位.*JSON/], [{ evidence: '[{' }, /参考材料.*JSON/],
    [{ toolPolicy: 'scoped_review' }, /项目/], [{ maxRounds: 13 }, /轮数/],
  ]) await assert.rejects(h.tool('create_room', { ...roomArgs, ...args }), error)
  assert.deepEqual((await h.tool('list_rooms', {})).rooms, [])
})

test('get_room 盲答期不泄露正文或编号，亮牌后可读回复和五段式总结，单条最多 12000 字', async () => {
  const { h, end } = setup()
  const { roomId } = await h.tool('create_room', { ...roomArgs, mode: 'review', seats: JSON.stringify(seats) })
  const get = (includeFullText = true) => h.tool('get_room', { roomId, includeFullText })
  await end('codex', '保密观点' + '甲'.repeat(13000))
  const hidden = await get()
  assert.doesNotMatch(JSON.stringify(hidden), /保密观点/)
  for (const task of hidden.rounds[0].seats) {
    assert.equal(task.visibility, 'hidden')
    for (const key of ['bodyId', 'bodyPreview', 'summary', 'text', 'stance']) assert.ok(!(key in task))
  }
  await h.tool('finish_round', { roomId, action: 'reveal' })
  const revealed = (await get(false)).rounds[0]
  assert.equal(revealed.settledOutcome, 'early_revealed')
  assert.match(revealed.seats[0].summary, /保密观点/)
  assert.ok(!('text' in revealed.seats[0]))
  assert.equal((await get()).rounds[0].seats[0].text.length, 12000)
  const result = await h.tool('finish_round', { roomId, action: 'synthesize', chairSeat: '测试' })
  assert.equal(result.status, 'running')
  assert.equal(h.sessionActions.at(-1).options.id, 'pi')
  assert.match(h.sessionActions.at(-1).options.text, /少数派保留意见/)
  await end('pi', '五段总结' + '乙'.repeat(13000), 3000)
  assert.equal((await get()).rounds[0].synthesis.text.length, 12000)
  assert.ok(!('text' in (await get(false)).rounds[0].synthesis))
})

test('send_followup 按名称或编号定向提问，匿名质疑支持多席和按轮读取', async () => {
  const { h, end, round } = setup()
  const { roomId } = await h.tool('create_room', { ...roomArgs, seats: JSON.stringify(seats), startImmediately: false })
  const send = args => h.tool('send_followup', { roomId, ...args })
  await assert.rejects(send({ prompt: ' ' }), /追问/)
  await assert.rejects(send({ prompt: '问题', targetSeats: '架构,未知' }), /未知/)
  await send({ prompt: '怎么设计？', targetSeats: '架构' })
  assert.deepEqual(round().seats.map(s => s.seatId), ['s1'])
  await end('codex', '建议一')
  await send({ prompt: '怎么验证？', targetSeats: 's2', blind: true })
  assert.equal(round().blind, true)
  assert.deepEqual(round().seats.map(s => s.seatId), ['s2'])
  await end('pi', '建议二')
  const sent = await send({ kind: 'cross_exam', targetSeats: '架构;s2' })
  assert.equal(sent.roundNo, 3)
  assert.equal(round().seats.length, 2)
  assert.match(h.sessionActions.at(-1).options.text, /席位 A.*建议二/)
  const single = await h.tool('get_room', { roomId, roundNo: 2, includeFullText: true })
  assert.deepEqual(single.rounds.map(r => r.roundNo), [2])
  assert.equal(single.rounds[0].seats[0].text, '建议二')
  assert.equal((await h.tool('get_room', { roomId })).rounds.length, 3)
})

test('finish_round 自动跳过忙碌席位，支持停止总结和连同会话归档', async () => {
  const { h, end, sessions, round } = setup()
  const { roomId } = await h.tool('create_room', roomArgs)
  const finish = (action, args) => h.tool('finish_round', { roomId, action, ...args })
  await end('codex', '意见甲')
  await end('pi', '意见乙')
  sessions[0].state = 'running'
  await finish('synthesize')
  assert.equal(round().synthesis.chairSeatId, 's2')
  assert.equal((await finish('stop')).status, 'idle')
  assert.equal(round().synthesis.replyStatus, 'cancelled')
  sessions[0].state = 'ready'
  assert.equal((await finish('archive', { archiveSessions: true })).status, 'archived')
  assert.equal(h.sessionActions.filter(a => a.call === 'sessions.archive').length, 2)
})

test('所有圆桌工具先拦截自建席位，外部会话仍能管理讨论', async () => {
  const { h } = setup()
  const { roomId, seats } = await h.tool('create_room', roomArgs, { session: '外部' })
  for (const name of toolNames) {
    await assert.rejects(h.tool(name, {}, { session: seats[0].sessionId }), /圆桌席位会话不能调用圆桌管理工具/)
  }
  const result = await h.tool('get_room', { roomId }, { session: '外部' })
  assert.equal(result.status, 'running')
})

test('新席位在启动结果返回前调用工具，登记完成后仍会被拦截', async () => {
  let attempt
  const { h } = setup({
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      if (input.agent === 'codex') {
        attempt = assert.rejects(h.tool('list_rooms', {}, { session: 'codex' }), /圆桌席位会话不能调用/)
      }
      return { data: { id: input.agent } }
    },
  })
  await h.tool('create_room', roomArgs)
  assert.ok(attempt)
  await attempt
})

test('打断盲答后仅派发给未静音席位，上一轮已交回复保持隐藏', async () => {
  const { h, ui, end, round } = setup()
  const { roomId } = await h.tool('create_room', { ...roomArgs, mode: 'review' })
  await end('codex', '未亮牌的内容')
  await ui('seat:toggle_mute', { seatId: 's2', muted: true })
  const args = { roomId, prompt: '换个问题' }
  await assert.rejects(h.tool('send_followup', args), /先结束/)
  const result = await h.tool('send_followup', { ...args, interruptRunning: true })
  assert.equal(result.roundNo, 2)
  assert.deepEqual(round().seats.map(s => s.seatId), ['s1'])
  const view = await h.tool('get_room', { roomId, includeFullText: true })
  assert.equal(view.rounds[0].settledOutcome, 'stopped')
  assert.doesNotMatch(JSON.stringify(view), /未亮牌的内容/)
})

const workspaceRoot = '/roundtables'
const newProject = { ...create, requestId: 'req1', workspaceMode: 'new', projectName: '共享讨论项目' }
const registered = ({ path, name }) => ({
  outcome: 'added', added: true, project: { path, name, projectKey: 'new-key', projectName: name },
})
const tick = () => new Promise(resolve => setImmediate(resolve))

function workspaceSetup(options = {}, collisions = 0) {
  const available = [{ ...agents[0], models: [{ id: '模型甲', efforts: ['high', 'low', 'minimal'] }] }, agents[1]]
  const sessions = agents.map(a => ({ id: a.id, agent: a.id, state: 'ready', projectKey: 'new-key' }))
  sessions.push({ id: 'namer', agent: 'codex', state: 'ready', projectKey: null })
  // 仅模拟目录碰撞，正常写入仍走官方测试宿主。记录所有文件操作以验证存量仓零写入。
  const prelude = [
    'const hostCall = kettu.call',
    'let collisions = ' + collisions,
    'kettu.call = async (call, ...args) => {',
    '  if (call.startsWith("files.")) console.log(JSON.stringify({call,...args[0]}))',
    '  if (call === "files.mkdir" && collisions-- > 0) return {created:false}',
    '  return hostCall(call,...args)',
    '}',
  ].join('\n')
  const env = setup({
    settings: { workspaceRoot }, sessions, projectsAdd: registered,
    toolsCall: ({ name, input }) => name === 'list_agents' ? { data: available }
      : { data: { id: input.title === '生成圆桌项目名称' ? 'namer' : input.agent } },
    ...options,
  }, prelude)
  const { h } = env
  const files = () => h.logs.map(log => JSON.parse(log.text))
  const starts = () => h.toolCalls.filter(c => c.name === 'start_session').map(c => c.input)
  const read = path => h.files.text({ setting: 'workspaceRoot', path: env.room().workspaceDirName + '/' + path })
  return { ...env, files, starts, read }
}

test('工作区权限最小化，设置变化更新目录，MCP 仅报告已配置状态', async () => {
  const manifest = JSON.parse(readFileSync('plugin.json', 'utf8')).extensions['sh.kettu']
  assert.deepEqual(manifest.permissions.filter(p => /^(files\.|projects\.add|process\.|models\.)/.test(p)).sort(),
    ['files.write', 'projects.add'])
  assert.ok(manifest.settings.some(s => s.key === 'workspaceRoot' && s.type === 'folder'))
  const { h, ui, last } = setup()
  assert.equal((await ui('catalog:refresh')).workspaceRoot, null)
  assert.equal((await h.tool('list_rooms', { includeCatalog: true })).catalog.workspaceRootConfigured, false)
  h.setSetting('workspaceRoot', workspaceRoot)
  await h.emit('settings.changed', { key: 'workspaceRoot' })
  assert.equal(last('catalog').workspaceRoot, workspaceRoot)
  const { catalog } = await h.tool('list_rooms', { includeCatalog: true })
  assert.equal(catalog.workspaceRootConfigured, true)
  assert.ok(!('workspaceRoot' in catalog))
})

test('独占目录最多尝试 3 次，仅写白名单文件，显示名和材料编号不能影响路径', async () => {
  for (const n of [2, 3]) {
    const { h, ui, room, files, read, starts } = workspaceSetup({}, n)
    const result = await ui('room:create', { ...newProject, projectName: '../显示名',
      brief: { topic: '讨论', evidence: [{ id: '../file', label: '参考', content: '内容' }] } })
    const dirs = files().filter(f => f.call === 'files.mkdir')
    assert.equal(dirs.length, 3)
    assert.equal(new Set(dirs.map(d => d.path)).size, 3)
    assert.ok(dirs.every(d => /^rt-[a-f0-9]{12}$/.test(d.path)))
    if (n === 3) {
      assert.equal(result.status, 'failed')
      assert.equal(h.projectAdditions.length, 0)
      assert.equal(starts().length, 0)
      continue
    }
    assert.equal(result.type, 'room', result.message)
    const dir = dirs.at(-1).path
    assert.equal(room().workspaceDirName, dir)
    assert.equal(room().projectPath, workspaceRoot + '/' + dir)
    assert.equal(room().toolPolicy, 'scoped_review')
    assert.ok(files().every(f => f.setting === 'workspaceRoot' && !('project' in f)))
    assert.ok(files().filter(f => f.call === 'files.write').every(f => f.mode === 'replace'))
    assert.deepEqual(room().workspaceFiles.slice().sort(), ['brief.md', 'evidence/E01.md'])
    assert.match(read('evidence/E01.md'), /内容/)
    assert.ok(starts().every(s => s.project === room().projectPath && /brief\.md/.test(s.prompt) && /E01\.md/.test(s.prompt)))
    await ui('brief:update', { brief: { topic: '新题目', evidence: [{ label: '新证据', content: '新材料' }] } })
    assert.match(read('brief.md'), /新题目/)
    assert.match(read('evidence/E01.md'), /新材料/)
    await ui('brief:update', { brief: { topic: '移除材料' } })
    assert.deepEqual(room().workspaceFiles, ['brief.md'])
    assert.doesNotMatch(read('evidence/E01.md'), /新材料/)
  }
})

test('根目录为空、与存量项目相同或互相包含时拒绝建房，不起名、不写文件', async () => {
  for (const root of ['', 'd:/PROJECT-a/', 'D:\\project-a\\rt', '/parent', '/parent/../other']) {
    const { ui, files, starts, h } = workspaceSetup({ settings: { workspaceRoot: root },
      workspace: { agents, projects: [project, { ...project, projectPath: '/parent/repo', archived: true }] } })
    const result = await ui('room:create', { ...newProject, projectName: '' })
    assert.equal(result.status, 'failed', root)
    assert.equal(files().length + starts().length + h.projectAdditions.length, 0)
  }
})

test('存量项目与无项目都不写任何文件，MCP 兼容 projectKey 与旧权限参数', async () => {
  for (const args of [{}, { workspaceMode: 'none' }, { projectKey: 'a' },
    { projectKey: 'a', toolPolicy: 'scoped_review' }, { workspaceMode: 'existing', projectKey: 'a' }]) {
    const { h, ui, end, room, files, starts } = workspaceSetup()
    await h.tool('create_room', { ...roomArgs, ...args })
    assert.equal(room().workspaceMode, args.projectKey ? 'existing' : 'none')
    assert.equal(room().workspaceDirName, null)
    assert.ok(starts().every(s => s.project === (args.projectKey ? project.projectPath : null)))
    await ui('brief:update', { brief: { topic: '更新题面' } })
    await end('codex', '已公开')
    await end('pi', '已公开')
    assert.deepEqual(room().workspaceFiles, [])
    assert.deepEqual(files(), [])
    assert.deepEqual(h.projectAdditions, [])
  }
})

test('命名使用首席最低档，支持清洗系统提示行和空格，期间禁用工具且不占全局锁，收卷后立即归档', async () => {
  const { h, ui, end, last, starts, room } = workspaceSetup()
  const request = ui('room:create', { ...newProject, projectName: '' })
  await tick()
  assert.equal(last('workspace:pending').status, 'naming')
  const [first] = starts()
  assert.equal(first.agent, 'codex')
  assert.equal(first.model, '模型甲')
  assert.equal(first.effort, 'minimal')
  assert.equal(first.project, null)
  assert.equal(first.report, false)
  for (const hook of ['session.beforeTool', 'session.permissionRequested']) {
    assert.ok((await h.hook(hook, { sessionId: 'namer', request: { kind: 'read', paths: ['a'] } })).deny)
  }
  await assert.rejects(h.tool('list_rooms', {}, { session: 'namer' }), /不能调用/)
  assert.deepEqual((await h.tool('list_rooms', {})).rooms, [])
  await end('namer', '[Codex 配置警告]\n\n「Redis 缓存评审」')
  await request
  assert.equal(room().projectName, 'Redis 缓存评审')
  assert.equal(h.projectAdditions[0].name, 'Redis 缓存评审')
  assert.ok(!h.storage.get('rt:sessions').namer)
  assert.ok(h.sessionActions.some(a => a.call === 'sessions.archive' && a.options.id === 'namer'))
})

test('命名超时、报错、空回复或剩余额度仅够席位时回退，临时会话清理，迟到回复无效', async () => {
  for (const reason of ['timeout', 'error', 'empty', 'quota']) {
    const { h, ui, end, starts, room } = workspaceSetup(reason === 'quota' ? { sessionLimits: { perDay: 2 } } : {})
    const request = ui('room:create', { ...newProject, title: '【缓存】讨论！', projectName: '' })
    await tick()
    if (reason === 'timeout') await h.advance(18000)
    if (reason === 'error') await h.emit('session.needsUser', { session: { id: 'namer' }, reason: 'error' })
    if (reason === 'empty') await end('namer', ' ')
    await request
    assert.equal(room().projectName, '缓存讨论')
    assert.equal(starts().length, reason === 'quota' ? 2 : 3)
    if (reason !== 'quota') assert.ok(h.sessionActions.some(a => a.call === 'sessions.archive'))
    await end('namer', '迟到回复')
    assert.equal(h.projectAdditions.length, 1)
  }
})

test('盲答先隐藏，亮牌或提前亮牌后只归档公开回复，停止轮不落盘', async () => {
  for (const outcome of ['revealed', 'early_revealed', 'stopped', 'completed']) {
    const { ui, start, end, room, files, read, round } = workspaceSetup()
    await start({ ...newProject, mode: outcome === 'completed' ? 'discussion' : 'review' })
    await end('codex', '第一份答复')
    assert.equal(read('rounds/r1.md'), null)
    assert.deepEqual(room().workspaceFiles, ['brief.md'])
    if (outcome === 'stopped') await ui('exec:stop')
    else if (outcome === 'early_revealed') await ui('round:reveal')
    await end('pi', '第二份答复')
    assert.equal(round().settledOutcome, outcome)
    if (outcome === 'stopped') {
      assert.equal(read('rounds/r1.md'), null)
      continue
    }
    assert.match(read('rounds/r1.md'), /第一份答复/)
    assert.equal(read('rounds/r1.md').includes('第二份答复'), outcome !== 'early_revealed')
    await ui('round:synthesize', { chairSeatId: 's1' })
    assert.equal(read('summary.md'), null)
    await end('codex', '公开的总结', 3000)
    assert.equal(read('summary.md'), '公开的总结')
    assert.equal(files().filter(f => f.path.endsWith('r1.md')).length, 1)
    assert.deepEqual(room().workspaceFiles, ['brief.md', 'rounds/r1.md', 'summary.md'])
  }
})

test('添加项目失败保留原目录，同一请求重试，严格核对正式结果与路径', async () => {
  for (const status of ['declined', 'expired', 'failed', 'mismatch', 'legacy']) {
    let first = true
    const { ui, h, room, files, starts } = workspaceSetup({ projectsAdd(args) {
      if (!first) return { ...registered(args), outcome: 'already_registered', added: false }
      first = false
      if (status === 'failed') throw new Error('注册异常')
      if (status === 'legacy') return { status: 'added', path: args.path }
      if (status === 'mismatch') return registered({ ...args, path: '/wrong' })
      return { outcome: status, added: false, project: null }
    } })
    const error = await ui('room:create', newProject)
    assert.equal(error.status, ['expired', 'declined'].includes(status) ? status : 'failed')
    assert.equal(starts().length, 0)
    assert.equal(files().length, 1)
    assert.equal((await h.tool('list_rooms', {})).rooms.length, 0)
    await ui('room:create', newProject)
    assert.equal(room().projectPath, h.projectAdditions[0].path)
    assert.equal(h.projectAdditions[1].path, h.projectAdditions[0].path)
    assert.equal(files().filter(f => f.call === 'files.mkdir').length, 1)
  }
})

test('确认等待时可取消、超时、变更根目录或并发建房，迟到结果不得写入、建房或派发', async () => {
  for (const reason of ['cancel', 'timeout', 'root', 'busy']) {
    const { promise, resolve } = Promise.withResolvers()
    const { h, ui, last, files, starts } = workspaceSetup({ projectsAdd: () => promise })
    const request = ui('room:create', newProject)
    await tick()
    assert.equal(last('workspace:pending').status, 'confirming')
    await ui('room:create', newProject)
    assert.equal(h.projectAdditions.length, 1)
    if (reason === 'cancel') await ui('workspace:cancel', { requestId: newProject.requestId })
    if (reason === 'timeout') {
      await h.advance(90000)
      assert.equal((await request).status, 'expired')
    }
    if (reason === 'root') h.setSetting('workspaceRoot', '/other')
    if (reason === 'busy') await ui('room:create', create)
    resolve(registered(h.projectAdditions[0]))
    await request
    assert.equal(files().length, 1)
    assert.equal(starts().length, reason === 'busy' ? 2 : 0)
    assert.equal((await h.tool('list_rooms', {})).rooms.length, reason === 'busy' ? 1 : 0)
  }
})

test('MCP 新建项目支持自定义显示名，拒绝任意路径、未配置根目录和未通过的确认', async () => {
  const args = { ...roomArgs, workspaceMode: 'new', projectName: '测试工作区', startImmediately: false }
  const { h, room, starts } = workspaceSetup()
  for (const key of ['path', 'projectPath', 'workspaceRoot', 'workspaceDirName', 'project']) {
    await assert.rejects(h.tool('create_room', { ...args, [key]: '/other' }), /路径/)
  }
  await assert.rejects(setup().h.tool('create_room', args), /根目录/)
  const denied = workspaceSetup({ projectsAdd: () => ({ outcome: 'declined', added: false, project: null }) })
  await assert.rejects(denied.h.tool('create_room', args), /拒绝/)
  assert.deepEqual((await denied.h.tool('list_rooms', {})).rooms, [])
  await h.tool('create_room', args)
  assert.equal(room().workspaceMode, 'new')
  assert.equal(room().projectName, '测试工作区')
  assert.deepEqual(starts(), [])
})

test('写入口拒绝存量项目、伪造目录和越界归档路径', async () => {
  const h = loadPluginFromSource({
    manifest: JSON.parse(readFileSync('plugin.json', 'utf8')),
    source: readFileSync('sh.kettu/main.js', 'utf8') +
      "\nexports.create_room = ({room, file}) => writeWorkspaceFile(room, file, 'test')",
  }, { settings: { workspaceRoot } })
  const dir = 'rt-123456abcdef'
  const room = { workspaceMode: 'new', projectPath: workspaceRoot + '/' + dir, workspaceDirName: dir, workspaceFiles: [] }
  for (const file of ['../brief.md', 'evidence/E1.md', 'rounds/r1.md/../secret', 'other.md', 'evidence/../brief.md']) {
    await assert.rejects(h.tool('create_room', { room, file }), /不允许/)
  }
  for (const change of [{ workspaceMode: 'existing' }, { workspaceDirName: '../' + dir }, { projectPath: '/wrong' }]) {
    await assert.rejects(h.tool('create_room', { room: { ...room, ...change }, file: 'brief.md' }), /不允许|根目录/)
  }
  assert.equal(h.files.text({ setting: 'workspaceRoot', path: dir + '/brief.md' }), null)
})

test('命名期间取消会立即清理临时会话，迟到结果不产生目录或房间', async () => {
  const { h, ui, end, files, starts } = workspaceSetup()
  const request = ui('room:create', { ...newProject, projectName: '' })
  await tick()
  await ui('workspace:cancel', { requestId: newProject.requestId })
  await request
  await end('namer', '迟到的项目名')
  assert.ok(h.sessionActions.some(a => a.call === 'sessions.archive' && a.options.id === 'namer'))
  assert.equal(starts().length, 1)
  assert.deepEqual(files(), [])
  assert.deepEqual(h.projectAdditions, [])
  assert.deepEqual((await h.tool('list_rooms', {})).rooms, [])
})

test('已有平级讨论项目可再开圆桌，根目录改变后阻断后续归档并保留回复', async () => {
  const sibling = { ...project, projectPath: workspaceRoot + '/rt-123456abcdef' }
  const { h, start, end, room, files, round } = workspaceSetup({ workspace: { agents, projects: [sibling] } })
  await start(newProject)
  assert.notEqual(room().projectPath, sibling.projectPath)
  h.setSetting('workspaceRoot', '/new-root')
  await end('codex', '甲的回复')
  await end('pi', '乙的回复')
  assert.equal(round().settledOutcome, 'revealed')
  assert.equal(round().seats[0].bodyPreview, '甲的回复')
  assert.match(room().workspaceError, /根目录/)
  assert.equal(files().filter(f => f.call === 'files.write').length, 1)
})
