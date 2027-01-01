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
  await output('codex', '开场\n\n## 核心结论\n不可见\n## 证据\n细节')
  await output('外部', '外部信息')
  await h.advance(200)
  await end('外部', '外部信息')
  await end('codex', '[tool: File /a.js (completed)]\n污染内容')
  await end('codex', '重复')
  const hidden = round().seats[0]
  assert.equal(hidden.replyStatus, 'replied')
  for (const key of ['bodyId', 'summary', 'bodyPreview', 'stance']) assert.ok(!(key in hidden))
  const bodyId = h.storage.get('rt:round:' + room().id + ':1').seats[0].bodyId
  assert.equal((await ui('body:load', { bodyId })).tone, 'danger')
  assert.equal(messages('seat:stream').length, 0)
  assert.doesNotMatch(JSON.stringify([h.posted, await page(), h.notices]), /不可见|外部信息|污染内容/)
  assert.deepEqual(reads, [])
  await end('pi', '首段\n\n第二段')
  assert.deepEqual(reads, [{ id: 'pi', limit: 1 }])
  assert.equal(round().settledOutcome, 'revealed')
  assert.deepEqual(round().seats.map(t => t.summary), ['不可见', '首段'])
  const loaded = (await ui('body:load', { bodyId })).text
  assert.match(loaded, /细节/)
  assert.doesNotMatch(loaded, /\[tool:/)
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
  const { h, start, ui, room } = setup()
  await start({ toolPolicy: 'scoped_review', projectKey: 'a' })
  assert.deepEqual(room().seats.map(s => s.guardLabel), ['只读模式 + 权限边界检查', '项目内读搜约束（应用层）'])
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
  assert.equal(await hook(['.'], { kind: 'search' }), undefined)
  assert.equal(await hook([project.projectPath], { kind: 'search' }), undefined)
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
  assert.equal(streams[0].text, '第一段。\n\n第二段。')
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

test('create_room 按优先顺序自动选席、派发首轮并在 openView: true 时打开圆桌页', async () => {
  const available = [
    { id: 'other', name: '其他', state: 'ready' }, agents[1],
    { id: 'antigravity', name: 'Antigravity', state: 'ready', models: [{ id: '模型乙', efforts: ['max'] }] },
    agents[0],
  ]
  const { h, last, room, round, reads } = setup({
    workspace: { agents: available },
    toolsCall: ({ name, input }) => name === 'list_agents' ? { data: available } : { data: { id: input.agent } },
  })
  const result = await h.tool('create_room', { ...roomArgs, evidence: '材料正文', openView: true }, { session: '外部' })
  assert.deepEqual(result, {
    roomId: room().id, title: create.title, mode: 'discussion', toolPolicy: 'brief_only', status: 'running', roundNo: 1,
    card: { v: 1, roundNo: 1, action: 'create' },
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
  // 被提前亮牌中断且尚未收到旧 turnEnded 的盲答席位会启动干净新会话，避免旧盲答尾段混入公开总结
  const synthStart = h.toolCalls.filter(c => c.name === 'start_session').at(-1)
  assert.equal(synthStart.input.agent, 'pi')
  assert.match(synthStart.input.prompt, /少数派保留意见/)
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
  assert.deepEqual(room().seats.map(s => s.guardLabel), ['新建工作区只读模式', '新建工作区读搜约束'])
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

test('收卷优先采用纯 reply 缓冲，公开轮和盲答轮都隔离工具输出与思考，多 entry 独立分段且不污染 peers 与归档', async () => {
  const sentPrompts = []
  const { h, ui, start, end, round, read, messages, reads } = workspaceSetup({
    sessionsSend({ id, text }) {
      sentPrompts.push({ id, text })
      return { id, delivered: 'sent' }
    },
  })
  await start({ ...newProject, mode: 'review' })
  await h.emit('session.output', {
    sessionId: 'codex',
    chunks: [
      { entry: 't0', kind: 'thinking', text: '内部思考' },
      { entry: 'e1', kind: 'reply', text: '我先核对核心链路。' },
      { entry: 'tool1', kind: 'tool', text: '[tool: grep (completed)]\n大段工具输出', cut: true },
      { entry: 'e2', kind: 'reply', text: '## 核心结论\n真实风险一。' },
    ],
  })
  await h.emit('session.output', {
    sessionId: 'pi',
    chunks: [
      { entry: 'n1', kind: 'reply', text: '[Keeping computer awake (display-awake).]' },
      { entry: 'p1', kind: 'reply', text: '## 核心结论\n真实风险二。' },
      { entry: 'n2', kind: 'reply', text: '[Released pi-caffeinate (agent finished).]' },
    ],
  })
  await h.advance(200)
  assert.equal(messages('seat:stream').length, 0)
  await end('codex', '[tool: grep (completed)]\n污染日志\n\n## 核心结论\n被截断内容')
  await end('pi', '[tool: fffind (failed)]\n污染日志\n\n## 核心结论\n真实风险二。')
  assert.equal(reads.length, 0)
  assert.equal(round().settledOutcome, 'revealed')
  assert.deepEqual(round().seats.map(s => s.summary), ['真实风险一。', '真实风险二。'])
  const codexBody = (await ui('body:load', { bodyId: round().seats[0].bodyId })).text
  const piBody = (await ui('body:load', { bodyId: round().seats[1].bodyId })).text
  assert.equal(codexBody, '我先核对核心链路。\n\n## 核心结论\n真实风险一。')
  assert.equal(piBody, '## 核心结论\n真实风险二。')
  assert.doesNotMatch(read('rounds/r1.md'), /\[tool:|污染日志|内部思考|Keeping computer awake|Released pi-caffeinate/)
  await ui('round:start', { kind: 'cross_exam' })
  assert.match(sentPrompts.at(-1).text, /真实风险一/)
  assert.doesNotMatch(sentPrompts.at(-1).text, /\[tool:|污染日志|内部思考/)
})

test('回退 sessions.read 时清理多类工具调用块、省略标记、子会话与环境横幅，兼容空行和未闭合代码块', async () => {
  const readCalls = []
  const fileOut = 'Showing lines 1-400 of 5292\n# 标题\n\n## 二级标题\n\n' + 'a'.repeat(400)
  const truncatedFile = fileOut.slice(0, 297) + '...'
  const rawAntigravity = [
    '[tool: File /D:/repo/index.d.ts (completed)]\n' + truncatedFile,
    '[... earlier steps omitted ...]\n[17 tool calls omitted in this turn]',
    '[tool: Run invoke_subagent (completed)]',
    '[started a sub-session]',
    '[started a sub-session]',
    '## 核心结论\n\nAntigravity 真实结论。',
  ].join('\n\n')
  const rawPi = [
    '[deja recalled 1 prior session touching runtime.js]',
    '[Keeping computer awake (display-awake).]',
    '[tool: fffind (failed)]\nStopped by the plugin "圆桌讨论室": 只允许在项目内读取文件和搜索，不能执行命令',
    '[tool: 读取文件 \'README.md\' (completed)]\n```\niyOF│# 圆桌讨论室\n\n正文未闭合代码块截断...',
    '[tool: 在 /Users/demo 里搜索 \'*\' (failed)]\nError: glob produced more raw output than the subprocess seam retained within the 20000000-byte cap',
    '## 核心结论\n\nPi 真实结论。',
    '[Released pi-caffeinate (agent finished).]',
  ].join('\n\n')
  const toolsById = {
    codex: {
      tools: [
        { id: 't1', title: 'File /D:/repo/index.d.ts', kind: 'read', status: 'completed', input: null, inputChars: 0, output: fileOut, outputChars: fileOut.length },
        { id: 't2', title: 'Run invoke_subagent', kind: 'other', status: 'completed', input: null, inputChars: 0, output: '', outputChars: 0 },
      ],
      toolsOmitted: 17,
    },
    pi: {
      tools: [
        { id: 'p1', title: 'fffind', kind: 'execute', status: 'failed', input: null, inputChars: 0, output: 'Stopped by the plugin "圆桌讨论室": 只允许在项目内读取文件和搜索，不能执行命令', outputChars: 52 },
        { id: 'p2', title: "读取文件 'README.md'", kind: 'read', status: 'completed', input: null, inputChars: 0, output: '```\niyOF│# 圆桌讨论室\n\n正文未闭合代码块截断后续更多内容', outputChars: 40 },
        { id: 'p3', title: "在 /Users/demo 里搜索 '*'", kind: 'search', status: 'failed', input: null, inputChars: 0, output: 'Error: glob produced more raw output than the subprocess seam retained within the 20000000-byte cap', outputChars: 100 },
      ],
    },
  }
  const { h, ui, start, end, round } = setup({
    sessionsRead(opts) {
      readCalls.push(opts)
      const raw = opts.id === 'codex' ? rawAntigravity : rawPi
      return { turns: [{ assistant: raw, ...(opts.tools ? toolsById[opts.id] : {}) }] }
    },
  })
  await start({ mode: 'discussion' })
  // reply 发生 cut 时触发回退读取
  await h.emit('session.output', {
    sessionId: 'codex',
    chunks: [{ entry: 'e1', kind: 'reply', text: '被截断的后半段', cut: true }],
  })
  await end('codex', 'ignored')
  await end('pi', 'ignored')
  assert.ok(readCalls.some(c => c.id === 'codex' && c.tools === true))
  assert.ok(readCalls.some(c => c.id === 'pi' && c.tools === true))
  const codexText = (await ui('body:load', { bodyId: round().seats[0].bodyId })).text
  const piText = (await ui('body:load', { bodyId: round().seats[1].bodyId })).text
  assert.equal(codexText, '## 核心结论\n\nAntigravity 真实结论。')
  assert.equal(piText, '## 核心结论\n\nPi 真实结论。')
  assert.deepEqual(round().seats.map(s => s.summary), ['Antigravity 真实结论。', 'Pi 真实结论。'])
})

test('仅执行工具无正文输出时标记为没有回复，不把工具日志当成正文保存', async () => {
  const { h, start, end, round } = setup()
  await start({ mode: 'discussion' })
  await h.emit('session.output', {
    sessionId: 'codex',
    chunks: [{ entry: 't1', kind: 'tool', text: 'Reading file...' }],
  })
  await end('codex', '[tool: File /a.js (completed)]\nShowing lines 1-5 of 5\nconst a = 1\n\n[started a sub-session]')
  await end('pi', '正常回复')
  assert.equal(round().seats[0].replyStatus, 'missing')
  assert.equal(round().seats[0].bodyId, null)
  assert.equal(round().seats[1].summary, '正常回复')
})

test('回复正文代码块和无工具轮次中引用的 [tool: ...] 与提示文本不会被误删', async () => {
  const quoted = [
    '## 核心结论',
    '不要误删正文引用的 `[tool: File /a.js (completed)]` 示例。',
    '```text',
    '[tool: File /a.js (completed)]',
    'Showing lines 1-5 of 5',
    '[started a sub-session]',
    '[Codex 配置警告]',
    '```',
    '[tool: File /literal-example.js (completed)]',
    '这是无工具轮次中直接粘贴的日志示例。',
  ].join('\n\n')
  const { h, ui, start, end, round } = setup({
    sessionsRead(opts) {
      return { turns: [{ assistant: quoted, ...(opts.tools ? { tools: [] } : {}) }] }
    },
  })
  await start({ mode: 'discussion' })
  await h.emit('session.output', {
    sessionId: 'codex',
    chunks: [{ entry: 'e1', kind: 'reply', text: quoted }],
  })
  await end('codex', 'ignored')
  await end('pi', quoted)
  const codexText = (await ui('body:load', { bodyId: round().seats[0].bodyId })).text
  const piText = (await ui('body:load', { bodyId: round().seats[1].bodyId })).text
  assert.equal(codexText, quoted)
  assert.equal(piText, quoted)
})

test('cut 回退若 sessions.read 报错，仍保留已累积的 reply 片段；命名会话也能过滤被拒工具块', async () => {
  const { h, ui, start, end, round, room } = workspaceSetup({
    sessionsRead({ id }) {
      if (id === 'namer') {
        return {
          turns: [{
            assistant: '[tool: fffind (failed)]\nStopped by the plugin "圆桌讨论室": 生成项目名称时禁止调用工具\n\n「缓存方案讨论」',
          }],
        }
      }
      throw new Error('temporary read failure')
    },
  })
  const request = ui('room:create', { ...newProject, mode: 'discussion', projectName: '' })
  await tick()
  await end('namer', 'ignored')
  const created = await request
  assert.equal(created.type, 'room', created.message)
  await h.emit('session.output', {
    sessionId: 'codex',
    chunks: [{ entry: 'e1', kind: 'reply', text: '## 核心结论\n保留已流式片段。', cut: true }],
  })
  await end('codex', 'ignored')
  await end('pi', 'ignored')
  assert.equal(room().projectName, '缓存方案讨论')
  const codexText = (await ui('body:load', { bodyId: round().seats[0].bodyId })).text
  assert.match(codexText, /可能不完整/)
  assert.match(codexText, /保留已流式片段。/)
  assert.equal(round().seats[1].replyStatus, 'failed')
})

test('打断盲答并立即开启公开轮时，停止期间及重派后抵达的旧盲答分片都不会泄露到新轮', async () => {
  // 模拟真实 Kettu 为每次 start_session 分配新会话 ID，并在 sessions.stop 挂起期间及重派完成后注入旧盲答分片与结束事件
  let seq = 0
  const startedIds = { codex: [], pi: [] }
  const dynamicSessions = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-4', agent: 'pi', mode: null, state: 'ready', projectKey: null },
  ]
  const { h, ui, start, end, output, round, room, messages } = setup({
    sessions: dynamicSessions,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      const id = input.agent + '-' + (++seq)
      startedIds[input.agent].push(id)
      return { data: { id } }
    },
  }, [
    'const origCall = kettu.call',
    'kettu.call = async (call, ...args) => {',
    '  if (call === "sessions.stop") await new Promise(r => setTimeout(r, 20))',
    '  return origCall(call, ...args)',
    '}',
  ].join('\n'))
  await start({ mode: 'review' })
  const oldCodex = startedIds.codex[0]
  await output(oldCodex, '盲答早期草稿')
  const interrupt = ui('round:start', { kind: 'discuss', userPrompt: '开启新公开轮', interruptRunning: true })
  await tick()
  const staleDuringStop = output(oldCodex, '停止期间未公开内容')
  await h.advance(25)
  await Promise.all([interrupt, staleDuringStop])
  const newCodex = room().seats[0].sessionId
  const newPi = room().seats[1].sessionId
  assert.notEqual(newCodex, oldCodex)
  // 重派完成后，旧盲答尾段分片与旧 turnEnded 才到达，绝不能污染新公开轮
  await output(oldCodex, '重派后迟到旧盲答尾段')
  await end(oldCodex, '旧盲答全文', 1500)
  await output(newCodex, '新公开回复')
  await h.advance(100)
  assert.equal(round().roundNo, 2)
  assert.doesNotMatch(JSON.stringify(messages('seat:stream')), /未公开内容|盲答早期草稿|迟到旧盲答尾段/)
  assert.equal(messages('seat:stream').at(-1).text, '新公开回复')
  await end(newCodex, 'ignored', 3000)
  await end(newPi, '第二席公开回复', 3000)
  assert.equal(round().seats[0].bodyPreview, '新公开回复')
  assert.doesNotMatch(round().seats[0].bodyPreview, /未公开内容|盲答早期草稿|迟到旧盲答尾段/)
})

test('插件重启恢复或巡检抢先收卷时，不把部分流式缓冲当成完整正文（含巡检回读报错与空回读）', async () => {
  // 场景 A：巡检在完整替换分片之前看到已完成的 lastTurn，必须走 sessions.read 补收完整正文
  const watchdogReads = []
  const { h, start, ui, output, sessions, round } = setup({
    sessionsRead(opts) {
      watchdogReads.push(opts)
      return { turns: [{ assistant: opts.id === 'codex' ? '最终完整回复' : '第二席回复' }] }
    },
  })
  await start({ mode: 'discussion' })
  await output('codex', '草稿')
  sessions[0].lastTurn = { endedAt: 2500, outcome: 'end_turn', durationMs: 500 }
  await h.advance(60000)
  assert.equal(round().seats[0].replyStatus, 'replied')
  assert.equal((await ui('body:load', { bodyId: round().seats[0].bodyId })).text, '最终完整回复')
  assert.ok(watchdogReads.some(r => r.id === 'codex'))

  // 场景 B：巡检回读抛错时不把草稿当成完整回复结算，保留任务等待正常 turnEnded；回读为空但有草稿时须显式标记不完整
  const sErr = setup({
    sessionsRead({ id }) {
      if (id === 'codex') throw new Error('read transient error')
      return { turns: [{ assistant: '' }] }
    },
  })
  await sErr.start({ mode: 'discussion' })
  await sErr.output('codex', '只收到草稿')
  await sErr.output('pi', '二席草稿')
  sErr.sessions[0].lastTurn = { endedAt: 2500, outcome: 'end_turn', durationMs: 500 }
  sErr.sessions[1].lastTurn = { endedAt: 2500, outcome: 'end_turn', durationMs: 500 }
  await sErr.h.advance(60000)
  assert.equal(sErr.round().seats[0].replyStatus, 'pending')
  assert.equal(sErr.round().seats[1].replyStatus, 'replied')
  assert.match((await sErr.ui('body:load', { bodyId: sErr.round().seats[1].bodyId })).text, /可能不完整[\s\S]*二席草稿/)
  await sErr.output('codex', '最终完整替换正文', 'reply', true)
  await sErr.end('codex', 'ignored', 2500)
  assert.equal((await sErr.ui('body:load', { bodyId: sErr.round().seats[0].bodyId })).text, '最终完整替换正文')

  // 场景 C：插件重启后持久化任务仅收到后半段流式分片，仍需回退 sessions.read 拿全量正文
  const s1 = setup()
  await s1.start({ mode: 'review' })
  const snapshot = Object.fromEntries(s1.h.storage.entries())
  const restartedReads = []
  const s2 = setup({
    storage: snapshot,
    sessionsRead(opts) {
      restartedReads.push(opts)
      return { turns: [{ assistant: opts.id === 'codex' ? '前半\n\n后半' : '二席全文' }] }
    },
  })
  await s2.output('codex', '后半')
  await s2.end('codex', 'ignored', 3000)
  await s2.end('pi', 'ignored', 3000)
  assert.ok(restartedReads.some(r => r.id === 'codex'))
  const full = (await s2.ui('body:load', { bodyId: s2.round().seats[0].bodyId })).text
  assert.equal(full, '前半\n\n后半')
})

test('回退清洗精准处理前导空行/缩进/未闭合围栏、缺失 tools 元数据、toolsOmitted 与同名工具引用', async () => {
  // 1. 前导空行、缩进多段输出与含未闭合围栏的工具输出全部清干净
  const rawLeading = [
    '[tool: Read1 (completed)]\n\nsecret',
    '[tool: Read2 (completed)]\n  第一行\n\n第二行',
    '[tool: Read3 (completed)]\n\n~~~\n工具内未闭合围栏',
    '[tool: Read4 (completed)]\n后续工具日志',
    '## 核心结论\n\n干净正文。',
  ].join('\n\n')
  const leadingTools = [
    { id: '1', title: 'Read1', kind: 'read', status: 'completed', input: null, inputChars: 0, output: '\nsecret', outputChars: 7 },
    { id: '2', title: 'Read2', kind: 'read', status: 'completed', input: null, inputChars: 0, output: '  第一行\n\n第二行', outputChars: 10 },
    { id: '3', title: 'Read3', kind: 'read', status: 'completed', input: null, inputChars: 0, output: '\n~~~\n工具内未闭合围栏', outputChars: 13 },
    { id: '4', title: 'Read4', kind: 'read', status: 'completed', input: null, inputChars: 0, output: '后续工具日志', outputChars: 6 },
  ]
  // 2. 缺失 tools 元数据时不跨段误删「结论」
  const rawNoTools = [
    '[tool: Read (completed)]\n工具日志',
    '结论',
    '[Released pi-caffeinate (agent finished).]',
  ].join('\n\n')
  const env1 = setup({
    sessionsRead(opts) {
      if (opts.id === 'codex') return { turns: [{ assistant: rawLeading, ...(opts.tools ? { tools: leadingTools } : {}) }] }
      if (opts.tools) throw new Error('detailed read failed')
      return { turns: [{ assistant: rawNoTools }] }
    },
  })
  await env1.start({ mode: 'discussion' })
  await env1.end('codex', 'ignored')
  await env1.end('pi', 'ignored')
  assert.equal((await env1.ui('body:load', { bodyId: env1.round().seats[0].bodyId })).text, '## 核心结论\n\n干净正文。')
  assert.equal((await env1.ui('body:load', { bodyId: env1.round().seats[1].bodyId })).text, '结论')

  // 3. toolsOmitted 仅限前置省略范围；正文先引用同名工具时保留示例、只删真实工具
  const rawOmitted = [
    '[tool: Early (completed)]\n早期省略输出',
    '[tool: Known (completed)]\n已知工具输出',
    '[tool: FakeAfter (completed)]\n最后一个已知工具之后的正文示例',
  ].join('\n\n')
  const rawSameName = [
    '[tool: Read (completed)]\n这是正文先引用的示例',
    '[tool: Read (completed)]\n真实文件内容',
    '最终观点。',
  ].join('\n\n')
  const env2 = setup({
    sessionsRead(opts) {
      if (opts.id === 'codex') {
        return {
          turns: [{
            assistant: rawOmitted,
            ...(opts.tools ? {
              tools: [{ id: 'k1', title: 'Known', kind: 'read', status: 'completed', input: null, inputChars: 0, output: '已知工具输出', outputChars: 6 }],
              toolsOmitted: 1,
            } : {}),
          }],
        }
      }
      return {
        turns: [{
          assistant: rawSameName,
          ...(opts.tools ? {
            tools: [{ id: 'r1', title: 'Read', kind: 'read', status: 'completed', input: null, inputChars: 0, output: '真实文件内容', outputChars: 6 }],
          } : {}),
        }],
      }
    },
  })
  await env2.start({ mode: 'discussion' })
  await env2.end('codex', 'ignored')
  await env2.end('pi', 'ignored')
  assert.equal((await env2.ui('body:load', { bodyId: env2.round().seats[0].bodyId })).text,
    '[tool: FakeAfter (completed)]\n最后一个已知工具之后的正文示例')
  assert.equal((await env2.ui('body:load', { bodyId: env2.round().seats[1].bodyId })).text,
    '[tool: Read (completed)]\n这是正文先引用的示例\n\n最终观点。')

  // 4. 省略工具与已知工具完全重复、工具输出含自然省略号、无工具元数据时恰好 300 字节结尾省略号均不误删
  const naturalEllipsisOut = '读取...\n\n' + 'b'.repeat(320)
  const truncatedNaturalEllipsis = naturalEllipsisOut.slice(0, 297) + '...'
  const rawDupAndNatural = [
    '[tool: Read (completed)]\nOK',
    '[tool: Read (completed)]\nOK',
    '[tool: LongRead (completed)]\n' + truncatedNaturalEllipsis,
    '真正结论。',
  ].join('\n\n')
  const raw300NoTools = '[tool: Read (completed)]\n' + 'x'.repeat(275) + '\n\n' + '结论段落恰好凑足省略号...'
  const env3 = setup({
    sessionsRead(opts) {
      if (opts.id === 'codex') {
        return {
          turns: [{
            assistant: rawDupAndNatural,
            ...(opts.tools ? {
              tools: [
                { id: 'd1', title: 'Read', kind: 'read', status: 'completed', input: null, inputChars: 0, output: 'OK', outputChars: 2 },
                { id: 'd2', title: 'LongRead', kind: 'read', status: 'completed', input: null, inputChars: 0, output: naturalEllipsisOut, outputChars: naturalEllipsisOut.length },
              ],
              toolsOmitted: 1,
            } : {}),
          }],
        }
      }
      if (opts.tools) throw new Error('no tools')
      return { turns: [{ assistant: raw300NoTools }] }
    },
  })
  await env3.start({ mode: 'discussion' })
  await env3.end('codex', 'ignored')
  await env3.end('pi', 'ignored')
  assert.equal((await env3.ui('body:load', { bodyId: env3.round().seats[0].bodyId })).text, '真正结论。')
  assert.equal((await env3.ui('body:load', { bodyId: env3.round().seats[1].bodyId })).text, '结论段落恰好凑足省略号...')
})

test('流式系统提示分片不泄露（含多 entry 交错），跨 entry 围栏保护、代码块空行与首行缩进保持完整', async () => {
  const { h, ui, start, end, messages, round } = setup()
  await start({ mode: 'discussion' })
  // 多 entry 交错：entry A 尚未闭合的 [Codex 配置 + entry B 正文，不应短暂展示半截横幅
  await h.emit('session.output', { sessionId: 'codex', chunks: [{ entry: 'n1', kind: 'reply', text: '[Codex 配置' }] })
  await h.emit('session.output', { sessionId: 'codex', chunks: [{ entry: 'b1', kind: 'reply', text: '正文' }] })
  await h.advance(100)
  assert.equal(messages('seat:stream').at(-1).text, '正文')
  await h.emit('session.output', { sessionId: 'codex', chunks: [{ entry: 'n1', kind: 'reply', text: '警告]' }] })
  await h.advance(100)
  assert.equal(messages('seat:stream').at(-1).text, '正文')
  // 若已推草稿再被清空替换，应推送空串覆盖界面
  await h.emit('session.output', {
    sessionId: 'codex',
    chunks: [{ entry: 'b1', kind: 'reply', text: '[Codex 配置警告]', replace: true }],
  })
  await h.advance(100)
  assert.equal(messages('seat:stream').at(-1).text, '')
  // 跨 entry 围栏 + 代码块内部多空行 + 首行缩进 + 单换行紧跟系统提示
  await h.emit('session.output', {
    sessionId: 'codex',
    chunks: [
      { entry: 'b1', kind: 'reply', text: '    首行缩进说明\n\n~~~text', replace: true },
      { entry: 'e2', kind: 'reply', text: '[Codex 配置警告]\n\n\n保留空行' },
      { entry: 'e3', kind: 'reply', text: '~~~\n正文结尾\n  [Released pi-caffeinate (agent finished).]' },
    ],
  })
  await h.advance(100)
  await end('codex', 'ignored')
  await end('pi', '二席正文\n[Released pi-caffeinate (agent finished).]')
  const codexText = (await ui('body:load', { bodyId: round().seats[0].bodyId })).text
  const piText = (await ui('body:load', { bodyId: round().seats[1].bodyId })).text
  assert.equal(codexText, '    首行缩进说明\n\n~~~text\n\n[Codex 配置警告]\n\n\n保留空行\n\n~~~\n正文结尾')
  assert.equal(piText, '二席正文')
})

test('休眠 Codex 会话总结遇 thread-store conflict（send 抛错或异步 failed）时，自动切干净新会话完成，不死循环也不双跑', async () => {
  // 场景 A：sessions.send 同步抛 thread-store conflict，旧会话已变 failed，插件自动启新会话完成总结
  let seqA = 0
  const dynamicA = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
  ]
  const envA = setup({
    sessions: dynamicA,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      return { data: { id: input.agent + '-' + (++seqA) } }
    },
    sessionsSend({ id }) {
      if (id === 'codex-1') {
        dynamicA[0].state = 'failed'
        dynamicA[0].attention = 'error'
        throw new Error('thread-store conflict: thread 01a2cb1a already has an active writer')
      }
      return { id, delivered: 'sent' }
    },
  })
  await envA.start({ mode: 'discussion' })
  await envA.end('codex-1', '首轮 Codex 观点')
  await envA.end('pi-2', '首轮 Pi 观点')
  dynamicA[0].state = 'closed'
  await envA.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  assert.equal(envA.room().seats[0].sessionId, 'codex-3')
  assert.equal(envA.h.storage.get('rt:sessions')['codex-1'], undefined)
  assert.equal(envA.h.storage.get('rt:sessions')['codex-3'].seatId, 's1')
  assert.equal(envA.round().synthesis.replyStatus, 'pending')
  // 旧会话迟到的错误事件必须被忽略
  await envA.h.emit('session.needsUser', { session: { id: 'codex-1', state: 'failed' }, reason: 'error' })
  assert.equal(envA.round().synthesis.replyStatus, 'pending')
  await envA.end('codex-3', '五段式总结正文', 3000)
  assert.equal(envA.round().synthesis.replyStatus, 'replied')
  assert.equal(envA.round().synthesis.summary, '五段式总结正文')

  // 场景 B：sessions.send 先返回 sent，随后异步收到 session.needsUser(error) + state=failed，仅自动重建一次；若新会话再失败则停止不死循环
  let seqB = 0
  const dynamicB = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
  ]
  const envB = setup({
    sessions: dynamicB,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      return { data: { id: input.agent + '-' + (++seqB) } }
    },
  })
  await envB.start({ mode: 'discussion' })
  await envB.end('codex-1', '首轮 Codex 观点')
  await envB.end('pi-2', '首轮 Pi 观点')
  dynamicB[0].state = 'closed'
  await envB.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  assert.equal(envB.room().seats[0].sessionId, 'codex-1')
  dynamicB[0].state = 'failed'
  dynamicB[0].attention = 'error'
  await envB.h.emit('session.needsUser', { session: { id: 'codex-1', state: 'failed', attention: 'error' }, reason: 'error' })
  assert.equal(envB.room().seats[0].sessionId, 'codex-3')
  assert.equal(envB.round().synthesis.replyStatus, 'pending')
  // 新会话再次出错不得无限重试
  dynamicB[2].state = 'failed'
  await envB.h.emit('session.needsUser', { session: { id: 'codex-3', state: 'failed', attention: 'error' }, reason: 'error' })
  assert.equal(envB.round().synthesis.replyStatus, 'failed')
  assert.equal(seqB, 3)

  // 场景 C：若 sessions.send 抛错但旧会话实际仍在 running，绝不新建重复会话
  const envC = setup({
    sessionsSend({ id }) {
      if (id === 'codex') {
        envC.sessions[0].state = 'running'
        throw new Error('transient rpc timeout')
      }
      return { id, delivered: 'sent' }
    },
  })
  await envC.start({ mode: 'discussion' })
  await envC.end('codex', '首轮甲')
  await envC.end('pi', '首轮乙')
  const startsBefore = envC.h.toolCalls.filter(c => c.name === 'start_session').length
  await envC.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  assert.equal(envC.h.toolCalls.filter(c => c.name === 'start_session').length, startsBefore)
  assert.equal(envC.round().synthesis.replyStatus, 'failed')
  assert.match(envC.round().synthesis.error, /transient rpc timeout/)
})

test('席位原会话已处于 failed 态时，不再误报仍在运行：支持自动换新会话继续讨论/总结，并允许连同归档', async () => {
  let seq = 0
  const dynamicSessions = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
  ]
  const { h, ui, start, end, room, round } = setup({
    sessions: dynamicSessions,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      return { data: { id: input.agent + '-' + (++seq) } }
    },
  })
  await start({ mode: 'discussion' })
  await end('codex-1', '第一轮 Codex')
  await end('pi-2', '第一轮 Pi')
  // Codex 原会话失败后：MCP 自动选席优先选健康空闲的 Pi
  dynamicSessions[0].state = 'failed'
  dynamicSessions[0].attention = 'error'
  await h.tool('finish_round', { roomId: room().id, action: 'synthesize' })
  assert.equal(round().synthesis.chairSeatId, 's2')
  await end('pi-2', '第一轮总结', 3000)
  // 下一轮继续全员讨论时，failed 的 Codex 自动轮换干净新会话而非阻断全房
  const r2 = await ui('round:start', { kind: 'discuss', userPrompt: '继续追问' })
  assert.equal(r2.type, 'room', r2.text)
  assert.equal(room().seats[0].sessionId, 'codex-3')
  await end('codex-3', '第二轮新会话回复', 4000)
  await end('pi-2', '第二轮 Pi 回复', 4000)
  // 新会话再次 failed 时，带会话归档不再被“仍在运行（状态：failed）”误拦
  dynamicSessions[2].state = 'failed'
  const arch = await ui('room:archive', { archiveSessions: true })
  assert.equal(arch.type, 'room', arch.text)
  assert.equal(room().archived, true)
  assert.equal(h.sessionActions.filter(a => a.call === 'sessions.archive').length, 2)
})

