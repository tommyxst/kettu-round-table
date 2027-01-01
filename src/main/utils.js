function utf8ByteLength(text) {
  let size = 0
  for (const char of text) {
    const code = char.codePointAt(0)
    size += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
  }
  return size
}

async function newId(prefix) {
  return prefix + '_' + await kettu.call('random.bytes', 12)
}

const now = () => Date.now()

const kettuNoticeLine = /^\[(?:\.\.\. earlier steps omitted \.\.\.|\d+ tool calls? omitted in this turn|started a sub-session|Codex (?:配置警告|config warning)|Keeping computer awake \([^)\r\n]+\)\.?|Released [^\r\n]+ \(agent finished\)\.?|deja (?:recalled|is indexing) [^\r\n]+)\]$/
const toolHeaderLine = /^\[tool: .+ \((?:pending|in_progress|completed|failed|cancelled)\)\]$/
const kettuNoticePrefixes = [
  '[... earlier steps omitted ...]',
  '[started a sub-session]',
  '[Codex 配置警告]',
  '[Codex config warning]',
  '[Keeping computer awake (',
  '[Released ',
  '[deja recalled ',
  '[deja is indexing ',
]

function isPendingNoticePrefix(line) {
  const trimmed = line.trimStart()
  if (!trimmed.startsWith('[') || trimmed.includes(']')) return false
  if (kettuNoticePrefixes.some(p => p.startsWith(trimmed) || trimmed.startsWith(p))) return true
  const m = trimmed.match(/^\[(\d+)(.*)$/)
  return Boolean(m && (' tool calls omitted in this turn]'.startsWith(m[2]) || ' tool call omitted in this turn]'.startsWith(m[2])))
}

function findBoundaryEnds(text, start, maxChars) {
  const ends = []
  const limit = Math.min(text.length, start + maxChars)
  let idx = start
  while (idx < limit) {
    const sep = text.indexOf('\n\n', idx)
    if (sep < 0 || sep > limit) {
      if (text.length <= limit) ends.push(text.length)
      break
    }
    ends.push(sep)
    idx = sep + 2
  }
  return ends
}

function skipBlankLines(text, pos) {
  while (pos < text.length && text[pos] === '\n') pos++
  return pos
}

function hasToolHeader(text) {
  return typeof text === 'string' && /^\[tool: .+ \((?:pending|in_progress|completed|failed|cancelled)\)\]$/m.test(text)
}

function matchVerifiedToolOutputEnd(text, start, tool) {
  const rawOut = String(tool.output ?? '').replace(/\r\n/g, '\n')
  const candidates = []
  if (rawOut.length > 0) {
    candidates.push(rawOut)
    const trimmedEnd = rawOut.trimEnd()
    if (trimmedEnd.length > 0 && trimmedEnd !== rawOut) candidates.push(trimmedEnd)
    const trimmed = rawOut.trim()
    if (trimmed.length > 0 && !candidates.includes(trimmed)) candidates.push(trimmed)
  }
  if (!candidates.length) {
    return start >= text.length || text[start] === '\n' ? start : -1
  }
  if (start >= text.length) return -1
  for (const out of candidates) {
    if (text.startsWith(out, start) && (start + out.length === text.length || text.startsWith('\n\n', start + out.length))) {
      return start + out.length
    }
  }
  const maxOutLen = Math.max(...candidates.map(c => c.length))
  const searchLimit = Math.min(1024, Math.max(360, maxOutLen + 16))
  const ends = findBoundaryEnds(text, start, searchLimit)
  // 优先选最长可信截断边界，避免输出前段自然包含 '...' 时过早截停或误匹配正文短引用。
  for (let i = ends.length - 1; i >= 0; i--) {
    const end = ends[i]
    const cand = text.slice(start, end)
    if (!cand.endsWith('...')) continue
    const prefix = cand.slice(0, -3)
    if (!prefix) continue
    const bytes = utf8ByteLength(cand)
    const matched = candidates.some(out => {
      if (out.startsWith(cand) && bytes < 290) return false
      if (!(out.startsWith(prefix) || out.startsWith(prefix.trimEnd()))) return false
      return bytes >= 290 || prefix.length >= Math.min(16, Math.ceil(out.length / 2))
    })
    if (matched) return end
  }
  return -1
}

function matchUnverifiedToolOutputEnd(text, start, allowCrossParagraph = false) {
  if (start >= text.length || text[start] === '\n') return start
  const ends = findBoundaryEnds(text, start, 340)
  // 仅在已知前置省略工具段内允许跨空行匹配 Kettu 的 300 字节 '...' 截断；缺失 tools 元数据时绝不跨段吞并正文。
  if (allowCrossParagraph) {
    for (const end of ends) {
      const slice = text.slice(start, end)
      const bytes = utf8ByteLength(slice)
      if (bytes > 305) break
      if (slice.endsWith('...') && bytes >= 294) return end
    }
  }
  if (ends.length && utf8ByteLength(text.slice(start, ends[0])) <= 310) return ends[0]
  return -1
}

function hasLaterVerifiedToolSequence(text, fromPos, toolList) {
  if (!toolList.length) return false
  let pos = fromPos
  let idx = 0
  let atBlockStart = true
  let fenceChar = ''
  let fenceLen = 0
  while (pos < text.length && idx < toolList.length) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl < 0 ? text.length : nl
    const line = text.slice(pos, lineEnd)
    const nextPos = nl < 0 ? text.length : nl + 1
    if (fenceChar) {
      const close = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = ''
        fenceLen = 0
      }
      pos = nextPos
      atBlockStart = false
      continue
    }
    if (atBlockStart && toolHeaderLine.test(line)) {
      const t = toolList[idx]
      if ('[tool: ' + t.title + ' (' + t.status + ')]' === line) {
        const end = matchVerifiedToolOutputEnd(text, nextPos, t)
        if (end >= 0) {
          idx++
          pos = skipBlankLines(text, end)
          atBlockStart = true
          continue
        }
      }
    }
    const open = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
    if (open) {
      fenceChar = open[1][0]
      fenceLen = open[1].length
    }
    atBlockStart = line === ''
    pos = nextPos
  }
  return idx === toolList.length
}

