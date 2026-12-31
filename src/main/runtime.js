function parseAgentLines(text) {
  const agents = []
  for (const line of String(text || '').split(/^Roles:/m)[0].split('\n')) {
    const header = line.match(/^([^\s,;]+?): (.+?)(?: \(([^)]+)\))?, (\w+)/)
    if (!header) continue
    // 档位和服务等级也含逗号、分号，先把整个方括号作为一项处理。
    const section = name => line.match(new RegExp('; ' + name + ' (.*?)(?=; (?:modes|models|efforts|limits|service_tiers) |$)'))?.[1] ?? ''
    const split = s => s ? s.split(/,\s*/) : []
    const models = []
    for (const item of section('models').matchAll(/(?:^|,\s*)([^, ]+)(?: \[([^\]]*)\])?/g)) {
      models.push({ id: item[1], efforts: split(item[2]?.split(';')[0]) })
    }
    const limits = [...section('limits').matchAll(/(?:^|\), )([^()]+?) (\d+(?:\.\d+)?)% left/g)]
      .map(m => ({ window: m[1], remaining_percent: Number(m[2]) }))
    agents.push({
      id: header[1], name: header[2], harnessName: header[3] ?? null, status: header[4],
      modes: split(section('modes')), models, limits,
    })
  }
  return agents
}

async function loadCatalog(checkRoot = false) {
  const [{ agents }, { projects }, { roles }, limits, { accounts }, result, workspaceRoot] = await Promise.all([
    kettu.call('workspace.agents'), kettu.call('workspace.projects', { includeArchived: checkRoot }), kettu.call('workspace.roles'),
    kettu.call('sessions.limits'), kettu.call('usage.limits.list'),
    kettu.call('tools.call', 'list_agents', { limits: true }), getWorkspaceRoot(),
  ])
  if (checkRoot) checkWorkspaceRoot(workspaceRoot, projects)
  /** @type {any} */
  const data = result?.data
  const details = Array.isArray(data) ? data : data?.agents ?? parseAgentLines(result?.text)
  const all = new Map(agents.map(a => [a.id, a]))
  for (const a of details) if (!all.has(a.id)) all.set(a.id, a)
  return {
    type: 'catalog', limits, workspaceRoot,
    projects: projects.filter(p => !p.archived && !p.missing).map(({ projectKey, projectName, projectPath }) =>
      ({ projectKey, projectName, projectPath })),
    roles: roles.map(({ name, title }) => ({ name, title })),
    agents: [...all.values()].map(item => {
      const { id, name, state } = item
      const a = details.find(d => d.id === id) ?? {}
      const matchedAccounts = accounts.filter(c => c.agentId === id)
      const windows = matchedAccounts.flatMap(c => c.windows).filter(w => w.remainingPercent != null)
      const quotas = windows.length ? windows : a.limits ?? []
      return {
        id, name: name ?? a.name ?? id, state: state ?? a.status,
        harness: item.harness ?? a.harness ?? a.harnessId ?? matchedAccounts[0]?.harnessId ?? null,
        harnessName: a.harnessName ?? null,
        isDefault: Boolean(item.default ?? a.default),
        modes: (a.modes ?? []).map(m => m.id ?? m),
        models: (a.models ?? []).map(m => ({
          id: m.id ?? m, label: m.label ?? m.name ?? m.id ?? m, efforts: m.efforts ?? a.efforts ?? [],
        })),
        limitsSummary: quotas.filter(w => (w.remainingPercent ?? w.remaining_percent) != null)
          .map(w => (w.label ?? w.window) + '余 ' + (w.remainingPercent ?? w.remaining_percent) + '%').join(' · '),
      }
    }),
  }
}

async function syncWatchdog(active) {
  const { schedules } = await kettu.call('background.list')
  const exists = schedules.some(s => s.name === 'watchdog')
  if (active && !exists) await kettu.call('background.schedule', 'watchdog', { every: '1m' })
  if (!active && exists) await kettu.call('background.cancel', 'watchdog')
}