test('盲答发送失败且旧会话仍在运行时强制隔离，避免迟到盲答泄露到后续公开轮；轮换中途重启巡检不偷读旧盲答', async () => {
  // 场景 A：盲答派发时 sessions.send 抛错但旧会话仍为 running，随后恢复 ready 并开启公开轮时必须轮换新会话
  let seqA = 0
  const dynA = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
  ]
  const envA = setup({
    sessions: dynA,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      return { data: { id: input.agent + '-' + (++seqA) } }
    },
    sessionsSend({ id }) {
      if (id === 'codex-1' && envA.round().roundNo === 2) {
        dynA[0].state = 'running'
        throw new Error('send timeout while blind running')
      }
      return { id, delivered: 'sent' }
    },
  })
  await envA.start({ mode: 'discussion' })
  await envA.end('codex-1', '首轮甲')
  await envA.end('pi-2', '首轮乙')
  // 第 2 轮发盲答，codex-1 发送超时但实际仍在运行
  await envA.ui('round:start', { kind: 'discuss', blind: true, userPrompt: '盲答问题' })
  assert.equal(envA.round().seats[0].replyStatus, 'failed')
  await envA.end('pi-2', '二轮盲答乙', 3000)
  // codex-1 回到 ready 后立刻开第 3 轮公开轮，必须启动新会话 codex-3，迟到的盲答分片绝不能泄露
  dynA[0].state = 'ready'
  await envA.ui('round:start', { kind: 'discuss', userPrompt: '公开轮' })
  assert.equal(envA.room().seats[0].sessionId, 'codex-3')
  await envA.output('codex-1', 'LATE BLIND')
  await envA.output('codex-3', 'PUBLIC')
  await envA.h.advance(100)
  assert.doesNotMatch(JSON.stringify(envA.messages('seat:stream')), /LATE BLIND/)
  await envA.end('codex-3', 'ignored', 4000)
  await envA.end('pi-2', '公开乙', 4000)
  assert.equal(envA.round().seats[0].bodyPreview, 'PUBLIC')

  // 场景 B：轮换中途（首次 saveRoom 后、start_session 完成前）插件重启，巡检绝不能把旧盲答当成新公开轮回复
  const envB1 = setup()
  await envB1.start({ mode: 'review' })
  await envB1.end('codex', 'hidden old blind reply', 2000)
  await envB1.ui('exec:stop')
  const snapshot = Object.fromEntries(envB1.h.storage.entries())
  const roomId = envB1.room().id
  const persistedRoom = snapshot['rt:room:' + roomId]
  persistedRoom.lastRoundNo = 2
  persistedRoom.activeRound = 2
  snapshot['rt:index'].activeRoomId = roomId
  snapshot['rt:index'].rooms[0].status = 'running'
  snapshot['rt:round:' + roomId + ':2'] = {
    roundNo: 2, kind: 'discuss', blind: false, anonymized: false, createdAt: 3000,
    userPrompt: '公开追问', sourceRound: 1, snapshotId: persistedRoom.snapshotId, briefVersion: 1,
    seats: [{
      seatId: 's1', displayLabel: '架构', execId: null, sessionStatus: 'busy', doing: null,
      replyStatus: 'pending', visibility: 'revealed', bodyId: null, error: null, durationMs: null,
      deadlineAt: 303000, baselineEndedAt: 2000, targetSessionId: null,
    }],
    synthesis: null, settledOutcome: null, cancelledAt: null,
  }
  const envB2 = setup({
    storage: snapshot,
    sessions: [
      { id: 'codex', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null, lastTurn: { endedAt: 2500, outcome: 'end_turn', durationMs: 500 } },
      { id: 'pi', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    ],
    sessionsRead: () => ({ turns: [{ assistant: 'hidden old blind reply' }] }),
  })
  await envB2.h.emit('background.wake', { name: 'watchdog' })
  await envB2.ui('room:open', { roomId })
  assert.equal(envB2.round().seats[0].replyStatus, 'failed')
  assert.equal(envB2.round().seats[0].bodyId, null)
  assert.doesNotMatch(JSON.stringify(envB2.h.posted), /hidden old blind reply/)
})

