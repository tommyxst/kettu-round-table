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

function isSessionWorking(session) {
  return Boolean(session && (['starting', 'running', 'awaiting_permission'].includes(session.state)
    || session.waiting || session.background || session.turnStartedAt))
}

function isFailedSession(session) {
  return Boolean(session && !session.archived && !isSessionWorking(session)
    && (session.state === 'failed' || session.attention === 'error'))
}

function idle(session) {
  return Boolean(session && (session.state === 'ready' || session.state === 'closed') && !isSessionWorking(session))
}

function formatDispatchError(raw, fallback) {
  const line = typeof raw === 'string'
    ? raw.replace(/\r\n/g, '\n').split('\n').map(s => s.trim()).find(Boolean) || ''
    : ''
  if (!line) return fallback
  return fallback + '（' + (line.length > 160 ? line.slice(0, 160) + '…' : line) + '）'
}

async function hasStartQuota() {
  try {
    const { atOnce, working, perDay, startedToday } = await kettu.call('sessions.limits')
    return (atOnce == null || atOnce - working >= 1) && (perDay == null || perDay - startedToday >= 1)
  } catch {
    return false
  }
}

async function checkSession(room, seat, { allowFailed = false, skipDriftOnFailed = false } = {}) {
  const id = seat.sessionId
  await assertOwnedSession(id, room.id, seat.seatId)
  const session = await kettu.call('sessions.get', id)
  check(session && !session.archived, seat.label + '的原会话已归档，请解除绑定后再试')
  const failed = isFailedSession(session)
  if (!failed || !allowFailed) {
    check(idle(session), failed
      ? seat.label + '的原会话已出错（状态：' + session.state + '），请解除绑定后再试'
      : seat.label + '的原会话仍在运行或等待处理（状态：' + session.state + '），请稍候再试')
  }
  if (!(failed && skipDriftOnFailed)) {
    const modeOk = session.mode == null || seat.mode == null || session.mode === seat.mode
    check(session.agent === seat.agent && (session.projectKey ?? null) === (room.projectKey ?? null) && modeOk,
      seat.label + '的原会话设置已变化（模式：' + (session.mode ?? '无') + '），请解除绑定后再试')
  }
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

async function startFreshSeatSession(room, round, seat, task, prompt) {
  const project = room.toolPolicy === 'scoped_review' ? room.projectPath : null
  const args = { prompt, agent: seat.agent, project, title: room.title + ' · ' + seat.label, report: false }
  for (const key of ['model', 'effort', 'role', 'mode']) if (seat[key]) args[key] = seat[key]
  const result = await kettu.call('tools.call', 'start_session', args)
  /** @type {any} */
  const data = result.data
  check(!result.failed && typeof data?.id === 'string' && data.id,
    formatDispatchError(result?.text, '启动会话失败'))
  const oldId = seat.sessionId
  if (oldId && oldId !== data.id) {
    invalidateStream(oldId)
    clearStreamEntries(oldId, round.roundNo, task.execId)
    drainingBlindSessions.delete(oldId)
    drainedBlindSessions.delete(oldId)
    ownedSessions?.delete(oldId)
  }
  seat.sessionId = data.id
  seat.lastSettledEndedAt = 0
  seat.drainingBlindSessionId = null
  seat.taintedSessionId = null
  task.targetSessionId = data.id
  task.baselineEndedAt = 0
  if (!ownedSessions) ownedSessions = new Map()
  ownedSessions.set(data.id, { roomId: room.id, seatId: seat.seatId,
    toolPolicy: room.toolPolicy, projectPath: room.projectPath })
  beginStream(data.id, room.id, round.roundNo, task.execId, true)
}

function isTaintedBlindSeat(seat) {
  return Boolean(seat.sessionId && seat.taintedSessionId === seat.sessionId)
}

function markBlindTainted(room, seatId, sessionId = null) {
  const seat = seatById(room, seatId)
  const id = sessionId ?? seat.sessionId
  if (id && seat.sessionId === id) seat.taintedSessionId = id
}

function shouldRotateBlindSeat(seat) {
  const id = seat.sessionId
  if (!id) return false
  if (isTaintedBlindSeat(seat)) return true
  if (drainingBlindSessions.has(id)) return true
  if (seat.drainingBlindSessionId === id && !drainedBlindSessions.has(id)) return true
  return false
}

function markBlindDraining(room, round, task) {
  if (!round.blind || task === round.synthesis || task.visibility !== 'hidden') return
  const seat = seatById(room, task.seatId)
  const id = seat.sessionId ?? task.targetSessionId
  if (!id) return
  drainedBlindSessions.delete(id)
  drainingBlindSessions.add(id)
  if (seat.sessionId === id) seat.drainingBlindSessionId = id
}

function isolateUnpublishedBlindTask(room, round, task) {
  if (!round.blind || task === round.synthesis || task.visibility !== 'hidden') return
  // 换绑时 room 先于 round 落盘，旧任务编号不能覆盖当前席位的隔离标记。
  markBlindTainted(room, task.seatId)
  markBlindDraining(room, round, task)
}

async function dispatchTasks(room, round, tasks) {
  const plans = await Promise.all(tasks.map(async task => {
    const seat = seatById(room, task.seatId)
    let rotate = shouldRotateBlindSeat(seat)
    let reusedClosedSession = false
    if (seat.sessionId && rotate) {
      // 轮换旧盲答会话前仍须确认旧会话已停止：运行中或状态未知时不得释放其工具拦截。
      await assertOwnedSession(seat.sessionId, room.id, seat.seatId)
      const prior = await kettu.call('sessions.get', seat.sessionId).catch(() => null)
      check(prior && !isSessionWorking(prior),
        seat.label + '的上一轮会话仍在运行或状态未确认，请先停止或等待结束后再试')
    } else if (seat.sessionId) {
      const session = await checkSession(room, seat, { allowFailed: true, skipDriftOnFailed: true })
      if (isFailedSession(session)) {
        rotate = true
      } else {
        reusedClosedSession = session.state === 'closed'
        task.targetSessionId = seat.sessionId
        task.baselineEndedAt = Math.max(seat.lastSettledEndedAt, session.lastTurn?.endedAt ?? 0)
      }
    }
    if (!seat.sessionId || rotate) {
      // 轮换或新建尚未成功前保持 targetSessionId 为 null，避免中途重启后巡检把旧会话上一轮回复收进新轮。
      task.targetSessionId = null
    }
    const prompt = await buildPrompt(room, round, seat, task === round.synthesis)
    return { task, seat, prompt, rotate, reusedClosedSession }
  }))
  const starts = plans.filter(p => !p.seat.sessionId || p.rotate).length
  checkLimits(await kettu.call('sessions.limits'), tasks.length, starts)
  // 并发发送失败兜底时串行执行配额校验与建会话，既防争抢同一名额也防与宿主计数重复扣减。
  let fallbackChain = Promise.resolve()
  /** @template T @param {() => Promise<T>} fn */
  const runFallbackStart = fn => {
    const next = fallbackChain.then(fn)
    fallbackChain = next.then(() => {}, () => {})
    return next
  }
  await saveRoom(room, round)
  await publishRoom(room)
  await Promise.all(plans.map(async ({ task, seat, prompt, rotate, reusedClosedSession }) => {
    try {
      if (seat.sessionId && !rotate) {
        const oldId = seat.sessionId
        await assertOwnedSession(oldId, room.id, seat.seatId)
        beginStream(oldId, room.id, round.roundNo, task.execId, false)
        try {
          await kettu.call('sessions.send', { id: oldId, text: prompt })
          if (reusedClosedSession) {
            hibernatedWakeCandidates.set(streamKey(oldId, round.roundNo, task.execId), {
              sentAt: now(), hadOutput: false, recovered: false,
            })
          }
        } catch (sendErr) {
          // 仅在明确确认旧会话未归档、未运行且没有新增完成回合时，串行核验配额并用干净新会话兜底。
          invalidateStream(oldId)
          clearStreamEntries(oldId, round.roundNo, task.execId)
          const current = await kettu.call('sessions.get', oldId).catch(() => null)
          const noNewTurn = !current?.lastTurn?.endedAt || current.lastTurn.endedAt <= task.baselineEndedAt
          const canFallback = Boolean(current && !current.archived && !isSessionWorking(current) && noNewTurn)
          if (canFallback) {
            const recovered = await runFallbackStart(async () => {
              if (!await hasStartQuota()) return false
              await startFreshSeatSession(room, round, seat, task, prompt)
              return true
            })
            if (!recovered) throw sendErr
          } else {
            throw sendErr
          }
        }
      } else {
        await startFreshSeatSession(room, round, seat, task, prompt)
      }
    } catch (err) {
      const boundId = task.targetSessionId ?? seat.sessionId
      if (boundId) {
        invalidateStream(boundId)
        clearStreamEntries(boundId, round.roundNo, task.execId)
      }
      failTask(room, round, task, formatDispatchError(err?.message, '席位启动失败，请检查模型、权限或可用额度后重试'))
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

function failTask(room, round, task, error, status = 'failed') {
  isolateUnpublishedBlindTask(room, round, task)
  if (!task.bodyId) task.replyStatus = status
  task.error = error
  task.sessionStatus = 'idle'
  task.doing = null
}

function confirmedStopped(session) {
  return Boolean(session && !isSessionWorking(session) && (idle(session) || isFailedSession(session) || session.archived))
}

async function stopOwnedSession(room, seatId, id) {
  await assertOwnedSession(id, room.id, seatId)
  try {
    await kettu.call('sessions.stop', { id })
  } catch {
    // 停止请求可能已经送达，仍须核对会话状态。
  }
  return confirmedStopped(await kettu.call('sessions.get', id).catch(() => null))
}

async function stopTask(room, task) {
  const id = task.targetSessionId === null ? null : (task.targetSessionId ?? seatById(room, task.seatId).sessionId)
  task.sessionStatus = 'idle'
  if (!id || await stopOwnedSession(room, task.seatId, id)) return
  task.sessionStatus = 'stop_unknown'
  task.error = '尚未确认会话已停止，请查看原会话'
}

async function cancelExecution(roomId, roundNo, execId = null, { revealSubmitted = false } = {}) {
  const room = await getRoom(roomId)
  const round = await getRound(roomId, roundNo)
  const running = roundTasks(round).filter(t => t.replyStatus === 'pending' && (!execId || t.execId === execId))
  check(running.length, '这项任务已经结束')
  const wasUnsettled = !round.settledOutcome
  if (wasUnsettled) {
    round.cancelledAt = now()
    round.revealSubmitted = revealSubmitted
  } else {
    check(!revealSubmitted, '本轮已结束，不能再次亮牌')
  }
  for (const task of running) {
    const id = task.targetSessionId ?? seatById(room, task.seatId).sessionId
    invalidateStream(id)
    clearStreamEntries(id, round.roundNo, task.execId)
    failTask(room, round, task, null, 'cancelled')
    task.sessionStatus = 'stopping'
  }
  if (round.blind && wasUnsettled && !execId) {
    // 停止盲答时包含已隐藏交卷的席位；提前亮牌时包含未产出公开正文的所有席位，防止后续公开轮复用带未公开上下文的会话。
    for (const task of round.seats) {
      if (!revealSubmitted || !task.bodyId) isolateUnpublishedBlindTask(room, round, task)
    }
  }
  settleRound(round)
  await saveRoom(room, round)
  await publishRoom(room)
  await Promise.all(running.map(task => stopTask(room, task)))
  await saveRoom(room, round)
  return room
}

async function checkRoomStopped(room, archiveSessions = false) {
  check(!room.activeRound, '请先停止讨论')
  const seats = room.seats.filter(s => s.sessionId)
  for (const seat of seats) {
    if (archiveSessions) {
      await checkSession(room, seat, { allowFailed: true })
      continue
    }
    const session = await kettu.call('sessions.get', seat.sessionId).catch(() => null)
    check(confirmedStopped(session), seat.label + '的会话仍在运行或状态未确认，请稍后重试')
  }
  return seats
}

async function archiveRoom(room, archiveSessions) {
  const seats = await checkRoomStopped(room, archiveSessions)
  if (archiveSessions) {
    for (const seat of seats) {
      await assertOwnedSession(seat.sessionId, room.id, seat.seatId)
      await kettu.call('sessions.archive', { id: seat.sessionId })
    }
  }
  for (const seat of seats) {
    seat.sessionId = null
    seat.drainingBlindSessionId = null
    seat.taintedSessionId = null
  }
  room.archived = true
  await saveRoom(room)
}

function addUsage(totals, usage) {
  totals.inputTokens += usage?.inputTokens ?? 0
  totals.outputTokens += usage?.outputTokens ?? 0
  if (usage?.estUsd == null) totals.partialCost = true
  else totals.estUsd = (totals.estUsd ?? 0) + usage.estUsd
}

const MAX_REPLY_CHARS = 200000
const INCOMPLETE_REPLY_PREFIX = '[注意：该回复可能不完整，请查看原会话核对。]\n\n'

async function readCleanFallbackReply(id) {
  const { turns } = await kettu.call('sessions.read', { id, limit: 1 })
  const turn = turns.at(-1)
  const raw = turn?.assistant
  if (!raw?.trim()) return ''
  let tools = turn.tools
  let toolsOmitted = turn.toolsOmitted
  if (tools === undefined && hasToolHeader(raw)) {
    const detailed = await kettu.call('sessions.read', { id, limit: 1, tools: true, toolOutput: 1000 }).catch(() => null)
    const detailedTurn = detailed?.turns?.at(-1)
    if (detailedTurn) {
      tools = detailedTurn.tools
      toolsOmitted = detailedTurn.toolsOmitted
    }
  }
  return stripReadArtifacts(raw, tools, toolsOmitted)
}

function incompleteStreamReply(streamed) {
  if (!streamed?.text?.trim()) return ''
  return INCOMPLETE_REPLY_PREFIX + streamed.text
}

async function collectReply(room, round, task, session, event, binding = null) {
  const seat = seatById(room, task.seatId)
  const endedAt = session.lastTurn?.endedAt
  if (!endedAt || endedAt <= task.baselineEndedAt || endedAt <= seat.lastSettledEndedAt) return false
  const id = task.targetSessionId === null ? null : (task.targetSessionId ?? seat.sessionId)
  if (!id) return false
  // 巡检抢先收卷时无法确认旧盲答的 turnEnded 与最后分片已排空，统一登记盲答隔离。
  if (!binding) markBlindDraining(room, round, task)
  if (event.outcome !== 'end_turn') {
    takeStreamReply(id, round.roundNo, task.execId)
    invalidateStream(id)
    seat.lastSettledEndedAt = endedAt
    task.durationMs = event.durationMs ?? session.lastTurn.durationMs
    addUsage(room.totals, event.usage)
    failTask(room, round, task, '会话已中断，请查看原会话后重试')
    return true
  }
  await assertOwnedSession(id, room.id, seat.seatId)
  if (!binding?.complete) {
    // 巡检路径不能假定 session.output 已排空：读取失败时保留任务等待正常 turnEnded 或下一次巡检；若读回为空但有流式草稿，必须标明不完整。
    let text
    try {
      text = await readCleanFallbackReply(id)
    } catch {
      return false
    }
    const streamed = takeStreamReply(id, round.roundNo, task.execId)
    invalidateStream(id)
    seat.lastSettledEndedAt = endedAt
    task.durationMs = event.durationMs ?? session.lastTurn.durationMs
    addUsage(room.totals, event.usage)
    if (!text.trim() && streamed?.text?.trim()) text = incompleteStreamReply(streamed)
    return finalizeReply(room, round, task, text)
  }
  const streamed = takeStreamReply(id, round.roundNo, task.execId)
  invalidateStream(id)
  seat.lastSettledEndedAt = endedAt
  task.durationMs = event.durationMs ?? session.lastTurn.durationMs
  addUsage(room.totals, event.usage)
  let text = ''
  if (streamed && streamed.complete && !streamed.cut && streamed.text.trim()) {
    text = streamed.text
  } else {
    try {
      text = await readCleanFallbackReply(id)
      if (!text.trim() && streamed?.text?.trim()) text = incompleteStreamReply(streamed)
    } catch {
      if (streamed?.text?.trim()) {
        text = incompleteStreamReply(streamed)
      } else {
        failTask(room, round, task, '无法读取回复，请检查会话和插件权限')
        return true
      }
    }
  }
  return finalizeReply(room, round, task, text)
}

async function finalizeReply(room, round, task, rawText) {
  let text = trimEdgeBlankLines(rawText)
  if (text.length > MAX_REPLY_CHARS) {
    text = text.slice(0, MAX_REPLY_CHARS) + '\n\n[正文过长，后续内容已截断，请查看原会话]'
  }
  if (!text) {
    failTask(room, round, task, '席位没有返回正文', 'missing')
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
  if (task.targetSessionId && seat.sessionId && task.targetSessionId !== seat.sessionId) {
    const seatOwner = await ownerOf(seat.sessionId)
    if (!seatOwner || (seatOwner.roomId === room.id && seatOwner.seatId === seat.seatId)) {
      // 房间先于登记表和轮次写入。先恢复当前绑定的拦截，再停止新会话，不能收取旧回复。
      for (const id of [task.targetSessionId, seat.sessionId]) {
        invalidateStream(id)
        clearStreamEntries(id, round.roundNo, task.execId)
      }
      await syncSessionRegistry(room, false)
      task.targetSessionId = seat.sessionId
      failTask(room, round, task, '会话绑定状态未同步，请重试')
      await stopTask(room, task)
      return true
    }
  }
  if (task.replyStatus === 'pending' && task.targetSessionId === null) {
    // 轮换或新建会话中途进程重启：目标会话从未绑定，绝不能去读旧会话的 lastTurn。
    failTask(room, round, task, '会话未能完成启动，请重试')
    return true
  }
  const boundId = task.targetSessionId ?? seat.sessionId
  const session = boundId && await kettu.call('sessions.get', boundId).catch(() => null)
  if (boundId) {
    const owner = await ownerOf(boundId)
    // 冷启动按房间补齐的拦截登记不能代替收卷前对实际会话的核验。
    const drifted = session && (session.agent !== seat.agent || (session.projectKey ?? null) !== (room.projectKey ?? null))
    const conflict = owner && (owner.roomId !== room.id || owner.seatId !== seat.seatId)
    if (conflict || (drifted && (!owner || task.replyStatus === 'pending')) || (!owner && (!session || session.archived))) {
      failTask(room, round, task, '会话绑定状态未同步，请重试')
      return true
    }
    if (!owner) {
      seat.sessionId = boundId
      ownedSessions.set(boundId, { roomId: room.id, seatId: seat.seatId,
        toolPolicy: room.toolPolicy, projectPath: room.projectPath })
      await saveRoom(room, round)
    }
  }
  if (task.replyStatus !== 'pending') {
    if (confirmedStopped(session)) {
      task.sessionStatus = 'idle'
      task.error = null
      return true
    }
    return false
  }
  if (session?.lastTurn && await collectReply(room, round, task, session, session.lastTurn)) return true
  if (error || session?.attention === 'error' || session?.state === 'failed' || session?.archived) {
    invalidateStream(boundId)
    clearStreamEntries(boundId, round.roundNo, task.execId)
    failTask(room, round, task, session?.state === 'failed'
      ? '原会话出错，可直接重试（将自动使用新会话）或查看原会话'
      : '会话出现错误，请查看原会话')
    return true
  }
  let changed = false
  if (session && !idle(session)) {
    changed = setWaiting(task, !!session.waiting || session.state === 'awaiting_permission')
  }
  const waiting = task.sessionStatus === 'waiting_user'
  if (now() >= (waiting ? task.waitingDeadlineAt : task.deadlineAt)) {
    invalidateStream(boundId)
    clearStreamEntries(boundId, round.roundNo, task.execId)
    failTask(room, round, task, waiting ? '等待确认已超过 15 分钟' : '席位回复超时')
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
// 每个会话维护执行代次，隔离打断盲答与立即重派之间的在途事件；未观察到旧盲答 turnEnded 前禁止复用旧会话。
const sessionEpoch = new Map()
const trackedStreams = new Map()
const drainingBlindSessions = new Set()
const drainedBlindSessions = new Set()
// 仅记录本进程内复用 closed 会话刚送出的任务，防止插件重启后误判零输出或跨窗口重复重建。
const hibernatedWakeCandidates = new Map()

function streamKey(id, roundNo, execId) {
  return [id, roundNo, execId].join(':')
}

function beginStream(id, roomId, roundNo, execId, fromStartSession) {
  if (!id) return
  const epoch = (sessionEpoch.get(id) ?? 0) + 1
  sessionEpoch.set(id, epoch)
  trackedStreams.set(id, { roomId, roundNo, execId, epoch, fromStartSession })
}

function invalidateStream(id) {
  if (!id) return
  sessionEpoch.set(id, (sessionEpoch.get(id) ?? 0) + 1)
  trackedStreams.delete(id)
}

function captureOutputBinding(id) {
  if (!id) return undefined
  if (!sessionEpoch.has(id)) return null
  return trackedStreams.get(id)
}

function clearStreamEntries(id, roundNo, execId) {
  if (!id) return
  const key = streamKey(id, roundNo, execId)
  streamEntries.delete(key)
  hibernatedWakeCandidates.delete(key)
}

function joinStreamEntries(entries, streaming = false) {
  const parts = []
  let fenceChar = ''
  let fenceLen = 0
  for (const raw of entries.values()) {
    const normalized = String(raw ?? '').replace(/\r\n/g, '\n')
    const trimmed = trimEdgeBlankLines(normalized)
    if (!trimmed) continue
    if (!streaming) {
      parts.push(trimmed)
      continue
    }
    const lines = trimmed.split('\n')
    const kept = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (fenceChar) {
        kept.push(line)
        const close = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
        if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
          fenceChar = ''
          fenceLen = 0
        }
        continue
      }
      if (i === lines.length - 1 && isPendingNoticePrefix(line)) continue
      const open = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
      if (open) {
        fenceChar = open[1][0]
        fenceLen = open[1].length
      }
      kept.push(line)
    }
    const piece = trimEdgeBlankLines(kept.join('\n'))
    if (piece) parts.push(piece)
  }
  return stripSystemNotices(parts.join('\n\n'), false)
}

function takeStreamReply(id, roundNo, execId) {
  if (!id) return null
  const key = streamKey(id, roundNo, execId)
  hibernatedWakeCandidates.delete(key)
  const state = streamEntries.get(key)
  if (!state) return null
  streamEntries.delete(key)
  return { text: joinStreamEntries(state.entries, false), cut: state.cutEntries.size > 0, complete: state.complete }
}

function accumulateStreamChunk(id, roundNo, execId, chunk, complete) {
  const key = streamKey(id, roundNo, execId)
  let state = streamEntries.get(key)
  if (!state) {
    state = { entries: new Map(), cutEntries: new Set(), complete: Boolean(complete), pushedStream: false }
    streamEntries.set(key, state)
  } else if (!complete) {
    state.complete = false
  }
  const entryKey = chunk.entry ?? '__default__'
  const prev = state.entries.get(entryKey) || ''
  state.entries.set(entryKey, chunk.replace ? chunk.text : prev + chunk.text)
  if (chunk.cut) state.cutEntries.add(entryKey)
  else if (chunk.replace) state.cutEntries.delete(entryKey)
  return state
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
  if (!room.activeRound || seatById(room, owner.seatId).sessionId !== id) return
  const round = await getRound(room.id, room.activeRound)
  const task = roundTasks(round).find(t => t.seatId === owner.seatId && t.replyStatus === 'pending'
    && (t.targetSessionId === undefined || t.targetSessionId === id))
  if (task) return { room, round, task }
}

function resolveOutputBinding(id, room, round, task, capturedBinding) {
  if (capturedBinding === undefined) return null
  const current = trackedStreams.get(id)
  if (capturedBinding) {
    if (!current || current.epoch !== capturedBinding.epoch || current.roomId !== room.id
      || current.roundNo !== round.roundNo || current.execId !== task.execId) return null
    return { complete: true }
  }
  if (current) {
    // capturedBinding === null 表示事件到达时会话尚未进入本进程登记表：仅放行首次 start_session 的同轮首回合。
    if (!current.fromStartSession || current.epoch !== 1 || current.roomId !== room.id
      || current.roundNo !== round.roundNo || current.execId !== task.execId) return null
    return { complete: true }
  }
  return { complete: false }
}

async function maybeRecoverHibernatedSession(room, round, task) {
  if (task.replyStatus !== 'pending') return false
  const seat = seatById(room, task.seatId)
  const id = task.targetSessionId ?? seat.sessionId
  if (!id) return false
  const key = streamKey(id, round.roundNo, task.execId)
  const candidate = hibernatedWakeCandidates.get(key)
  if (!candidate || candidate.recovered || candidate.hadOutput) return false
  if (now() - candidate.sentAt > 30000) {
    hibernatedWakeCandidates.delete(key)
    return false
  }
  if (streamEntries.has(key)) {
    hibernatedWakeCandidates.delete(key)
    return false
  }
  // 必须以实时查询结果为准：查询失败或已恢复健康/仍在运行均不触发重建。
  const live = await kettu.call('sessions.get', id).catch(() => null)
  if (!live || live.archived || isSessionWorking(live) || !isFailedSession(live)) return false
  if (live.lastTurn?.endedAt && live.lastTurn.endedAt > task.baselineEndedAt) return false
  if (!await hasStartQuota()) return false
  candidate.recovered = true
  hibernatedWakeCandidates.delete(key)
  try {
    const prompt = await buildPrompt(room, round, seat, task === round.synthesis)
    await startFreshSeatSession(room, round, seat, task, prompt)
  } catch (err) {
    invalidateStream(id)
    clearStreamEntries(id, round.roundNo, task.execId)
    failTask(room, round, task, formatDispatchError(err?.message, '原休眠会话唤醒失败，自动重建会话也未成功'))
  }
  return true
}

function isStaleErrorEvent(eventSession, liveSession) {
  if (!liveSession || liveSession.archived) return false
  const eventSaidFailed = eventSession?.state === 'failed' || eventSession?.attention === 'error'
  if (!eventSaidFailed) return false
  return !isFailedSession(liveSession) && liveSession.state !== 'failed' && liveSession.attention !== 'error'
}

async function handleSession(type, event, capturedBinding = null) {
  const id = event.sessionId ?? event.session.id
  const context = await activeTask(id)
  if (!context) return
  const { room, round, task } = context
  const { session } = event
  const target = { roomId: room.id, roundNo: round.roundNo, seatId: task.seatId, execId: task.execId }
  if (type === 'output') {
    const binding = resolveOutputBinding(id, room, round, task, capturedBinding)
    if (!binding) return
    const wakeCandidate = hibernatedWakeCandidates.get(streamKey(id, round.roundNo, task.execId))
    if (wakeCandidate && event.chunks.length) wakeCandidate.hadOutput = true
    let state = null
    for (const chunk of event.chunks) {
      if (chunk.kind === 'reply') {
        state = accumulateStreamChunk(id, round.roundNo, task.execId, chunk, binding.complete)
      }
    }
    if (!state) return
    if (task.visibility === 'hidden' || (round.blind && task !== round.synthesis)) return
    const text = joinStreamEntries(state.entries, true)
    if (!text && !state.pushedStream) return
    state.pushedStream = Boolean(text)
    queueUpdate(id, { ...target, type: 'seat:stream', text, replace: true })
    return
  }
  if (type === 'turnEnded') {
    const binding = resolveOutputBinding(id, room, round, task, capturedBinding)
    if (!binding) return
    if (!await collectReply(room, round, task, session, event, binding)) return
  } else if (type === 'archived') {
    invalidateStream(id)
    clearStreamEntries(id, round.roundNo, task.execId)
    failTask(room, round, task, '会话已被归档，请解除绑定后重试')
  } else if (event.reason === 'error') {
    const live = await kettu.call('sessions.get', id).catch(() => null)
    if (isStaleErrorEvent(session, live)) return
    if (await maybeRecoverHibernatedSession(room, round, task)) {
      await updateRound(room, round)
      return
    }
    await reconcile(room, round, task, true)
  } else {
    const waiting = event.reason === 'permission' || !!session.waiting || session.state === 'awaiting_permission'
    const changed = setWaiting(task, waiting)
    task.doing = safeDoing(session.doing)
    queueUpdate(id, { ...target, type: 'seat:activity', sessionStatus: task.sessionStatus,
      doing: task.doing, waiting: session.waiting ?? Number(waiting) })
    if (!changed) return
    if (waiting) await notifyRoom(room, 'seat-needs-user', task.displayLabel + '正在等待确认')
  }
  await updateRound(room, round)
}