function idle(session) {
  return (session.state === 'ready' || session.state === 'closed') &&
    !session.waiting && !session.background && !session.turnStartedAt
}

async function checkSession(room, seat) {
  const id = seat.sessionId
  await assertOwnedSession(id, room.id, seat.seatId)
  const session = await kettu.call('sessions.get', id)
  check(session && !session.archived, seat.label + '的原会话已归档，请解除绑定后再试')
  check(idle(session), seat.label + '的原会话仍在运行或等待处理（状态：' + session.state + '），请稍候再试')
  const modeOk = session.mode == null || seat.mode == null || session.mode === seat.mode
  check(session.agent === seat.agent && (session.projectKey ?? null) === (room.projectKey ?? null) && modeOk,
    seat.label + '的原会话设置已变化（模式：' + (session.mode ?? '无') + '），请解除绑定后再试')
  return session
}

async function checkAvailable(room) {
  const index = await readIndex()
  check(!room.archived, '归档房间不能继续讨论')
  check(!index.activeRoomId && !room.activeRound, '请先结束正在进行的讨论或总结')
}

function checkLimits({ atOnce, working, perDay, startedToday }, count, starts) {
  check(atOnce == null || atOnce - working >= count, '可同时运行的席位不足，请减少席位或稍后再试')
  check(perDay == null || perDay - startedToday >= starts, '今天可新建的会话数量不足')
}

async function dispatchTasks(room, round, tasks) {
  const starts = tasks.filter(t => !seatById(room, t.seatId).sessionId).length
  checkLimits(await kettu.call('sessions.limits'), tasks.length, starts)
  const plans = await Promise.all(tasks.map(async task => {
    const seat = seatById(room, task.seatId)
    if (seat.sessionId) {
      const session = await checkSession(room, seat)
      task.baselineEndedAt = Math.max(seat.lastSettledEndedAt, session.lastTurn?.endedAt ?? 0)
    }
    const prompt = await buildPrompt(room, round, seat, task === round.synthesis)
    return { task, seat, prompt }
  }))
  await saveRoom(room, round)
  await publishRoom(room)
  await Promise.all(plans.map(async ({ task, seat, prompt }) => {
    try {
      if (seat.sessionId) {
        await assertOwnedSession(seat.sessionId, room.id, seat.seatId)
        await kettu.call('sessions.send', { id: seat.sessionId, text: prompt })
      } else {
        const project = room.toolPolicy === 'scoped_review' ? room.projectPath : null
        const args = { prompt, agent: seat.agent, project, title: room.title + ' · ' + seat.label, report: false }
        for (const key of ['model', 'effort', 'role', 'mode']) if (seat[key]) args[key] = seat[key]
        const result = await kettu.call('tools.call', 'start_session', args)
        /** @type {any} */
        const data = result.data
        check(!result.failed && typeof data?.id === 'string' && data.id, '启动会话失败')
        seat.sessionId = data.id
        if (!ownedSessions) ownedSessions = new Map()
        ownedSessions.set(data.id, { roomId: room.id, seatId: seat.seatId,
          toolPolicy: room.toolPolicy, projectPath: room.projectPath })
      }
    } catch {
      failTask(task, '席位启动失败，请检查模型、权限或可用额度后重试')
    }
  }))
  settleRound(round)
  await saveRoom(room, round)
}

