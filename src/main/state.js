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
        sessionId: null, muted: false, mode, lastSettledEndedAt: 0,
        guardLabel: !scoped ? '仅看题面，禁用工具' : workspaceMode === 'new' ? '新建工作区只读 + 路径拦截'
          : mode === 'read-only' ? '只读模式 + 路径拦截' : '项目内读搜拦截',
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

/** @returns {any} */
function projectTask(task) {
  const { seatId, displayLabel, sessionStatus, doing, replyStatus, visibility, durationMs, error, execId } = task
  const result = { seatId, displayLabel, sessionStatus, doing, replyStatus, visibility, durationMs, error, execId }
  if (visibility === 'hidden') return result
  const { bodyId, summary = null, stance = null, bodyPreview = null, bodyChars = 0 } = task
  return { ...result, bodyId, summary, stance, bodyPreview, bodyChars }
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
    room: { ...info, brief, seats: seats.map(({ mode, lastSettledEndedAt, drainingBlindSessionId, ...seat }) => seat) },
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