test('状态未知/已有新回合/新建失败/并发争抢配额时安全保留旧绑定与工具拦截；failed 会话可正常确认停止', async () => {
  // 1. sessions.get 报错（状态未知）时绝不重派，且保留旧会话工具拦截
  const envGetFail = setup({
    sessionsSend({ id }) {
      if (id === 'codex') throw new Error('send timeout')
      return { id, delivered: 'sent' }
    },
  }, [
    'const origCall = kettu.call',
    'let sendFailed = false',
    'kettu.call = async (call, ...args) => {',
    '  if (call === "sessions.send" && args[0]?.id === "codex") { sendFailed = true; return origCall(call, ...args) }',
    '  if (call === "sessions.get" && args[0] === "codex" && sendFailed) throw new Error("rpc unavailable")',
    '  return origCall(call, ...args)',
    '}',
  ].join('\n'))
  await envGetFail.start({ mode: 'discussion' })
  await envGetFail.end('codex', '首轮甲')
  await envGetFail.end('pi', '首轮乙')
  const startsBeforeUnknown = envGetFail.h.toolCalls.filter(c => c.name === 'start_session').length
  await envGetFail.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  assert.equal(envGetFail.h.toolCalls.filter(c => c.name === 'start_session').length, startsBeforeUnknown)
  assert.equal(envGetFail.room().seats[0].sessionId, 'codex')
  assert.ok((await envGetFail.h.hook('session.beforeTool', { sessionId: 'codex' })).deny)

  // 2. 旧会话已有新增完成回合后 send 抛错 -> 绝不重复派发；新会话启动失败时保留旧绑定
  const envNewTurn = setup({
    sessionsSend({ id }) {
      if (id === 'codex') {
        envNewTurn.sessions[0].lastTurn = { endedAt: 3500, outcome: 'end_turn', durationMs: 200 }
        throw new Error('late transport error')
      }
      return { id, delivered: 'sent' }
    },
  })
  await envNewTurn.start({ mode: 'discussion' })
  await envNewTurn.end('codex', '首轮甲', 2000)
  await envNewTurn.end('pi', '首轮乙', 2000)
  const startsBeforeTurn = envNewTurn.h.toolCalls.filter(c => c.name === 'start_session').length
  await envNewTurn.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  assert.equal(envNewTurn.h.toolCalls.filter(c => c.name === 'start_session').length, startsBeforeTurn)
  assert.equal(envNewTurn.room().seats[0].sessionId, 'codex')

  let rejectStart = false
  const envStartFail = setup({
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      if (rejectStart) return { failed: true, text: 'quota rejected' }
      return { data: { id: input.agent } }
    },
  })
  await envStartFail.start({ mode: 'discussion' })
  await envStartFail.end('codex', '首轮甲')
  await envStartFail.end('pi', '首轮乙')
  envStartFail.sessions[0].state = 'failed'
  rejectStart = true
  await envStartFail.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  assert.equal(envStartFail.room().seats[0].sessionId, 'codex')
  assert.equal(envStartFail.h.storage.get('rt:sessions').codex.seatId, 's1')
  assert.match(envStartFail.round().synthesis.error, /quota rejected/)

  // 3. 并发 2 席同时 send 失败且仅剩 1 个 perDay 名额时，只重建 1 席、另 1 席保留旧绑定
  let seqQ = 0
  let failSendQ = false
  let perDayLeft = 3
  const dynQ = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
  ]
  const envQuota = setup({
    sessions: dynQ,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      perDayLeft--
      return { data: { id: input.agent + '-' + (++seqQ) } }
    },
    sessionsSend({ id }) {
      if (failSendQ) throw new Error('thread-store conflict on ' + id)
      return { id, delivered: 'sent' }
    },
  }, [
    'const origCall = kettu.call',
    'let startsSeen = 0',
    'kettu.call = async (call, ...args) => {',
    '  if (call === "tools.call" && args[0] === "start_session") startsSeen++',
    '  if (call === "sessions.limits") return { atOnce: null, perDay: 3, working: 0, startedToday: startsSeen, widestMode: "default" }',
    '  return origCall(call, ...args)',
    '}',
  ].join('\n'))
  await envQuota.start({ mode: 'discussion' })
  await envQuota.end('codex-1', '首轮甲')
  await envQuota.end('pi-2', '首轮乙')
  failSendQ = true
  await envQuota.ui('round:start', { kind: 'discuss', userPrompt: '并发冲突测试' })
  const newStarts = envQuota.h.toolCalls.filter(c => c.name === 'start_session')
  assert.equal(newStarts.length, 3)
  assert.equal(perDayLeft, 0)
  assert.equal(envQuota.room().seats[0].sessionId, 'codex-3')
  assert.equal(envQuota.room().seats[1].sessionId, 'pi-2')
  assert.equal(envQuota.round().seats[1].replyStatus, 'failed')

  // 4. 停止已进入 failed（非运行）的会话后立即确认停止，不卡在 stop_unknown
  const envStop = setup()
  await envStop.start({ mode: 'discussion' })
  envStop.sessions[0].state = 'failed'
  envStop.sessions[1].state = 'failed'
  await envStop.ui('exec:stop')
  assert.equal(envStop.round().seats[0].sessionStatus, 'idle')
  assert.equal(envStop.round().seats[1].sessionStatus, 'idle')
  assert.equal(envStop.h.storage.get('rt:index').activeRoomId, null)
  assert.equal((await envStop.ui('room:archive', { archiveSessions: true })).type, 'room')
})