async function startRound(room, message) {
  const { kind, targetSeatIds } = message
  check(['discuss', 'blind_r1', 'cross_exam'].includes(kind), '请选择讨论方式')
  check(room.lastRoundNo < room.maxRounds, '已达到房间轮数上限')
  if (kind === 'blind_r1') check(!room.lastRoundNo, '首轮盲答只能在第一轮发起')
  const seats = room.seats.filter(s => !s.muted)
  check(targetSeatIds == null || (Array.isArray(targetSeatIds) &&
    targetSeatIds.every(id => seats.some(s => s.seatId === id))), '请选择未静音的席位')
  const targets = seats.filter(s => !targetSeatIds || targetSeatIds.includes(s.seatId))
  check(targets.length, '请至少选择一个未静音的席位')
  const blind = kind === 'blind_r1' || message.blind === true
  const sourceRound = room.lastRoundNo || null
  if (kind === 'cross_exam') {
    const prior = sourceRound && await getRound(room.id, sourceRound)
    check(prior?.settledOutcome && prior.seats.some(t => t.bodyId && t.visibility === 'revealed'), '请先亮牌再交叉质疑')
  }
  const userPrompt = field(message.userPrompt, '本轮问题', 10000, true) || null
  if (message.interruptRunning === true && room.activeRound) {
    room = await cancelExecution(room.id, room.activeRound)
  }
  await checkAvailable(room)
  const round = {
    roundNo: ++room.lastRoundNo, kind, blind, anonymized: kind === 'cross_exam' || message.anonymize === true,
    createdAt: now(), userPrompt, sourceRound, snapshotId: room.snapshotId, briefVersion: room.briefVersion,
    seats: targets.map(s => newTask(s, blind)), synthesis: null, settledOutcome: null, cancelledAt: null,
  }
  await dispatchTasks(room, round, round.seats)
  return room
}

async function startExtra(room, message) {
  await checkAvailable(room)
  const round = await getRound(room.id, message.roundNo)
  const execId = await newId('exec')
  let task
  if (message.type === 'round:synthesize') {
    check(round.settledOutcome && round.seats.some(t => t.visibility === 'revealed' && t.bodyId),
      '请先亮牌，至少需要一条公开回复')
    check(!round.synthesis?.bodyId, '本轮已有总结')
    task = newTask(seatById(room, message.chairSeatId), false, execId)
    round.synthesis = task
  } else {
    const i = round.seats.findIndex(t => t.seatId === message.seatId)
    check(i >= 0 && ['failed', 'cancelled', 'missing'].includes(round.seats[i].replyStatus),
      '只能重试失败、没有回复或已取消的席位')
    check(!(round.blind && round.settledOutcome === 'stopped'), '已停止的盲答轮不支持重试，请开启新一轮')
    task = newTask(seatById(room, message.seatId), false, execId)
    round.seats[i] = task
  }
  await dispatchTasks(room, round, [task])
}

function failTask(task, error, status = 'failed') {
  if (!task.bodyId) task.replyStatus = status
  task.error = error
  task.sessionStatus = 'idle'
  task.doing = null
}

async function stopTask(room, task) {
  const id = seatById(room, task.seatId).sessionId
  task.sessionStatus = 'idle'
  if (!id) return
  await assertOwnedSession(id, room.id, task.seatId)
  try {
    await kettu.call('sessions.stop', { id })
  } catch {
    // 停止请求可能已经送达，仍须核对会话状态。
  }
  const session = await kettu.call('sessions.get', id).catch(() => null)
  if (session && (idle(session) || session.archived)) return
  task.sessionStatus = 'stop_unknown'
  task.error = '尚未确认会话已停止，请查看原会话'
}

async function cancelExecution(roomId, roundNo, execId = null, { revealSubmitted = false } = {}) {
  const room = await getRoom(roomId)
  const round = await getRound(roomId, roundNo)
  const running = roundTasks(round).filter(t => t.replyStatus === 'pending' && (!execId || t.execId === execId))
  check(running.length, '这项任务已经结束')
  if (!round.settledOutcome) {
    round.cancelledAt = now()
    round.revealSubmitted = revealSubmitted
  } else {
    check(!revealSubmitted, '本轮已结束，不能再次亮牌')
  }
  for (const task of running) {
    clearStreamEntries(seatById(room, task.seatId).sessionId, round.roundNo, task.execId)
    failTask(task, null, 'cancelled')
    task.sessionStatus = 'stopping'
  }
  settleRound(round)
  await saveRoom(room, round)
  await publishRoom(room)
  await Promise.all(running.map(task => stopTask(room, task)))
  await saveRoom(room, round)
  return room
}

