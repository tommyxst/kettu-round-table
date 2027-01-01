const fallbackId = 'roundtable-fallback'
const toolCardId = 'roundtable-progress'

function post(message, frame = null) {
  return kettu.call('ui.postMessage', message, frame ? { frame } : { view: 'roundtable' })
}

async function publishRoom(room) {
  const index = await readIndex()
  await post({ type: 'index', ...index })
  if (room) await post(await projectRoom(room))
  const attention = index.rooms.reduce((sum, r) => sum + (r.archived ? 0 : (r.attentionCount || 0)), 0)
  await kettu.call('ui.setBadge', 'roundtable-page', attention > 0 ? attention : null)
  await kettu.call('views.refresh', { view: fallbackId })
  await kettu.call('views.refresh', { view: toolCardId })
}

function seatStatus(task) {
  if (task.sessionStatus === 'waiting_user') return '等待确认'
  if (task.sessionStatus === 'stopping') return '正在停止'
  if (task.sessionStatus === 'stop_unknown') return '等待确认停止'
  if (task.replyStatus === 'replied' && task.visibility === 'hidden') return '已回复，等待亮牌'
  return { pending: '正在回复', replied: '已回复', cancelled: '已取消', missing: '没有回复', failed: '回复失败' }[task.replyStatus]
}

function formatShortDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const sec = Math.round(ms / 1000)
  return sec < 60 ? sec + 's' : Math.floor(sec / 60) + 'm ' + (sec % 60) + 's'
}

function parseToolOutputObject(output) {
  if (typeof output !== 'string') return null
  try {
    const value = JSON.parse(output)
    const result = typeof value === 'string' ? JSON.parse(value) : value
    return result && typeof result === 'object' && !Array.isArray(result) ? result : null
  } catch {
    return null
  }
}

const toolCardActions = new Map([
  ['create_room', ['create']],
  ['send_followup', ['discuss', 'cross_exam']],
  ['finish_round', ['synthesize', 'reveal', 'stop', 'archive']],
])

function resolveToolCardBinding(subject) {
  const tool = subject?.tool
  if (subject?.slot !== 'thread.tool-card' || subject.id !== 'roundtable-tool-card'
    || !toolCardActions.has(tool?.name) || !['running', 'completed', 'failed', 'cancelled'].includes(tool.status)) {
    return { phase: 'invalid' }
  }
  const input = tool.input && typeof tool.input === 'object' ? tool.input : {}
  const inputRoomId = typeof input.roomId === 'string' && input.roomId.startsWith('room_') ? input.roomId : null
  const defaultAction = tool.name === 'create_room'
    ? 'create'
    : tool.name === 'send_followup'
      ? (typeof input.kind === 'string' ? input.kind : 'discuss')
      : (typeof input.action === 'string' ? input.action : 'finish')
  if (tool.status === 'failed' || tool.status === 'cancelled') {
    return {
      phase: tool.status,
      toolName: tool.name,
      action: defaultAction,
      roomId: inputRoomId,
      message: cleanInlineText(tool.output || '', 240),
    }
  }
  if (tool.status === 'running') {
    return {
      phase: 'running',
      toolName: tool.name,
      action: defaultAction,
      roomId: inputRoomId,
      title: typeof input.title === 'string' ? cleanInlineText(input.title, 120) : null,
    }
  }
  const parsed = parseToolOutputObject(tool.output)
  const roomId = parsed?.roomId
  if (typeof roomId !== 'string' || !/^room_[\w-]+$/.test(roomId)
    || ('roomId' in input && input.roomId !== roomId)) return { phase: 'unbound' }
  // 旧输出只含顶层轮次。新版 card.roundNo 锚定本次操作，可能与房间最新轮次不同。
  const { card } = parsed
  if (card !== undefined && card?.v !== 1) return { phase: 'unbound' }
  const action = card ? card.action : defaultAction
  const roundNo = card ? card.roundNo : parsed.roundNo
  if (!toolCardActions.get(tool.name).includes(action)
    || (tool.name === 'send_followup' && input.kind !== undefined && input.kind !== action)
    || (tool.name === 'finish_round' && input.action !== undefined && input.action !== action)
    || (tool.name === 'finish_round' && input.roundNo !== undefined && input.roundNo !== roundNo)) {
    return { phase: 'unbound' }
  }
  const allowZero = tool.name === 'create_room' || (tool.name === 'finish_round' && action === 'archive')
  if (!Number.isSafeInteger(roundNo) || roundNo < (allowZero ? 0 : 1)) return { phase: 'unbound' }
  return { phase: 'bound', toolName: tool.name, roomId, roundNo, action }
}

