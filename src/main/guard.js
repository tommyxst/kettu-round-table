// 工具拦截有时限，登记表只在冷启动时读盘。新席位返回编号后立即加入。
let ownedSessions

async function ownerOf(id) {
  if (!ownedSessions) {
    const [sessions, index] = await Promise.all([readIndex('rt:sessions'), load('rt:index')])
    const owners = new Map(Object.entries(sessions))
    // 换绑时房间先落盘。首个权限请求不能等巡检，也不能在这里触发旧房间迁移。
    const activeRoom = index?.activeRoomId && await load(roomKey(index.activeRoomId))
    if (activeRoom) {
      for (const [sessionId, owner] of owners) {
        if (owner.roomId === activeRoom.id) owners.delete(sessionId)
      }
      for (const [sessionId, owner] of bindings(activeRoom)) {
        if (!owners.has(sessionId)) owners.set(sessionId, owner)
      }
    }
    ownedSessions ??= owners
  }
  return ownedSessions.get(id)
}

async function assertOwnedSession(sessionId, roomId, seatId) {
  const owner = await ownerOf(sessionId)
  check(owner && (!roomId || owner.roomId === roomId) && (!seatId || owner.seatId === seatId),
    '这个会话不属于当前圆桌席位')
  return owner
}

function isWithinRoot(root, path) {
  if (!root || typeof path !== 'string' || !path.trim()) return false
  const windows = /^[a-z]:[\\/]/i.test(root)
  const normalize = s => (windows ? s.toLowerCase() : s).replace(/\\/g, '/')
  const base = normalize(root).replace(/\/+$/, '')
  const input = normalize(path)
  if (base.startsWith('//') || input.startsWith('//') || /[\x00-\x1f]/.test(input)) return false
  const absolute = input.startsWith('/') || /^[a-z]:/i.test(input)
  if (absolute && input !== base && !input.startsWith(base + '/')) return false
  const relative = absolute ? input.slice(base.length) : input
  const parts = relative.toLowerCase().split('/').filter(p => p && p !== '.')
  if (parts.some(p => p === '..' || /:|[. ]$/.test(p) ||
    /^\.env|^\.ssh$|id_rsa|secret|credential|\.(pem|key)$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/.test(p))) return false
  return !parts.some((p, i) => p === '.git' && parts[i + 1] === 'config')
}

async function guardTool({ sessionId, request }, before) {
  if (namingSessions.has(sessionId)) return { deny: '生成项目名称时禁止调用工具' }
  const owner = await ownerOf(sessionId)
  if (!owner) return
  if (owner.toolPolicy === 'brief_only') return { deny: '本席位只能看题面，不能使用工具' }
  if (!['read', 'search'].includes(request.kind) || request.command) {
    return { deny: '只允许在项目内读取文件和搜索，不能执行命令' }
  }
  const paths = request.paths.filter(p => p.trim())
  if (!paths.every(p => isWithinRoot(owner.projectPath, p))) {
    return { deny: '不能访问项目外的路径或敏感文件' }
  }
  if (!paths.length || paths.length !== request.paths.length) {
    const reason = '没有提供明确的项目路径，请核对访问范围'
    return before ? { ask: reason } : { deny: reason }
  }
}