async function archiveRoom(room, archiveSessions) {
  check(!room.activeRound, '请先停止讨论')
  const seats = room.seats.filter(s => s.sessionId)
  if (archiveSessions) {
    for (const seat of seats) await checkSession(room, seat)
    for (const seat of seats) {
      await assertOwnedSession(seat.sessionId, room.id, seat.seatId)
      await kettu.call('sessions.archive', { id: seat.sessionId })
    }
  }
  for (const seat of seats) seat.sessionId = null
  room.archived = true
  await saveRoom(room)
}

function addUsage(totals, usage) {
  totals.inputTokens += usage?.inputTokens ?? 0
  totals.outputTokens += usage?.outputTokens ?? 0
  if (usage?.estUsd == null) totals.partialCost = true
  else totals.estUsd = (totals.estUsd ?? 0) + usage.estUsd
}

async function collectReply(room, round, task, session, event) {
  const seat = seatById(room, task.seatId)
  const endedAt = session.lastTurn?.endedAt
  if (!endedAt || endedAt <= task.baselineEndedAt || endedAt <= seat.lastSettledEndedAt) return false
  clearStreamEntries(seat.sessionId, round.roundNo, task.execId)
  seat.lastSettledEndedAt = endedAt
  task.durationMs = event.durationMs ?? session.lastTurn.durationMs
  addUsage(room.totals, event.usage)
  if (event.outcome !== 'end_turn') {
    failTask(task, '会话已中断，请查看原会话后重试')
    return true
  }
  const id = seat.sessionId
  await assertOwnedSession(id, room.id, seat.seatId)
  let text
  try {
    const { turns } = await kettu.call('sessions.read', { id, limit: 1 })
    text = turns.at(-1)?.assistant
  } catch {
    failTask(task, '无法读取回复，请检查会话和插件权限')
    return true
  }
  if (!text?.trim()) {
    failTask(task, '席位没有返回正文', 'missing')
    return true
  }
  const bodyId = await newId(room.id + '_reply')
  await save(bodyKey(bodyId), { roomId: room.id, roundNo: round.roundNo, text })
  Object.assign(task, parseReply(text), {
    bodyId, bodyChars: text.length, bodyPreview: text.slice(0, 240),
    replyStatus: 'replied', sessionStatus: 'idle', doing: null,
  })
  return true
}

async function notifyRoom(room, kind, body) {
  await kettu.call('system.notify', { kind, title: room.title, body, onClick: { roomId: room.id } })
}

async function updateRound(room, round) {
  const previous = round.settledOutcome
  settleRound(round)
  await saveRoom(room, round)
  await publishRoom(room)
  if (!previous && round.settledOutcome) await notifyRoom(room, 'round-ready', '本轮讨论已结束，可以查看结果')
}

function setWaiting(task, waiting) {
  if (waiting && task.sessionStatus === 'busy') {
    task.sessionStatus = 'waiting_user'
    task.waitingSince = now()
    task.waitingDeadlineAt ??= now() + 900000
    return true
  }
  if (!waiting && task.sessionStatus === 'waiting_user') {
    task.sessionStatus = 'busy'
    task.deadlineAt += now() - task.waitingSince
    return true
  }
  return false
}

async function reconcile(room, round, task, error = false) {
  const seat = seatById(room, task.seatId)
  const session = seat.sessionId && await kettu.call('sessions.get', seat.sessionId).catch(() => null)
  if (task.replyStatus !== 'pending') {
    if (session && (idle(session) || session.archived)) {
      task.sessionStatus = 'idle'
      task.error = null
      return true
    }
    return false
  }
  if (session?.lastTurn && await collectReply(room, round, task, session, session.lastTurn)) return true
  if (error || session?.attention === 'error' || session?.state === 'failed' || session?.archived) {
    failTask(task, '会话出现错误，请查看原会话')
    return true
  }
  let changed = false
  if (session && !idle(session)) {
    changed = setWaiting(task, !!session.waiting || session.state === 'awaiting_permission')
  }
  const waiting = task.sessionStatus === 'waiting_user'
  if (now() >= (waiting ? task.waitingDeadlineAt : task.deadlineAt)) {
    failTask(task, waiting ? '等待确认已超过 15 分钟' : '席位回复超时')
    await stopTask(room, task)
    return true
  }
  return changed
}