function roundKindLabel(round) {
  if (round.kind === 'cross_exam') return '匿名交叉质疑'
  if (round.blind) return '盲答'
  return '自由讨论'
}

function seatBadgeTone(task) {
  if (task.sessionStatus === 'waiting_user' || task.sessionStatus === 'stop_unknown') return 'warning'
  if (task.replyStatus === 'failed' || task.replyStatus === 'missing') return 'danger'
  if (task.replyStatus === 'replied') return 'success'
  if (task.replyStatus === 'pending') return 'info'
  return 'neutral'
}

function buildSeatRow(task, blindActive) {
  const status = seatStatus(task)
  const dur = task.visibility === 'revealed' && task.durationMs ? formatShortDuration(task.durationMs) : ''
  let subtitle
  if (task.visibility === 'hidden') {
    subtitle = task.error || undefined
  } else if (task.summary) {
    subtitle = cleanInlineText(task.summary, 140)
  } else if (task.error) {
    subtitle = cleanInlineText(task.error, 140)
  }
  /** @type {import('@kettuai/plugin-api').ViewRow} */
  const row = {
    id: task.seatId,
    title: task.displayLabel,
    badges: [{ text: status, tone: seatBadgeTone(task) }],
    end: dur || (blindActive && task.replyStatus === 'replied' ? '已隐藏' : undefined),
  }
  if (subtitle) row.subtitle = subtitle
  return row
}

function findFocusTarget(room, round, isSynthesisCard) {
  if (room.archived || room.activeRound !== round.roundNo || (isSynthesisCard && !round.synthesis)) return null
  const tasks = isSynthesisCard ? [round.synthesis] : roundTasks(round)
  const candidate = tasks.find(t => t.sessionStatus === 'waiting_user')
    ?? tasks.find(t => t.sessionStatus === 'stop_unknown')
    ?? null
  if (!candidate) return null
  const seat = room.seats.find(s => s.seatId === candidate.seatId)
  if (!seat?.sessionId || (candidate.targetSessionId ?? seat.sessionId) !== seat.sessionId) return null
  const kind = candidate === round.synthesis ? 'synthesis' : 'seat'
  return { task: candidate, seat, kind }
}

/** @returns {import('@kettuai/plugin-api').DisclosureBlock} */
function buildSynthesisDisclosure(synthesis, parsed) {
  /** @type {import('@kettuai/plugin-api').PageBlock[]} */
  const blocks = []
  if (parsed?.structured && parsed.sections) {
    const order = [
      ['decisions', '待用户拍板清单'],
      ['consensus', '已达成共识'],
      ['disputes', '未解决的核心分歧'],
      ['minority', '少数派保留意见'],
      ['gaps', '证据缺口与冲突'],
    ]
    for (const [key, label] of order) {
      const content = parsed.sections[key]
      if (!content) continue
      blocks.push({ type: 'heading', level: 3, text: label })
      blocks.push({ type: 'text', text: content })
    }
    if (parsed.truncated) {
      blocks.push({ type: 'text', muted: true, text: '部分分段已截断，请点击「打开圆桌」查看完整总结。' })
    }
  } else {
    blocks.push({
      type: 'text',
      text: synthesis.summary || '总结已生成，请点击「打开圆桌」查看完整正文。',
    })
    blocks.push({
      type: 'text',
      muted: true,
      text: '未识别到标准五段标题，已展示公开摘要。',
    })
  }
  return {
    type: 'disclosure',
    id: 'rt-summary',
    title: parsed?.structured ? '展开五段式总结' : '展开总结摘要',
    note: parsed?.decisionCount > 0 ? parsed.decisionCount + ' 项待拍板' : '已公开',
    open: false,
    blocks,
  }
}