test('异步休眠恢复严格校验实时状态、发送后 30 秒窗口、重启不误重建；自动选席跳过不可查会话', async () => {
  // 1. 发送本身耗时 31s 后返回，紧接着失败仍在 30s 窗口内可恢复；若实时状态已恢复 ready，迟到 failed 事件不触发重建
  let seqW = 0
  const dynW = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
  ]
  const envW = setup({
    sessions: dynW,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      return { data: { id: input.agent + '-' + (++seqW) } }
    },
  }, [
    'const origCall = kettu.call',
    'kettu.call = async (call, ...args) => {',
    '  if (call === "sessions.send" && args[0]?.id === "codex-1") await new Promise(r => setTimeout(r, 31000))',
    '  return origCall(call, ...args)',
    '}',
  ].join('\n'))
  await envW.start({ mode: 'discussion' })
  await envW.end('codex-1', '首轮甲')
  await envW.end('pi-2', '首轮乙')
  dynW[0].state = 'closed'
  const synthReq = envW.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  await tick()
  await envW.h.advance(31000)
  await synthReq
  // 先发一个迟到的 failed 事件但实时状态已是健康 ready -> 绝不重建且不误杀健康任务，后续真实总结照常收卷
  dynW[0].state = 'ready'
  await envW.h.emit('session.needsUser', { session: { id: 'codex-1', state: 'failed' }, reason: 'error' })
  assert.equal(envW.room().seats[0].sessionId, 'codex-1')
  assert.equal(envW.round().synthesis.replyStatus, 'pending')
  await envW.end('codex-1', '健康任务最终总结', 4000)
  assert.equal(envW.round().synthesis.replyStatus, 'replied')
  assert.equal(envW.round().synthesis.summary, '健康任务最终总结')
  // 重新在健康未输出且实时确实 failed 时才恢复（重启场景先单独测试）
  const dynW2 = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
  ]
  let seqW2 = 0
  const envW2 = setup({
    sessions: dynW2,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      const id = input.agent + '-' + (++seqW2)
      return { data: { id } }
    },
  }, [
    'const origCall = kettu.call',
    'kettu.call = async (call, ...args) => {',
    '  if (call === "sessions.send" && args[0]?.id === "codex-1") await new Promise(r => setTimeout(r, 31000))',
    '  return origCall(call, ...args)',
    '}',
  ].join('\n'))
  await envW2.start({ mode: 'discussion' })
  await envW2.end('codex-1', '首轮甲')
  await envW2.end('pi-2', '首轮乙')
  dynW2[0].state = 'closed'
  const synthReq2 = envW2.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  await tick()
  await envW2.h.advance(31000)
  await synthReq2
  dynW2[0].state = 'failed'
  await envW2.h.emit('session.needsUser', { session: { id: 'codex-1', state: 'failed' }, reason: 'error' })
  assert.equal(envW2.room().seats[0].sessionId, 'codex-3')
  assert.equal(envW2.round().synthesis.replyStatus, 'pending')

  // 2. 已收到 reply 后插件重启，内存候选清空，收到 error 事件不得误判零输出去重建
  const envR1 = setup()
  await envR1.start({ mode: 'discussion' })
  await envR1.end('codex', '首轮甲')
  await envR1.end('pi', '首轮乙')
  envR1.sessions[0].state = 'closed'
  await envR1.ui('round:synthesize', { roundNo: 1, chairSeatId: 's1' })
  await envR1.output('codex', '已产出部分正文')
  const snap = Object.fromEntries(envR1.h.storage.entries())
  const envR2 = setup({
    storage: snap,
    sessions: [
      { id: 'codex', agent: 'codex', mode: 'read-only', state: 'failed', attention: 'error', projectKey: null },
      { id: 'pi', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    ],
  })
  await envR2.h.emit('session.needsUser', { session: { id: 'codex', state: 'failed' }, reason: 'error' })
  assert.equal(envR2.h.toolCalls.filter(c => c.name === 'start_session').length, 0)
  assert.equal(envR2.round().synthesis.replyStatus, 'failed')

  // 3. firstIdleChair 跳过查询失败的会话，选择明确可轮换的 failed 席位
  const envChairSeed = setup()
  await envChairSeed.start({ mode: 'discussion' })
  await envChairSeed.end('codex', '观点甲')
  await envChairSeed.end('pi', '观点乙')
  const chairSnap = Object.fromEntries(envChairSeed.h.storage.entries())
  const cRoomId = envChairSeed.room().id
  const envChair = setup({
    storage: chairSnap,
    sessions: [
      { id: 'pi', agent: 'pi', mode: null, state: 'failed', attention: 'error', projectKey: null },
    ],
  })
  await envChair.h.tool('finish_round', { roomId: cRoomId, action: 'synthesize' })
  assert.equal(envChair.round().synthesis.chairSeatId, 's2')
})

