function validateBrief(input, version) {
  const evidence = input?.evidence ?? []
  check(Array.isArray(evidence) && evidence.length <= 20, '最多可添加 20 条材料')
  const brief = {
    version,
    topic: field(input?.topic, '议题', 60000),
    goals: field(input.goals, '讨论目标', 60000, true),
    constraints: field(input.constraints, '约束条件', 60000, true),
    evidence: evidence.map((e, i) => ({
      id: field(e?.id, '材料编号', 32, true) || 'E' + String(i + 1).padStart(2, '0'),
      label: field(e?.label, '材料标题', 120),
      content: field(e.content, '材料内容', 60000),
    })),
  }
  check(utf8ByteLength(JSON.stringify(brief)) <= 190 * 1024, '议题和材料合计过长，请精简后重试')
  return brief
}

async function saveBrief(room, brief) {
  const { id } = room
  if (room.workspaceMode === 'new') await writeWorkspaceBrief(room, brief)
  const snapshotId = await newId(id + '_brief')
  await save(bodyKey(snapshotId), { brief })
  room.snapshotId = snapshotId
  room.briefVersion = brief.version
}

async function prepareRoom(input, catalog) {
  const { mode, seats, maxRounds = 4 } = input
  const workspaceMode = input.workspaceMode ?? (input.projectKey || input.toolPolicy === 'scoped_review' ? 'existing' : 'none')
  check(['none', 'existing', 'new'].includes(workspaceMode), '请选择讨论工作区')
  check(workspaceMode === 'existing' || !input.projectKey, '只有存量项目可以指定项目编号')
  const scoped = workspaceMode !== 'none'
  const toolPolicy = scoped ? 'scoped_review' : 'brief_only'
  check(['discussion', 'review'].includes(mode), '请选择自由讨论或严肃评审')
  check(input.toolPolicy == null || ['brief_only', 'scoped_review'].includes(input.toolPolicy), '请选择席位的工具权限')
  check(Array.isArray(seats) && seats.length >= 2 && seats.length <= 4, '请设置 2 到 4 个席位')
  check(Number.isSafeInteger(maxRounds) && maxRounds > 0, '轮数必须是正整数')
  if (input.startImmediately === true) {
    check(!(await readIndex()).activeRoomId, '请先结束当前讨论')
    checkLimits(catalog.limits, seats.length, seats.length)
  }
  const project = workspaceMode === 'existing' && input.projectKey && catalog.projects.find(p => p.projectKey === input.projectKey)
  check(workspaceMode !== 'existing' || project?.projectPath, '请为受限查证选择可用项目')
  const brief = validateBrief(input.brief, 1)
  const room = {
    id: await newId('room'), title: field(input.title, '房间名称', 120), mode, toolPolicy,
    workspaceMode, workspaceDirName: null, workspaceFiles: [],
    projectKey: project?.projectKey ?? null, projectName: project?.projectName ?? null,
    projectPath: project?.projectPath ?? null, maxRounds, lastRoundNo: 0, createdAt: now(),
    archived: false, attentionCount: 0, activeRound: null,
    totals: { inputTokens: 0, outputTokens: 0, estUsd: null, partialCost: false },
    seats: seats.map((s, i) => {
      const agent = field(s?.agent, '席位的 Agent', 128)
      const info = catalog.agents.find(a => a.id === agent)
      check(info?.state === 'ready', '请选择已就绪的 Agent')
      const model = field(s.model, '模型', 256, true) || null
      const effort = field(s.effort, '思考档位', 64, true) || null
      const role = field(s.role, '角色', 128, true) || null
      const selected = info.models.find(m => m.id === model)
      check(!model || !info.models.length || selected, '找不到所选模型，请刷新列表')
      check(!effort || !selected?.efforts.length || selected.efforts.includes(effort), '模型不支持这个思考档位')
      check(!role || catalog.roles.some(r => r.name === role), '找不到所选角色，请刷新列表')
      const mode = ['read-only', 'default', 'ask'].find(m => info.modes.includes(m)) ?? null
      return {
        seatId: 's' + (i + 1), label: field(s.label, '席位名称', 80), agent, model, effort, role,
        personaPrompt: field(s.personaPrompt, '席位要求', 4000, true) || null,
        sessionId: null, muted: false, mode, lastSettledEndedAt: 0, taintedSessionId: null,
        guardLabel: !scoped ? '仅看题面，禁用工具' : workspaceMode === 'new'
          ? (mode === 'read-only' ? '新建工作区只读模式' : '新建工作区读搜约束')
          : mode === 'read-only' ? '只读模式 + 权限边界检查' : '项目内读搜约束（应用层）',
      }
    }),
  }
  return { room, brief }
}

function seatById(room, id) {
  const seat = room.seats.find(s => s.seatId === id)
  check(seat, '找不到这个席位')
  return seat
}

