function toolRoom(room, card = null) {
  const base = {
    roomId: room.id, title: room.title, mode: room.mode, toolPolicy: room.toolPolicy,
    status: roomSummary(room).status, roundNo: room.activeRound ?? room.lastRoundNo,
    seats: room.seats.map(({ seatId, label, agent, model, effort, sessionId }) =>
      ({ seatId, label, agent, model, effort, sessionId })),
  }
  return card ? { ...base, card: { v: 1, roundNo: card.roundNo, action: card.action } } : base
}

// 新席位可能在 start_session 返回前调用工具。等派发登记完成，再检查调用方。
function withToolLock(ctx, run) {
  return withLock(async () => {
    if (ctx?.session && (namingSessions.has(ctx.session) || await ownerOf(ctx.session))) throw new Error('圆桌席位会话不能调用圆桌管理工具')
    return run()
  })
}

exports.list_rooms = async (args, ctx) => {
  return withToolLock(ctx, async () => {
    const index = await readIndex()
    if (!args.includeCatalog) return index
    const { agents, projects, limits, workspaceRoot } = await loadCatalog()
    return {
      ...index,
      catalog: {
        agents: agents.map(({ id, name, state, models, limitsSummary }) =>
          ({ id, name, state, models: models.slice(0, 8), limitsSummary })),
        projects, limits, workspaceRootConfigured: Boolean(workspaceRoot),
      },
    }
  })
}

function parseToolList(text, name) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(name + '的 JSON 数组格式有误，请检查引号、逗号和方括号')
  }
  check(Array.isArray(value), name + '必须是 JSON 数组')
  return value
}

function toolSeats(input, { agents, limits }, startImmediately) {
  let seats
  if (input == null) {
    const priority = ['codex', 'antigravity', 'pi']
    const rank = a => priority.includes(a.id) ? priority.indexOf(a.id) : priority.length
    const ready = agents.filter(a => a.state === 'ready').sort((a, b) => rank(a) - rank(b))
    check(ready.length >= 2, '自动选席至少需要 2 个就绪的智能体，请先检查安装和登录状态')
    const { atOnce, working, perDay, startedToday } = limits
    const onlyTwo = atOnce - working === 2 || perDay - startedToday === 2
    const count = startImmediately && onlyTwo ? 2 : 3
    seats = ready.slice(0, count).map(a => ({ agent: a.id }))
  } else if (input.trim().startsWith('[')) {
    seats = parseToolList(input, '席位')
  } else {
    seats = input.split(/[;\n]/).map(s => s.trim()).filter(Boolean).map(s => {
      const [agent, model, effort, ...prompt] = s.split(':')
      return { agent, model, effort, personaPrompt: prompt.join(':') }
    })
  }
  return seats.map(s => {
    const agent = field(s?.agent, '席位的智能体编号', 128)
    const info = agents.find(a => a.id === agent)
    check(info?.state === 'ready', '智能体「' + agent + '」不可用，请用 list_rooms 查看就绪的智能体')
    const models = info.models
    const model = field(s.model, '模型', 256, true) || (models.length === 1 ? models[0].id : null)
    // 目录不标注默认模型。多个模型时留给 Kettu 选择，只使用它们共有的档位。
    const efforts = model ? models.find(m => m.id === model)?.efforts ?? []
      : (models[0]?.efforts ?? []).filter(e => models.every(m => m.efforts.includes(e)))
    const effort = field(s.effort, '思考档位', 64, true) || (efforts.includes('high') ? 'high' : efforts[0])
    return { agent, model, effort, label: s.label ?? info.name, personaPrompt: s.personaPrompt }
  })
}

exports.create_room = async (args, ctx) => {
  const input = await withToolLock(ctx, async () => {
    const { title, topic, goals, constraints, mode = 'discussion', toolPolicy, workspaceMode, projectName,
      projectKey, maxRounds = mode === 'review' ? 4 : 6, startImmediately = true } = args
    check(!Object.keys(args).some(key => /path|root|dir|^project$|^workspace$/i.test(key)),
      '不能指定工作区路径，请使用项目编号或配置圆桌工作区根目录')
    check(Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= 12, '轮数必须是 1 到 12 之间的整数')
    if (startImmediately) check(!(await readIndex()).activeRoomId, '请先结束当前讨论或总结')
    const text = args.evidence?.trim()
    const evidence = text?.startsWith('[') ? parseToolList(text, '参考材料')
      : text ? [{ label: '参考材料', content: text }] : []
    const seats = toolSeats(args.seats, await loadCatalog(), startImmediately)
    return {
      title, mode, toolPolicy, workspaceMode, projectName, projectKey, maxRounds, seats, startImmediately,
      brief: { topic, goals, constraints, evidence },
    }
  })
  const room = await requestRoom(input, null, true)
  if (args.openView === true) {
    await kettu.call('ui.openView', 'roundtable', { roomId: room.id }).catch(() => {})
    await post(await projectRoom(room, true))
  }
  return toolRoom(room, { roundNo: room.lastRoundNo, action: 'create' })
}