test('巡检抢先收卷盲答、运行中盲答防释放拦截、换绑半途中断自愈及并发配额不重复扣减', async () => {
  // 1. 巡检抢先以 cancelled 结算盲答轮后立即开公开轮，强制轮换避免迟到盲答泄露
  let seqP = 0
  const dynP = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
  ]
  const envP = setup({
    sessions: dynP,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      return { data: { id: input.agent + '-' + (++seqP) } }
    },
  })
  await envP.start({ mode: 'review' })
  await envP.end('pi-2', '盲答乙', 2000)
  dynP[0].lastTurn = { endedAt: 2100, outcome: 'cancelled', durationMs: 100 }
  await envP.h.advance(60000)
  assert.equal(envP.round().seats[0].replyStatus, 'failed')
  // 若 codex-1 仍在 running，下一轮轮换必须拒绝且不能解除旧会话工具拦截
  dynP[0].state = 'running'
  const blocked = await envP.ui('round:start', { kind: 'discuss', userPrompt: '公开轮' })
  assert.equal(blocked.tone, 'danger')
  assert.ok((await envP.h.hook('session.beforeTool', { sessionId: 'codex-1' })).deny)
  // 确认停止后再开公开轮：轮换至 codex-3，旧盲答迟到分片绝不泄露
  dynP[0].state = 'ready'
  await envP.ui('round:start', { kind: 'discuss', userPrompt: '公开轮' })
  assert.equal(envP.room().seats[0].sessionId, 'codex-3')
  await envP.output('codex-1', 'BLIND LATE')
  await envP.output('codex-3', 'PUBLIC')
  await envP.h.advance(100)
  assert.doesNotMatch(JSON.stringify(envP.messages('seat:stream')), /BLIND LATE/)
  await envP.end('codex-3', 'ignored', 4000)
  await envP.end('pi-2', '公开乙', 4000)
  assert.equal(envP.round().seats[0].bodyPreview, 'PUBLIC')

  // 2. 房间先于登记表和轮次落盘。轮次目标冲突时始终保留房间绑定，登记缺失时据此补齐。
  const envSplitSeed = setup()
  await envSplitSeed.start({ mode: 'discussion' })
  await envSplitSeed.end('codex', '首轮甲', 2000)
  await envSplitSeed.end('pi', '首轮乙', 2000)
  const splitSnap = Object.fromEntries(envSplitSeed.h.storage.entries())
  const sRoomId = envSplitSeed.room().id
  splitSnap['rt:room:' + sRoomId].activeRound = 1
  splitSnap['rt:index'].activeRoomId = sRoomId
  splitSnap['rt:index'].rooms[0].status = 'running'
  splitSnap['rt:round:' + sRoomId + ':1'].synthesis = {
    seatId: 's1', displayLabel: '架构', execId: 'exec_split', sessionStatus: 'busy', doing: null,
    replyStatus: 'pending', visibility: 'revealed', bodyId: null, error: null, durationMs: null,
    deadlineAt: 303000, baselineEndedAt: 0, targetSessionId: 'codex-2',
  }
  const splitOptions = {
    sessions: [
      { id: 'codex', agent: 'codex', mode: 'read-only', state: 'failed', projectKey: null },
      { id: 'codex-2', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null,
        lastTurn: { endedAt: 3500, outcome: 'end_turn', durationMs: 400 } },
      { id: 'pi', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    ],
    sessionsRead: ({ id }) => ({ turns: [{ assistant: id === 'codex-2' ? '修复后的总结正文' : '' }] }),
  }
  const consistent = setup({ ...splitOptions, storage: structuredClone(splitSnap) })
  await consistent.h.emit('background.wake', { name: 'watchdog' })
  assert.equal(consistent.room().seats[0].sessionId, 'codex')
  assert.equal(consistent.round().synthesis.replyStatus, 'failed')
  assert.ok((await consistent.h.hook('session.beforeTool', { sessionId: 'codex' })).deny)

  delete splitSnap['rt:sessions'].codex
  const splitReads = []
  const envSplit = setup({
    ...splitOptions, storage: splitSnap,
    sessionsRead(opts) {
      splitReads.push(opts.id)
      return splitOptions.sessionsRead(opts)
    },
  })
  await envSplit.h.emit('background.wake', { name: 'watchdog' })
  await envSplit.ui('room:open', { roomId: sRoomId })
  assert.equal(envSplit.room().seats[0].sessionId, 'codex')
  const registry = envSplit.h.storage.get('rt:sessions')
  assert.equal(registry.codex.roomId, sRoomId)
  assert.equal(registry.codex.seatId, 's1')
  assert.equal(registry['codex-2'], undefined)
  assert.ok((await envSplit.h.hook('session.beforeTool', { sessionId: 'codex' })).deny)
  assert.equal(await envSplit.h.hook('session.beforeTool', { sessionId: 'codex-2' }), undefined)
  assert.equal(envSplit.round().synthesis.replyStatus, 'failed')
  assert.equal(envSplit.round().synthesis.bodyId, null)
  assert.ok(!splitReads.includes('codex-2'))

  // 3. 剩余 2 个 perDay 名额且宿主立即计入 startedToday 但延迟返回新 ID 时，两席并发兜底均成功重建（不重复扣减）
  let seqD = 0
  let failD = false
  const dynD = [
    { id: 'codex-1', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-2', agent: 'pi', mode: null, state: 'ready', projectKey: null },
    { id: 'codex-3', agent: 'codex', mode: 'read-only', state: 'ready', projectKey: null },
    { id: 'pi-4', agent: 'pi', mode: null, state: 'ready', projectKey: null },
  ]
  const envD = setup({
    sessions: dynD,
    toolsCall({ name, input }) {
      if (name === 'list_agents') return { data: agents }
      return { data: { id: input.agent + '-' + (++seqD) } }
    },
    sessionsSend({ id }) {
      if (failD) throw new Error('thread-store conflict on ' + id)
      return { id, delivered: 'sent' }
    },
  }, [
    'const origCall = kettu.call',
    'let startsSeen = 0',
    'kettu.call = async (call, ...args) => {',
    '  if (call === "tools.call" && args[0] === "start_session") {',
    '    startsSeen++',
    '    await new Promise(r => setTimeout(r, 10))',
    '  }',
    '  if (call === "sessions.limits") return { atOnce: null, perDay: 4, working: 0, startedToday: startsSeen, widestMode: "default" }',
    '  return origCall(call, ...args)',
    '}',
  ].join('\n'))
  const startD = envD.start({ mode: 'discussion' })
  await tick()
  await envD.h.advance(20)
  await startD
  await envD.end('codex-1', '首轮甲')
  await envD.end('pi-2', '首轮乙')
  failD = true
  const r2D = envD.ui('round:start', { kind: 'discuss', userPrompt: '双席并发兜底' })
  await tick()
  await envD.h.advance(30)
  await r2D
  assert.equal(envD.room().seats[0].sessionId, 'codex-3')
  assert.equal(envD.room().seats[1].sessionId, 'pi-4')
  assert.equal(envD.round().seats[0].replyStatus, 'pending')
  assert.equal(envD.round().seats[1].replyStatus, 'pending')
})
