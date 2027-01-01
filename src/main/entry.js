async function finishCreation(input, room, brief) {
  await saveBrief(room, brief)
  await saveRoom(room)
  if (input.startImmediately === true) {
    await startRound(room, { kind: room.mode === 'review' ? 'blind_r1' : 'discuss' })
  }
  await publishRoom(room)
  return room
}

// 只有预检与最终建房持锁。命名事件、取消和宿主确认必须能在等待期间进入。
async function requestRoom(input, frame = null, fromTool = false) {
  const requestId = input.workspaceMode === 'new' ? input.requestId ?? await newId('request') : null
  /** @type {any} */
  let pending
  const notify = (status, message = '') => {
    if (!fromTool) return post({ type: 'workspace:pending', requestId, status, message,
      projectName: pending?.projectName || '' }, frame)
  }
  try {
    const prepared = await withLock(async () => {
      const prior = pendingRequests.get(requestId)
      if (prior?.running) return
      const catalog = await loadCatalog(input.workspaceMode === 'new')
      const { room, brief } = await prepareRoom(input, catalog)
      if (room.workspaceMode !== 'new') return { created: await finishCreation(input, room, brief) }
      check(typeof requestId === 'string' && requestId.length > 0, '缺少工作区请求编号')
      check(!prior || prior.root === catalog.workspaceRoot, '圆桌工作区根目录已改变，请返回修改')
      const customName = field(input.projectName, '项目名称', 200, true)
      pending = { requestId, running: true, root: catalog.workspaceRoot, dirName: prior?.dirName,
        projectName: customName || prior?.projectName }
      pendingRequests.set(requestId, pending)
      return { room, brief, catalog }
    })
    if (!prepared || prepared.created) return prepared?.created
    const { room, brief, catalog } = prepared
    if (!pending.projectName) {
      const { atOnce, working, perDay, startedToday } = catalog.limits
      const reserved = input.startImmediately ? room.seats.length : 0
      const first = room.seats[0]
      const info = catalog.agents.find(a => a.id === first.agent)
      if ((atOnce == null || working < atOnce) && (perDay == null || perDay - startedToday > reserved)) {
        await notify('naming')
        if (pending.cancelled) return
        pending.projectName = await generateProjectDisplayName(first, info, room.title, brief, pending)
      } else pending.projectName = fallbackProjectName(room.title, brief)
    }
    if (pending.cancelled) return
    const project = await registerWorkspace(pending, notify)
    if (pending.cancelled) return
    return await withLock(async () => {
      if (pending.cancelled) return
      if (input.startImmediately) {
        await checkAvailable(room)
        checkLimits(await kettu.call('sessions.limits'), room.seats.length, room.seats.length)
      }
      room.workspaceDirName = pending.dirName
      room.projectKey = project.projectKey
      room.projectName = project.name || pending.projectName
      room.projectPath = project.path
      const created = await finishCreation(input, room, brief)
      pendingRequests.delete(requestId)
      return created
    })
  } catch (error) {
    if (pending?.cancelled) return
    if (pending) pending.running = false
    if (fromTool || input.workspaceMode !== 'new') {
      pendingRequests.delete(requestId)
      throw error
    }
    await notify(pending?.status || 'failed', error.message)
  }
}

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
    case 'workspace:cancel': {
      const pending = pendingRequests.get(message.requestId)
      if (pending) {
        pending.cancelled = true
        pending.cancelNaming?.()
        pending.cancelConfirmation?.()
        pendingRequests.delete(message.requestId)
      }
      return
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
      await saveBrief(room, validateBrief(message.brief, room.briefVersion + 1))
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
      const task = round && roundTasks(round).find(t => t.seatId === seatId && t.sessionStatus !== 'idle')
      if (seat.sessionId) {
        const session = !task && await kettu.call('sessions.get', seat.sessionId).catch(() => null)
        if (!confirmedStopped(session) && !await stopOwnedSession(room, seatId, seat.sessionId)) {
          const reason = '尚未确认会话已停止，已保留席位绑定，请稍后重试'
          if (task) {
            task.sessionStatus = 'stop_unknown'
            task.error = reason
            await saveRoom(room, round)
            await publishRoom(room)
          }
          throw new Error(reason)
        }
      }
      if (round) {
        if (task) {
          invalidateStream(seat.sessionId)
          clearStreamEntries(seat.sessionId, round.roundNo, task.execId)
          failTask(room, round, task, '已解除绑定', 'cancelled')
        }
        settleRound(round)
      }
      drainingBlindSessions.delete(seat.sessionId)
      drainedBlindSessions.delete(seat.sessionId)
      seat.sessionId = null
      seat.lastSettledEndedAt = 0
      seat.drainingBlindSessionId = null
      seat.taintedSessionId = null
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
kettu.on('session.output', event => {
  const captured = captureOutputBinding(event.sessionId)
  if (captured === undefined) return
  return withLock(() => handleSession('output', event, captured))
})
kettu.on('session.activityChanged', event => withLock(() => handleSession('activityChanged', event)))
kettu.on('session.turnEnded', event => {
  const resolve = namingSessions.get(event.session.id)
  if (resolve) return resolve(event.outcome)
  if (drainingBlindSessions.delete(event.session.id)) drainedBlindSessions.add(event.session.id)
  const captured = captureOutputBinding(event.session.id)
  if (captured === undefined) return
  return withLock(() => handleSession('turnEnded', event, captured))
})
kettu.on('session.needsUser', event => {
  const resolve = event.reason === 'error' && namingSessions.get(event.session.id)
  if (resolve) return resolve('failed')
  return withLock(() => handleSession('needsUser', event))
})
kettu.on('session.archived', event => {
  const resolve = namingSessions.get(event.session.id)
  if (resolve) return resolve('archived')
  if (drainingBlindSessions.delete(event.session.id)) drainedBlindSessions.add(event.session.id)
  return withLock(() => handleSession('archived', event))
})
kettu.on('background.wake', ({ name }) => {
  if (name === 'watchdog') return withLock(watchdog)
})
kettu.on('settings.changed', () => withLock(() => command({ type: 'catalog:refresh' })))
kettu.on('workspace.changed', ({ lists }) => {
  if (lists.some(name => ['agents', 'projects', 'roles'].includes(name))) {
    return withLock(() => command({ type: 'catalog:refresh' }))
  }
})
kettu.on('view.data', ({ view, params, subject }) => {
  if (view === fallbackId) return withLock(() => fallbackPage(params))
  if (view === toolCardId) return withLock(() => toolCardPage(subject))
})
kettu.on('view.action', event => {
  if (event.view === fallbackId) return withLock(() => fallbackAction(event)).catch(e => ({ error: e.message }))
  if (event.view === toolCardId) return withLock(() => toolCardAction(event)).catch(e => ({ error: e.message }))
})
kettu.on('action.run', async ({ action }) => {
  if (action === 'open-roundtable') await kettu.call('ui.openView', 'roundtable')
})
kettu.on('system.notificationClicked', async ({ onClick }) => {
  if (onClick && typeof onClick === 'object' && 'roomId' in onClick && typeof onClick.roomId === 'string') {
    await kettu.call('ui.openView', 'roundtable', { roomId: onClick.roomId })
  }
})
function handleUiMessage({ view, frame, message, params }) {
  if (view !== 'roundtable') return
  const action = message?.type === 'room:create'
    ? requestRoom(message, frame).then(async room => {
      if (room) await post({ ...await projectRoom(room, true), requestId: message.requestId }, frame)
    })
    : withLock(() => command(message, frame, params))
  return action.catch(e => post({ type: 'toast', tone: 'danger', text: e.message }, frame))
}
kettu.on('ui.message', handleUiMessage)