exports.get_room = async (args, ctx) => {
  return withToolLock(ctx, async () => {
    const room = await getRoom(args.roomId)
    const view = await projectRoom(room)
    const rounds = args.roundNo == null ? view.rounds : view.rounds.filter(r => r.roundNo === args.roundNo)
    check(args.roundNo == null || rounds.length, '找不到这一轮讨论')
    await Promise.all(rounds.map(async round => {
      const s = round.synthesis
      if (s?.visibility === 'revealed' && s.bodyId) {
        const { text } = await publicBody(s.bodyId)
        const parsed = parseSynthesis(text)
        if (parsed.structured) {
          s.sections = parsed.sections
          s.sectionsTruncated = parsed.truncated
          s.decisionCount = parsed.decisionCount
        }
        if (args.includeFullText) s.text = text.slice(0, 12000)
      }
      if (args.includeFullText) {
        const replies = round.seats.filter(t => t.visibility === 'revealed' && t.bodyId)
        await Promise.all(replies.map(async t => {
          t.text = (await publicBody(t.bodyId)).text.slice(0, 12000)
        }))
      }
    }))
    return { ...toolRoom(room), maxRounds: room.maxRounds, rounds }
  })
}

function resolveToolSeat(room, value) {
  const name = value.trim()
  const seat = room.seats.find(s => s.seatId === name)
  if (seat) return seat.seatId
  const matches = room.seats.filter(s => s.label === name)
  check(matches.length, '找不到席位「' + name + '」，请用 get_room 查看席位编号和名称')
  check(matches.length === 1, '多个席位都叫「' + name + '」，请改用席位编号')
  return matches[0].seatId
}

exports.send_followup = async (args, ctx) => {
  return withToolLock(ctx, async () => {
    const { roomId, prompt, kind = 'discuss', targetSeats, blind, interruptRunning } = args
    const room = await getRoom(roomId)
    check(kind === 'discuss' || kind === 'cross_exam', '请选择普通追问或交叉质疑')
    if (kind === 'discuss') check(prompt?.trim(), '请填写追问的问题')
    const rawTargets = targetSeats?.split(/[,;，；]/).map(s => s.trim()).filter(Boolean)
    const targetSeatIds = rawTargets?.length ? rawTargets.map(name => resolveToolSeat(room, name)) : undefined
    const updated = await startRound(room, { kind, userPrompt: prompt, targetSeatIds, blind, interruptRunning })
    await publishRoom(updated)
    return toolRoom(updated, { roundNo: updated.lastRoundNo, action: kind })
  })
}

async function firstIdleChair(room) {
  let fallbackFailed = null
  for (const seat of room.seats) {
    if (!seat.sessionId) return seat.seatId
    await assertOwnedSession(seat.sessionId, room.id, seat.seatId)
    const session = await kettu.call('sessions.get', seat.sessionId).catch(() => null)
    if (!session || session.archived) continue
    if (idle(session) && session.attention !== 'error') return seat.seatId
    if (isFailedSession(session)) fallbackFailed ??= seat.seatId
  }
  if (fallbackFailed) return fallbackFailed
  throw new Error('目前没有空闲席位可以总结，请稍后再试')
}

exports.finish_round = async (args, ctx) => {
  return withToolLock(ctx, async () => {
    let room = await getRoom(args.roomId)
    check(!room.archived, '房间已归档')
    const roundNo = args.roundNo ?? room.activeRound ?? room.lastRoundNo
    switch (args.action) {
      case 'synthesize': {
        const chairSeatId = !args.chairSeat?.trim() ? await firstIdleChair(room) : resolveToolSeat(room, args.chairSeat)
        await startExtra(room, { type: 'round:synthesize', roundNo, chairSeatId })
        break
      }
      case 'reveal':
      case 'stop':
        room = await cancelExecution(room.id, roundNo, null, { revealSubmitted: args.action === 'reveal' })
        break
      case 'archive':
        await archiveRoom(room, args.archiveSessions === true)
        break
      default: throw new Error('请选择总结、亮牌、停止或归档')
    }
    await publishRoom(room)
    return toolRoom(room, { roundNo, action: args.action })
  })
}