function trimEdgeBlankLines(text) {
  const cleaned = text.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '')
  return cleaned.trim() ? cleaned : ''
}

function stripReadArtifacts(raw, tools = null, toolsOmitted = 0, stripTools = true, streaming = false) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n')
  if (!text.trim()) return ''
  const hasVerifiedTools = Array.isArray(tools)
  const toolList = hasVerifiedTools ? tools : []
  let omittedRemaining = hasVerifiedTools ? Math.max(0, Number(toolsOmitted) || 0) : Infinity
  const kept = []
  let pos = 0
  let atBlockStart = true
  let fenceChar = ''
  let fenceLen = 0
  let toolCursor = 0

  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl < 0 ? text.length : nl
    const line = text.slice(pos, lineEnd)
    const nextPos = nl < 0 ? text.length : nl + 1

    if (fenceChar) {
      kept.push(line)
      const close = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = ''
        fenceLen = 0
      }
      pos = nextPos
      atBlockStart = false
      continue
    }

    if (kettuNoticeLine.test(line.trim())) {
      pos = skipBlankLines(text, nextPos)
      atBlockStart = true
      continue
    }

    if (streaming && nl < 0 && isPendingNoticePrefix(line)) {
      pos = nextPos
      continue
    }

    if (stripTools && atBlockStart && toolHeaderLine.test(line)) {
      let matchedEnd = -1
      let matchedIdx = -1
      for (let i = toolCursor; i < toolList.length; i++) {
        const t = toolList[i]
        if ('[tool: ' + t.title + ' (' + t.status + ')]' !== line) continue
        const end = matchVerifiedToolOutputEnd(text, nextPos, t)
        if (end >= 0) {
          matchedEnd = end
          matchedIdx = i
          break
        }
      }
      if (matchedEnd >= 0) {
        // 若仍处于前置省略区间且后续完整保留了 toolList 后缀，优先将当前重复块计入 omittedRemaining，避免提前消费已知工具。
        if (toolCursor === 0 && omittedRemaining > 0 && hasLaterVerifiedToolSequence(text, skipBlankLines(text, matchedEnd), toolList)) {
          omittedRemaining--
        } else {
          toolCursor = matchedIdx + 1
        }
        pos = skipBlankLines(text, matchedEnd)
        atBlockStart = true
        continue
      }
      // 仅在尚未进入已知工具序列且仍有被省略额度时（或无 tools 元数据时），才允许启发式剥离。
      const canStripUnmatched = !hasVerifiedTools || (toolCursor === 0 && omittedRemaining > 0)
      if (canStripUnmatched) {
        const end = matchUnverifiedToolOutputEnd(text, nextPos, hasVerifiedTools && toolCursor === 0 && omittedRemaining > 0)
        if (end >= 0) {
          if (hasVerifiedTools) omittedRemaining--
          pos = skipBlankLines(text, end)
          atBlockStart = true
          continue
        }
      }
    }

    const open = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
    if (open) {
      fenceChar = open[1][0]
      fenceLen = open[1].length
    }
    if (line === '' && kept.length && kept[kept.length - 1] === '') {
      pos = nextPos
      atBlockStart = true
      continue
    }
    kept.push(line)
    atBlockStart = line === ''
    pos = nextPos
  }

  return trimEdgeBlankLines(kept.join('\n'))
}

function stripSystemNotices(raw, streaming = false) {
  return stripReadArtifacts(raw, null, 0, false, streaming)
}