function newTask(seat, hidden, execId = null) {
  return {
    seatId: seat.seatId, displayLabel: seat.label, execId, sessionStatus: 'busy', doing: null,
    replyStatus: 'pending', visibility: hidden ? 'hidden' : 'revealed',
    bodyId: null, error: null, durationMs: null, deadlineAt: now() + 300000,
    baselineEndedAt: seat.lastSettledEndedAt,
  }
}

function roundTasks(round) {
  return round.synthesis ? [...round.seats, round.synthesis] : round.seats
}

function settleRound(round) {
  if (round.settledOutcome) return
  if (round.cancelledAt != null) {
    round.settledOutcome = round.revealSubmitted ? 'early_revealed' : 'stopped'
  } else {
    if (round.seats.some(t => t.replyStatus === 'pending')) return
    round.settledOutcome = round.blind ? 'revealed' : 'completed'
  }
  if (round.settledOutcome !== 'stopped') {
    for (const t of round.seats) if (t.bodyId) t.visibility = 'revealed'
  }
}

const SAFE_SESSION_PHASES = new Set([
  'thinking', 'execute', 'read', 'search', 'fetch', 'edit', 'writing',
  'compacting', 'approval', 'question', 'working', 'waiting_background', 'waiting_model',
])

function safeDoing(doing) {
  return typeof doing === 'string' && SAFE_SESSION_PHASES.has(doing) ? doing : null
}

function sanitizeHiddenError(task) {
  if (!task?.error) return null
  if (task.sessionStatus === 'stop_unknown') return '尚未确认会话已停止'
  if (task.replyStatus === 'missing') return '席位未返回有效正文'
  if (task.replyStatus === 'cancelled') return null
  const text = String(task.error)
  if (text.startsWith('等待确认已超过')) return '等待确认已超时'
  if (text.startsWith('席位回复超时')) return '席位回复超时'
  if (text.startsWith('会话已被归档')) return '会话已归档'
  if (text.startsWith('会话已中断')) return '会话已中断'
  if (text.startsWith('会话未能完成启动')) return '会话未能完成启动'
  if (text.startsWith('会话绑定状态未同步')) return '会话绑定未同步'
  if (text.startsWith('原休眠会话唤醒失败')) return '休眠会话唤醒失败'
  if (text.startsWith('席位启动失败')) return '席位启动失败'
  if (text.startsWith('原会话出错') || text.startsWith('会话出现错误')) return '席位会话出错'
  return '席位执行失败'
}

/** @returns {any} */
function projectPublicTask(task) {
  const { seatId, displayLabel, sessionStatus, replyStatus, visibility, durationMs } = task
  const doing = safeDoing(task.doing)
  if (visibility === 'hidden') {
    return {
      seatId, displayLabel, sessionStatus, doing, replyStatus, visibility, durationMs,
      error: sanitizeHiddenError(task),
    }
  }
  const { error = null, bodyId = null, summary = null, stance = null, bodyPreview = null, bodyChars = 0 } = task
  return {
    seatId, displayLabel, sessionStatus, doing, replyStatus, visibility, durationMs, error,
    bodyId, summary, stance, bodyPreview, bodyChars,
  }
}

/** @returns {any} */
function projectTask(task) {
  const result = projectPublicTask(task)
  result.execId = task.execId ?? null
  return result
}

async function projectRoom(room, open = false) {
  const { snapshotId, briefVersion, activeRound, attentionCount, seats, ...info } = room
  const { brief } = await load(bodyKey(snapshotId))
  const rounds = []
  for (let n = 1; n <= room.lastRoundNo; n++) {
    const r = await getRound(room.id, n)
    const { roundNo, kind, blind, anonymized, userPrompt, briefVersion, createdAt, settledOutcome } = r
    rounds.push({
      roundNo, kind, blind, anonymized, userPrompt, briefVersion, createdAt, settledOutcome,
      seats: r.seats.map(projectTask),
      synthesis: r.synthesis ? { ...projectTask(r.synthesis), chairSeatId: r.synthesis.seatId, chairLabel: r.synthesis.displayLabel } : null,
    })
  }
  return {
    type: 'room', open, rounds,
    room: {
      ...info, brief,
      seats: seats.map(seat => {
        const { mode, lastSettledEndedAt, drainingBlindSessionId, taintedSessionId, ...visible } = seat
        const blindConfirmNeeded = Boolean(seat.sessionId && (isTaintedBlindSeat(seat)
          || drainingBlindSessionId === seat.sessionId
          || rounds.some(r => r.blind && !r.settledOutcome
            && r.seats.some(t => t.seatId === seat.seatId && t.visibility === 'hidden'))))
        return { ...visible, blindConfirmNeeded }
      }),
    },
  }
}

async function publicBody(bodyId) {
  const body = typeof bodyId === 'string' && await load(bodyKey(bodyId))
  check(body?.roomId, '找不到这条回复')
  const round = await getRound(body.roomId, body.roundNo)
  const task = roundTasks(round).find(t => t.bodyId === bodyId)
  check(task?.visibility === 'revealed', '这条回复还没有亮牌')
  return { type: 'body', bodyId, text: body.text, summary: task.summary, stance: task.stance }
}
