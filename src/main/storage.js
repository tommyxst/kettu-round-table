let lockTail = Promise.resolve()

/** @template T
 * @param {() => Promise<T>} fn
 */
function withLock(fn) {
  const task = lockTail.then(fn)
  // 当前调用方仍能收到错误，下一次操作不受影响。
  lockTail = task.then(() => {}, () => {})
  return task
}

/** @returns {Promise<any>} */
const load = key => kettu.call('storage.get', key)
const save = (key, value) => kettu.call('storage.set', key, value)
const removeKey = key => kettu.call('storage.delete', key)
const roomKey = id => 'rt:room:' + id
const roundKey = (id, n) => 'rt:round:' + id + ':' + n
const bodyKey = id => 'rt:body:' + id

async function getRoom(id) {
  const room = typeof id === 'string' && await load(roomKey(id))
  check(room, '找不到这个房间')
  room.workspaceMode ??= room.toolPolicy === 'scoped_review' ? 'existing' : 'none'
  room.workspaceDirName ??= null
  room.workspaceFiles ??= []
  // 旧快照没有永久隔离标记。首次读取按绑定会话回查历史，不把已换绑的干净会话误判为旧会话。
  const legacy = room.seats.filter(s => s.sessionId && !('taintedSessionId' in s))
  if (legacy.length) {
    for (const seat of legacy) {
      seat.taintedSessionId = seat.drainingBlindSessionId === seat.sessionId ? seat.sessionId : null
    }
    for (let n = 1; n <= room.lastRoundNo; n++) {
      const round = await getRound(room.id, n)
      if (!round.blind) continue
      for (const seat of legacy) {
        if (round.seats.some(t => t.seatId === seat.seatId && t.visibility === 'hidden'
          && (t.targetSessionId == null || t.targetSessionId === seat.sessionId)
          && (round.settledOutcome || ['failed', 'cancelled', 'missing'].includes(t.replyStatus)))) {
          seat.taintedSessionId = seat.sessionId
        }
      }
    }
    await save(roomKey(room.id), room)
  }
  return room
}

async function getRound(roomId, n) {
  const round = Number.isInteger(n) && await load(roundKey(roomId, n))
  check(round, '找不到这一轮讨论')
  return round
}

function roomSummary(room) {
  const { id, title, mode, toolPolicy, projectName, updatedAt, archived, attentionCount } = room
  return {
    id, title, mode, toolPolicy, projectName, updatedAt, archived, attentionCount, workspaceMode: room.workspaceMode,
    seatCount: room.seats.length, currentRound: room.lastRoundNo,
    status: archived ? 'archived' : room.activeRound ? 'running' : 'idle',
  }
}

function bindings(room) {
  return room.seats.filter(s => s.sessionId).map(s => [s.sessionId, {
    roomId: room.id, seatId: s.seatId, toolPolicy: room.toolPolicy, projectPath: room.projectPath,
  }])
}

function makeIndex(rooms) {
  rooms.sort((a, b) => b.updatedAt - a.updatedAt)
  return { activeRoomId: rooms.find(r => r.status === 'running')?.id ?? null, rooms }
}

async function readIndex(key = 'rt:index') {
  const current = await load(key)
  if (current) return current
  const keys = await kettu.call('storage.keys')
  const rooms = await Promise.all(keys.filter(k => k.startsWith('rt:room:')).map(load))
  const result = key === 'rt:index'
    ? makeIndex(rooms.map(roomSummary)) : Object.fromEntries(rooms.flatMap(bindings))
  await save(key, result)
  return result
}

async function saveRoom(room, round = null) {
  if (round) {
    // 所有收卷、提前亮牌和巡检都在同一把锁内保存，归档失败不能丢失已收回复。
    if (room.workspaceMode === 'new' && round.settledOutcome) {
      try {
        await writeWorkspaceRound(room, round)
      } catch (error) {
        room.workspaceError = '第 ' + round.roundNo + ' 轮归档失败：' + error.message
      }
    }
    const tasks = roundTasks(round)
    room.activeRound = tasks.some(t => t.sessionStatus !== 'idle') ? round.roundNo : null
    room.attentionCount = tasks.filter(t => ['waiting_user', 'stop_unknown'].includes(t.sessionStatus)
      || ['failed', 'missing'].includes(t.replyStatus)).length
  }
  room.updatedAt = now()
  // 先落盘 room 与会话登记表（保证工具拦截与归属校验生效），再落盘 round 与索引，避免换绑中途重启失管。
  await save(roomKey(room.id), room)
  await syncSessionRegistry(room, false)
  if (round) await save(roundKey(room.id, round.roundNo), round)
  await updateIndex(room)
}

async function syncSessionRegistry(room, deleting = false) {
  const sessions = await readIndex('rt:sessions')
  for (const id of Object.keys(sessions)) {
    if (sessions[id].roomId === room.id) delete sessions[id]
  }
  if (!deleting) {
    for (const [id, owner] of bindings(room)) sessions[id] = owner
  }
  await save('rt:sessions', sessions)
  ownedSessions = new Map(Object.entries(sessions))
}

async function updateIndex(room, deleting = false) {
  const index = await readIndex()
  const list = index.rooms.filter(r => r.id !== room.id)
  if (!deleting) list.unshift(roomSummary(room))
  const next = makeIndex(list)
  await save('rt:index', next)
  if (deleting) await syncSessionRegistry(room, true)
  if (next.activeRoomId !== index.activeRoomId) await syncWatchdog(next.activeRoomId)
}

async function deleteRoom(room) {
  await checkRoomStopped(room)
  const keys = await kettu.call('storage.keys')
  for (const key of keys) {
    if (key.startsWith('rt:round:' + room.id + ':') || key.startsWith('rt:body:' + room.id + '_')) {
      await removeKey(key)
    }
  }
  await removeKey(roomKey(room.id))
  await updateIndex(room, true)
}
