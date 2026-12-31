async function command(message, frame = null, params = {}) {
  check(message && typeof message.type === 'string', '请选择有效操作')
  const { type, roomId, roundNo, seatId } = message
  switch (type) {
    case 'ui:init': {
      const index = await readIndex()
      await readIndex('rt:sessions')
      await syncWatchdog(index.activeRoomId)
      await post(await loadCatalog(), frame)
      await post({ type: 'index', ...index }, frame)
      const id = index.rooms.find(r => r.id === params.roomId)?.id || index.activeRoomId || index.rooms[0]?.id
      if (id) await post(await projectRoom(await getRoom(id), true), frame)
      return
    }
    case 'catalog:refresh': return post(await loadCatalog(), frame)
    case 'room:open': return post(await projectRoom(await getRoom(roomId), true), frame)
    case 'body:load': return post(await publicBody(message.bodyId), frame)
    case 'room:create': {
      if (message.startImmediately) check(!(await readIndex()).activeRoomId, '请先结束当前讨论')
      const room = await createRoom(message)
      if (message.startImmediately === true) {
        await startRound(room, { kind: room.mode === 'review' ? 'blind_r1' : 'discuss' })
      }
      await publishRoom(room)
      return post(await projectRoom(room, true), frame)
    }
    case 'round:reveal':
    case 'exec:stop':
      return publishRoom(await cancelExecution(roomId, roundNo, message.execId, { revealSubmitted: type === 'round:reveal' }))
  }
  const room = await getRoom(roomId)
  if (type === 'room:delete') {
    await deleteRoom(room)
    return publishRoom(null)
  }
  if (type === 'seat:focus') {
    const seat = seatById(room, seatId)
    await assertOwnedSession(seat.sessionId, room.id, seatId)
    return kettu.call('ui.focusSession', seat.sessionId)
  }
  check(!room.archived, '房间已归档')
  switch (type) {
    case 'brief:update':
      Object.assign(room, await saveBrief(room.id, message.brief, room.briefVersion + 1))
      await saveRoom(room)
      break
    case 'round:start': return publishRoom(await startRound(room, message))
    case 'round:synthesize':
    case 'seat:retry':
      await startExtra(room, message)
      break
    case 'seat:unbind': {
      const seat = seatById(room, seatId)
      const round = room.activeRound && await getRound(room.id, room.activeRound)
      if (round) {
        const task = roundTasks(round).find(t => t.seatId === seatId && t.sessionStatus !== 'idle')
        if (task) failTask(task, '已解除绑定', 'cancelled')
        settleRound(round)
      }
      seat.sessionId = null
      seat.lastSettledEndedAt = 0
      await saveRoom(room, round)
      break
    }
    case 'seat:toggle_mute':
      check(typeof message.muted === 'boolean', '请选择是否静音')
      seatById(room, seatId).muted = message.muted
      await saveRoom(room)
      break
    case 'room:archive':
      await archiveRoom(room, message.archiveSessions === true)
      break
    default: throw new Error('无法识别这项操作')
  }
  await publishRoom(room)
}

kettu.on('session.beforeTool', event => guardTool(event, true))
kettu.on('session.permissionRequested', async event => {
  const result = await guardTool(event, false)
  if (result?.deny) return { deny: result.deny }
})
kettu.on('session.output', event => withLock(() => handleSession('output', event)))
kettu.on('session.activityChanged', event => withLock(() => handleSession('activityChanged', event)))
kettu.on('session.turnEnded', event => withLock(() => handleSession('turnEnded', event)))
kettu.on('session.needsUser', event => withLock(() => handleSession('needsUser', event)))
kettu.on('session.archived', event => withLock(() => handleSession('archived', event)))
kettu.on('background.wake', ({ name }) => {
  if (name === 'watchdog') return withLock(watchdog)
})
kettu.on('workspace.changed', ({ lists }) => {
  if (lists.some(name => ['agents', 'projects', 'roles'].includes(name))) {
    return withLock(() => command({ type: 'catalog:refresh' }))
  }
})
kettu.on('view.data', ({ view, params }) => {
  if (view === fallbackId) return withLock(() => fallbackPage(params))
})
kettu.on('view.action', event => {
  if (event.view === fallbackId) return withLock(() => fallbackAction(event)).catch(e => ({ error: e.message }))
})
kettu.on('action.run', async ({ action }) => {
  if (action === 'open-roundtable') await kettu.call('ui.openView', 'roundtable')
})
kettu.on('system.notificationClicked', async ({ onClick }) => {
  if (onClick && typeof onClick === 'object' && 'roomId' in onClick && typeof onClick.roomId === 'string') {
    await kettu.call('ui.openView', 'roundtable', { roomId: onClick.roomId })
  }
})
kettu.on('ui.message', ({ view, frame, message, params }) => {
  if (view !== 'roundtable') return
  return withLock(() => command(message, frame, params))
    .catch(e => post({ type: 'toast', tone: 'danger', text: e.message }, frame))
})