async function watchdog() {
  const { activeRoomId } = await readIndex()
  await syncWatchdog(activeRoomId)
  if (!activeRoomId) return
  const room = await getRoom(activeRoomId)
  const round = await getRound(room.id, room.activeRound)
  let changed = false
  for (const task of roundTasks(round)) {
    if (task.sessionStatus === 'idle') continue
    if (await reconcile(room, round, task)) changed = true
  }
  if (changed) await updateRound(room, round)
}

// 每次推送前重新确认当前轮次，迟到的定时器不能把上一轮的正文送到新一轮。
const pendingUpdates = new Map()
const streamEntries = new Map()

function streamKey(id, roundNo, execId) {
  return [id, roundNo, execId].join(':')
}

function clearStreamEntries(id, roundNo, execId) {
  if (id) streamEntries.delete(streamKey(id, roundNo, execId))
}

function accumulateStreamChunk(id, roundNo, execId, chunk) {
  const key = streamKey(id, roundNo, execId)
  let entries = streamEntries.get(key)
  if (!entries) {
    entries = new Map()
    streamEntries.set(key, entries)
  }
  const entryKey = chunk.entry ?? '__default__'
  const prev = entries.get(entryKey) || ''
  entries.set(entryKey, chunk.replace ? chunk.text : prev + chunk.text)
  return [...entries.values()].join('')
}

function queueUpdate(id, message) {
  const key = [id, message.roundNo, message.execId, message.type].join(':')
  const pending = pendingUpdates.get(key)
  if (pending) {
    Object.assign(pending, message)
    return
  }
  pendingUpdates.set(key, message)
  setTimeout(() => withLock(async () => {
    pendingUpdates.delete(key)
    const context = await activeTask(id)
    if (!context || context.round.roundNo !== message.roundNo || context.task.execId !== message.execId) return
    await post(message)
  }), 80)
}

async function activeTask(id) {
  const owner = await ownerOf(id)
  if (!owner) return
  const room = await getRoom(owner.roomId)
  if (!room.activeRound) return
  const round = await getRound(room.id, room.activeRound)
  const task = roundTasks(round).find(t => t.seatId === owner.seatId && t.replyStatus === 'pending')
  if (task) return { room, round, task }
}

async function handleSession(type, event) {
  const id = event.sessionId ?? event.session.id
  const context = await activeTask(id)
  if (!context) return
  const { room, round, task } = context
  const { session } = event
  const target = { roomId: room.id, roundNo: round.roundNo, seatId: task.seatId, execId: task.execId }
  if (type === 'output') {
    if (task.visibility === 'hidden' || (round.blind && task !== round.synthesis)) return
    for (const chunk of event.chunks) {
      if (chunk.kind === 'reply') {
        const text = accumulateStreamChunk(id, round.roundNo, task.execId, chunk)
        queueUpdate(id, { ...target, type: 'seat:stream', text, replace: true })
      }
    }
    return
  }
  if (type === 'turnEnded') {
    if (!await collectReply(room, round, task, session, event)) return
  } else if (type === 'archived') {
    clearStreamEntries(id, round.roundNo, task.execId)
    failTask(task, '会话已被归档，请解除绑定后重试')
  } else if (event.reason === 'error') {
    clearStreamEntries(id, round.roundNo, task.execId)
    await reconcile(room, round, task, true)
  } else {
    const waiting = event.reason === 'permission' || !!session.waiting || session.state === 'awaiting_permission'
    const changed = setWaiting(task, waiting)
    task.doing = session.doing ?? null
    queueUpdate(id, { ...target, type: 'seat:activity', sessionStatus: task.sessionStatus,
      doing: task.doing, waiting: session.waiting ?? Number(waiting) })
    if (!changed) return
    if (waiting) await notifyRoom(room, 'seat-needs-user', task.displayLabel + '正在等待确认')
  }
  await updateRound(room, round)
}