/** @returns {Promise<import('@kettuai/plugin-api').PageViewData>} */
async function toolCardPage(subject) {
  const binding = resolveToolCardBinding(subject)
  /** @type {import('@kettuai/plugin-api').ViewAction} */
  const openListAction = { id: 'open-list', label: '打开圆桌讨论室', open: { view: 'roundtable' } }
  if (binding.phase === 'invalid') {
    return { blocks: [{ type: 'empty', id: 'rt-empty', title: '圆桌状态暂不可用' }], actions: [openListAction] }
  }
  if (binding.phase === 'running') {
    const label = binding.toolName === 'create_room'
      ? (binding.title ? '正在创建圆桌：' + binding.title : '正在创建圆桌…')
      : binding.toolName === 'send_followup'
        ? '正在发起新一轮讨论…'
        : binding.action === 'synthesize'
          ? '正在安排主持席生成总结…'
          : '正在更新圆桌状态…'
    /** @type {import('@kettuai/plugin-api').PageViewData} */
    const page = {
      blocks: [
        { type: 'heading', id: 'rt-head', level: 3, text: label, badges: [{ text: '处理中', tone: 'info' }] },
        { type: 'text', id: 'rt-info', muted: true, text: '完成后将在此展示实时进度与结果。' },
      ],
      actions: binding.roomId
        ? [{ id: 'open-room', label: '打开圆桌', open: { view: 'roundtable', params: { roomId: binding.roomId } } }]
        : [],
    }
    return page
  }
  if (binding.phase === 'failed' || binding.phase === 'cancelled') {
    return {
      blocks: [{
        type: 'notice',
        id: 'rt-notice',
        tone: binding.phase === 'failed' ? 'danger' : 'warning',
        title: binding.phase === 'failed' ? '圆桌操作未成功' : '圆桌操作已取消',
        text: binding.message || '请检查房间状态或重试。',
      }],
      actions: binding.roomId
        ? [{ id: 'open-room', label: '打开圆桌', open: { view: 'roundtable', params: { roomId: binding.roomId } } }]
        : [openListAction],
    }
  }
  if (binding.phase === 'unbound') {
    return {
      blocks: [{
        type: 'notice',
        id: 'rt-notice',
        tone: 'info',
        title: '圆桌操作已完成',
        text: '无法从此次工具输出定位房间，可直接在圆桌讨论室查看。',
      }],
      actions: [openListAction],
    }
  }
  const room = await load(roomKey(binding.roomId))
  if (!room) {
    return {
      blocks: [{ type: 'empty', id: 'rt-empty', title: '该圆桌记录已删除', description: '原房间记录已从本地存储移除。' }],
      actions: [openListAction],
    }
  }
  const openRoomAction = { id: 'open-room', label: '打开圆桌', open: { view: 'roundtable', params: { roomId: room.id } } }
  if (binding.action === 'archive' || room.archived) {
    return {
      blocks: [
        { type: 'heading', id: 'rt-head', level: 3, text: room.title, badges: [{ text: '已归档', tone: 'neutral' }] },
        { type: 'text', id: 'rt-info', muted: true, text: '共 ' + room.lastRoundNo + ' 轮 · ' + room.seats.length + ' 个席位' },
      ],
      actions: [openRoomAction],
    }
  }
  const targetRoundNo = binding.roundNo
  if (!targetRoundNo) {
    return {
      blocks: [
        { type: 'heading', id: 'rt-head', level: 3, text: room.title, badges: [{ text: '待开始', tone: 'neutral' }] },
        { type: 'text', id: 'rt-info', muted: true, text: '已配置 ' + room.seats.length + ' 个席位，尚未开启第 1 轮。' },
      ],
      actions: [openRoomAction],
    }
  }
  const round = await load(roundKey(room.id, targetRoundNo))
  if (!round) {
    return {
      blocks: [{ type: 'empty', id: 'rt-empty', title: room.title, description: '找不到第 ' + targetRoundNo + ' 轮记录。' }],
      actions: [openRoomAction],
    }
  }

  const seats = round.seats.map(projectPublicTask)
  const synthesis = round.synthesis ? {
    ...projectPublicTask(round.synthesis),
    chairSeatId: round.synthesis.seatId,
    chairLabel: round.synthesis.displayLabel,
  } : null
  const total = seats.length
  const replied = seats.filter(t => t.replyStatus === 'replied').length
  const pending = seats.filter(t => t.replyStatus === 'pending').length
  const failed = seats.filter(t => t.replyStatus === 'failed' || t.replyStatus === 'missing').length
  const waiting = seats.filter(t => t.sessionStatus === 'waiting_user')
  const stopUnknown = seats.filter(t => t.sessionStatus === 'stop_unknown')
  const isSynthesisCard = binding.action === 'synthesize'
  const isHistorical = targetRoundNo < room.lastRoundNo && !isSynthesisCard
  const blindActive = Boolean(round.blind && !round.settledOutcome)
  const focus = findFocusTarget(room, round, isSynthesisCard)

  /** @type {import('@kettuai/plugin-api').ViewAction[]} */
  const actions = []
  if (focus) {
    const needsBlindConfirm = Boolean(round.blind && focus.task !== round.synthesis && focus.task.visibility === 'hidden')
    /** @type {import('@kettuai/plugin-api').ViewAction} */
    const focusAction = {
      id: ['focus', focus.kind, round.roundNo, focus.seat.seatId, focus.task.execId ?? ''].join(':'),
      label: focus.task.sessionStatus === 'waiting_user' ? '去处理：' + focus.task.displayLabel.slice(0, 20) : '查看会话',
      primary: true,
    }
    if (needsBlindConfirm) {
      focusAction.confirm = '进入席位原会话处理确认？原会话中可能包含尚未亮牌的内容。'
    }
    actions.push(focusAction)
  }
  actions.push(openRoomAction)

  // 1. 历史轮次或停止/亮牌紧凑回看态：保持极简，避免旧卡抢占对话流视觉
  if (isHistorical || binding.action === 'stop' || binding.action === 'reveal') {
    const outcomeText = round.settledOutcome === 'stopped'
      ? (round.blind ? '盲答已停止' : '已停止')
      : round.settledOutcome === 'early_revealed'
        ? '已提前亮牌'
        : round.settledOutcome === 'revealed'
          ? '已亮牌'
          : round.settledOutcome === 'completed'
            ? '已完成'
            : '进行中'
    const summaryLine = round.settledOutcome === 'stopped' && round.blind
      ? '本轮盲答已停止，未公开回复保持隐藏。'
      : '有效回复 ' + replied + '/' + total + (failed ? ' · 异常 ' + failed : '') + (stopUnknown.length ? ' · 等待确认停止 ' + stopUnknown.length : '')
    return {
      blocks: [
        {
          type: 'heading',
          id: 'rt-head',
          level: 3,
          text: room.title,
          badges: [
            { text: '第 ' + targetRoundNo + ' 轮 · ' + roundKindLabel(round), tone: 'neutral' },
            { text: outcomeText, tone: stopUnknown.length ? 'warning' : round.settledOutcome === 'stopped' ? 'neutral' : 'success' },
          ],
        },
        { type: 'text', id: 'rt-info', muted: true, text: summaryLine },
      ],
      actions,
    }
  }

  // 2. 总结卡片（或本最新轮已有总结）
  if (synthesis && (isSynthesisCard || targetRoundNo === room.lastRoundNo)) {
    /** @type {import('@kettuai/plugin-api').PageBlock[]} */
    const blocks = []
    if (synthesis.replyStatus === 'replied' && synthesis.visibility === 'revealed' && synthesis.bodyId) {
      const { text } = await publicBody(synthesis.bodyId)
      const parsed = parseSynthesis(text)
      /** @type {import('@kettuai/plugin-api').ViewBadge[]} */
      const badges = [{ text: '第 ' + targetRoundNo + ' 轮 · 总结完成', tone: 'success' }]
      if (parsed.decisionCount > 0) badges.push({ text: '待拍板 ' + parsed.decisionCount + ' 项', tone: 'info' })
      blocks.push({ type: 'heading', id: 'rt-head', level: 3, text: room.title, badges })
      const lead = parsed.structured && parsed.sections?.consensus
        ? cleanInlineText(parsed.sections.consensus, 240)
        : cleanInlineText(synthesis.summary || text, 240)
      if (lead) blocks.push({ type: 'text', id: 'rt-synth-lead', text: lead })
      blocks.push(buildSynthesisDisclosure(synthesis, parsed))
      return { blocks, actions: [openRoomAction] }
    }
    const synthTone = synthesis.sessionStatus === 'waiting_user' || synthesis.sessionStatus === 'stop_unknown'
      ? 'warning'
      : synthesis.replyStatus === 'failed' || synthesis.replyStatus === 'missing'
        ? 'danger'
        : synthesis.replyStatus === 'cancelled' ? 'neutral' : 'info'
    blocks.push({
      type: 'heading',
      id: 'rt-head',
      level: 3,
      text: room.title,
      badges: [
        { text: '第 ' + targetRoundNo + ' 轮 · 总结', tone: 'neutral' },
        { text: seatStatus(synthesis), tone: synthTone },
      ],
    })
    if (synthesis.sessionStatus === 'waiting_user') {
      blocks.push({
        type: 'notice',
        id: 'rt-notice',
        tone: 'warning',
        title: synthesis.displayLabel + ' 正在等待确认',
        text: '请点击下方按钮前往主持席会话处理后继续生成总结。',
      })
    } else if (synthesis.replyStatus === 'failed' || synthesis.replyStatus === 'missing' || synthesis.sessionStatus === 'stop_unknown') {
      blocks.push({
        type: 'notice',
        id: 'rt-notice',
        tone: synthesis.sessionStatus === 'stop_unknown' ? 'warning' : 'danger',
        title: '总结未能完成',
        text: synthesis.error || '请打开圆桌重试或切换主持席。',
      })
    } else if (synthesis.replyStatus === 'cancelled') {
      blocks.push({ type: 'text', id: 'rt-info', muted: true, text: '总结已停止，可打开圆桌重新发起总结。' })
    } else {
      blocks.push({
        type: 'text',
        id: 'rt-info',
        muted: true,
        text: '主持席 ' + synthesis.displayLabel + ' 正在汇总已公开观点与待拍板清单…',
      })
    }
    return { blocks, actions }
  }

  // 3. 主轮实时进度 / 待确认 / 异常 / 已亮牌
  /** @type {import('@kettuai/plugin-api').PageBlock[]} */
  const blocks = []
  /** @type {import('@kettuai/plugin-api').ViewBadge} */
  const stateBadge = waiting.length
    ? { text: waiting.length + ' 席等待确认', tone: 'warning' }
    : stopUnknown.length
      ? { text: '等待确认停止', tone: 'warning' }
      : pending > 0
        ? { text: blindActive ? '盲答中 · 尚未亮牌' : '讨论中', tone: 'info' }
        : round.settledOutcome === 'stopped'
          ? { text: round.blind ? '盲答已停止' : '已停止', tone: 'neutral' }
          : failed > 0 && replied === 0
            ? { text: '本轮异常', tone: 'danger' }
            : { text: round.blind ? '已亮牌' : '本轮完成', tone: 'success' }

  blocks.push({
    type: 'heading',
    id: 'rt-head',
    level: 3,
    text: room.title,
    badges: [
      { text: '第 ' + targetRoundNo + ' 轮 · ' + roundKindLabel(round), tone: 'neutral' },
      stateBadge,
    ],
  })

  if (waiting.length) {
    blocks.push({
      type: 'notice',
      id: 'rt-notice',
      tone: 'warning',
      title: waiting.map(t => t.displayLabel).join('、') + ' 正在等待你的确认',
      text: blindActive
        ? '处理确认前该轮盲答仍保持隐藏；完成后可自动收齐亮牌。'
        : '点击下方按钮可直接前往对应席位会话处理。',
    })
  } else if (stopUnknown.length) {
    blocks.push({
      type: 'notice',
      id: 'rt-notice',
      tone: 'warning',
      title: '尚未确认席位已停止',
      text: stopUnknown.map(t => t.displayLabel).join('、') + ' 的会话停止状态未确认，请查看原会话。',
    })
  } else if (round.settledOutcome === 'stopped' && round.blind) {
    blocks.push({
      type: 'notice',
      id: 'rt-notice',
      tone: 'neutral',
      title: '盲答已停止',
      text: '未公开回复已保持隐藏，后续新轮将使用干净会话。',
    })
  } else if (pending > 0) {
    blocks.push({
      type: 'progress',
      id: 'rt-progress',
      done: replied,
      total: Math.max(1, total),
      label: blindActive
        ? '已收 ' + replied + '/' + total + ' 席（收齐后自动亮牌）'
        : '已回复 ' + replied + '/' + total + ' 席',
      note: failed ? '另有 ' + failed + ' 席失败' : undefined,
      tone: failed ? 'warning' : 'info',
    })
  } else if (failed > 0) {
    blocks.push({
      type: 'notice',
      id: 'rt-notice',
      tone: replied > 0 ? 'warning' : 'danger',
      title: '有效回复 ' + replied + '/' + total + ' 席，异常 ' + failed + ' 席',
      text: '可打开圆桌查看已公开回复或重试失败席位。',
    })
  }

  blocks.push({
    type: 'list',
    id: 'rt-seats',
    rows: seats.map(t => buildSeatRow(t, blindActive)),
  })

  return { blocks, actions }
}

