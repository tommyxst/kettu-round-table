const fallbackId = 'roundtable-fallback'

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
}

function seatStatus(task) {
  if (task.sessionStatus === 'waiting_user') return '等待确认'
  if (task.sessionStatus === 'stopping') return '正在停止'
  if (task.sessionStatus === 'stop_unknown') return '等待确认停止'
  if (task.replyStatus === 'replied' && task.visibility === 'hidden') return '已回复，等待亮牌'
  return { pending: '正在回复', replied: '已回复', cancelled: '已取消', missing: '没有回复', failed: '回复失败' }[task.replyStatus]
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