function parseReply(text) {
  const core = text.split(/^##[ \t]*核心结论[ \t]*[：:]?[ \t]*\r?$/m)[1]
  const summary = core?.split(/^#{1,2}\s/m)[0].trim() || text.trim().split(/\r?\n\s*\r?\n/)[0]
  const stance = text.match(/^(?:##\s*)?立场[：:][ \t]*(.+)$/m)?.[1]
  return { summary: summary.slice(0, 600), stance: stance?.trim().slice(0, 100) || null }
}

function cleanInlineText(text, max = 160) {
  const plain = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? plain.slice(0, max - 1) + '…' : plain
}

const synthesisDefs = [
  { key: 'consensus', limit: 800, pattern: /^(?:[一二三四五1-5][\.、:：\s)]*)?(?:已达成(?:的)?共识|共识)$/ },
  { key: 'disputes', limit: 800, pattern: /^(?:[一二三四五1-5][\.、:：\s)]*)?(?:未解决(?:的)?核心分歧|核心分歧|主要分歧)$/ },
  { key: 'minority', limit: 600, pattern: /^(?:[一二三四五1-5][\.、:：\s)]*)?(?:少数派保留意见|少数派意见|少数意见)$/ },
  { key: 'gaps', limit: 600, pattern: /^(?:[一二三四五1-5][\.、:：\s)]*)?(?:证据缺口与冲突|证据缺口)$/ },
  { key: 'decisions', limit: 1200, pattern: /^(?:[一二三四五1-5][\.、:：\s)]*)?(?:待用户拍板清单|待拍板清单|待拍板事项|待用户拍板)$/ },
]

function matchSynthesisHeading(line) {
  const m = line.match(/^#{1,3}[ \t]+(.+?)[ \t]*#*$/)
  if (!m) return null
  const title = m[1].replace(/\*\*/g, '').replace(/[：:]\s*$/, '').trim()
  return synthesisDefs.find(def => def.pattern.test(title))?.key ?? null
}

function countDecisionItems(text) {
  if (!text?.trim()) return 0
  const none = /^(?:无|暂无|没有|无需拍板|无待拍板|none|n\/a)[。.!！]?$/i
  const lines = text.split(/\r?\n/)
  const cells = line => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim())
  let count = 0
  let fence = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (mark?.[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = ''
      continue
    }
    if (mark) {
      fence = mark
      continue
    }
    const item = /^(?:[-*+•]|\d+[.、)])\s+(.+)$/.exec(line)?.[1].trim()
    if (item) {
      if (!none.test(item)) count++
      continue
    }
    if (!line.includes('|') || !lines[i + 1]?.includes('|')) continue
    const divider = cells(lines[i + 1])
    if (divider.length !== cells(line).length || !divider.every(s => /^:?-+:?$/.test(s))) continue
    i++
    while (lines[i + 1]?.includes('|')) {
      const row = cells(lines[i + 1])
      if (row.length !== divider.length) break
      if (row.some(s => s && !none.test(s))) count++
      i++
    }
  }
  return count
}

function parseSynthesis(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n')
  if (!text.trim()) return { structured: false, sections: null, truncated: false, decisionCount: 0 }
  /** @type {Record<string, string[]>} */
  const buckets = { consensus: [], disputes: [], minority: [], gaps: [], decisions: [] }
  let current = null
  let fenceChar = ''
  let fenceLen = 0
  for (const line of text.split('\n')) {
    if (fenceChar) {
      if (current) buckets[current].push(line)
      const close = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }
    const open = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
    if (open) {
      fenceChar = open[1][0]
      fenceLen = open[1].length
      if (current) buckets[current].push(line)
      continue
    }
    const heading = matchSynthesisHeading(line)
    if (heading) {
      current = heading
      continue
    }
    if (/^#{1,2}[ \t]+/.test(line)) {
      current = null
      continue
    }
    if (current) buckets[current].push(line)
  }
  let matched = 0
  let truncated = false
  /** @type {Record<string, string | null>} */
  const sections = {}
  for (const def of synthesisDefs) {
    const body = trimEdgeBlankLines(buckets[def.key].join('\n'))
    if (!body) {
      sections[def.key] = null
      continue
    }
    matched++
    if (body.length > def.limit) {
      sections[def.key] = body.slice(0, def.limit - 1).trimEnd() + '…'
      truncated = true
    } else {
      sections[def.key] = body
    }
  }
  if (matched < 2) return { structured: false, sections: null, truncated: false, decisionCount: 0 }
  return {
    structured: true,
    sections,
    truncated,
    decisionCount: countDecisionItems(trimEdgeBlankLines(buckets.decisions.join('\n'))),
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function field(value, name, limit, optional = false) {
  if (optional && value == null) return ''
  check(typeof value === 'string' && (optional || value.trim()), '请填写' + name)
  check(value.length <= limit, name + '不能超过 ' + limit + ' 个字符')
  return value.trim()
}