/** @param {import('@kettuai/plugin-api').ViewActionRequest} event */
async function toolCardAction({ action, subject = undefined }) {
  check(typeof action === 'string' && action.startsWith('focus:'), '工具卡片不支持这项操作')
  const binding = resolveToolCardBinding(subject)
  check(binding.phase === 'bound', '无法定位此次工具调用对应的圆桌')
  check(binding.action !== 'archive', '归档卡片不支持跳转会话')
  const parts = action.split(':')
  const [, kind, roundNo, seatId, execId] = parts
  check(parts.length === 5 && roundNo === String(binding.roundNo), '轮次不匹配或操作已失效')
  const room = await getRoom(binding.roomId)
  const round = await getRound(room.id, binding.roundNo)
  const focus = findFocusTarget(room, round, binding.action === 'synthesize')
  check(focus && focus.kind === kind && focus.seat.seatId === seatId && (focus.task.execId ?? '') === execId,
    '该席位当前不需要手动处理或操作已失效')
  const { seat } = focus
  await assertOwnedSession(seat.sessionId, room.id, seat.seatId)
  await kettu.call('ui.focusSession', seat.sessionId)
  return { notice: '已切换到 ' + seat.label }
}

async function fallbackPage(params) {
  const { rooms, activeRoomId } = await readIndex()
  const selected = rooms.find(r => r.id === (params?.roomId || activeRoomId)) ?? rooms[0]
  /** @type {import('@kettuai/plugin-api').PageViewData} */
  const page = {
    blocks: [{
      type: 'list', title: '圆桌讨论室',
      rows: rooms.map(r => ({
        id: r.id, title: r.title, subtitle: r.archived ? '已归档' : '共 ' + r.seatCount + ' 个席位',
        actions: [{ id: 'select', label: '查看', open: { view: fallbackId, params: { roomId: r.id } } }],
      })),
      empty: { title: '还没有圆桌', description: '请在桌面端创建房间' },
    }],
    actions: [],
  }
  if (!selected) return page
  const { room, rounds } = await projectRoom(await getRoom(selected.id))
  page.blocks.push({ type: 'heading', level: 1, text: room.title })
  if (!rounds.length) page.blocks.push({ type: 'text', text: room.seats.map(s => s.label + ' · 待开始').join('\n\n') })
  for (const r of rounds) {
    page.blocks.push({ type: 'heading', text: '第 ' + r.roundNo + ' 轮' })
    for (const t of r.seats) {
      page.blocks.push({ type: 'heading', level: 3, text: t.displayLabel + ' · ' + seatStatus(t) })
      if (t.summary || t.error) page.blocks.push({ type: 'text', text: t.summary || t.error })
    }
    if (r.synthesis) {
      page.blocks.push({ type: 'heading', text: '总结 · ' + seatStatus(r.synthesis) })
      if (r.synthesis.bodyId) {
        const { text } = await publicBody(r.synthesis.bodyId)
        for (let i = 0; i < text.length; i += 20000) {
          page.blocks.push({ type: 'text', text: text.slice(i, i + 20000) })
        }
      }
    }
  }
  if (room.archived) return page
  const current = rounds.find(r => roundTasks(r).some(t => t.replyStatus === 'pending'))
  const last = rounds.at(-1)
  if (current) {
    const execId = roundTasks(current).find(t => t.replyStatus === 'pending').execId
    page.actions.push({ id: 'stop', label: '停止', destructive: true })
    if (current.blind && !execId) page.actions.push({ id: 'reveal', label: '提前亮牌', confirm: '停止未完成的席位并公开已有回复？' })
  } else {
    if (last?.seats.some(t => t.bodyId) && !activeRoomId) {
      if (last.roundNo < room.maxRounds) page.actions.push({ id: 'cross', label: '交叉质疑' })
      if (!last.synthesis?.bodyId) {
        for (const seat of room.seats) {
          page.actions.push({ id: 'sum-' + seat.seatId, label: '由' + seat.label.slice(0, 48) + '总结' })
        }
      }
    }
    page.actions.push({ id: 'archive', label: '归档房间', destructive: true })
  }
  return page
}

async function fallbackAction({ action, params, row = null }) {
  if (action === 'select') return { open: { view: fallbackId, params: { roomId: row } } }
  const index = await readIndex()
  const roomId = params?.roomId || index.activeRoomId || index.rooms[0]?.id
  const room = await getRoom(roomId)
  const roundNo = room.activeRound || room.lastRoundNo
  const type = action.startsWith('sum-') ? 'round:synthesize' : {
    stop: 'exec:stop', reveal: 'round:reveal', cross: 'round:start', archive: 'room:archive',
  }[action]
  await command({ type, roomId, roundNo, chairSeatId: action.slice(4), kind: 'cross_exam', archiveSessions: false })
  return { notice: '已更新圆桌' }
}
