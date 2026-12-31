// Pure-DOM safe Markdown renderer for Kettu Custom View.
// All nodes are built strictly via document.createElement / createTextNode / textContent.
// Links render as styled non-navigating spans to respect Kettu's Custom View navigation rules.

function appendInline(parent, text) {
  const src = String(text ?? '')
  let i = 0
  let buf = ''

  const flush = () => {
    if (buf) {
      parent.append(document.createTextNode(buf))
      buf = ''
    }
  }

  while (i < src.length) {
    const ch = src[i]

    // Escaped markdown punctuation
    if (ch === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(src[i + 1])) {
      buf += src[i + 1]
      i += 2
      continue
    }

    // Inline code: `...` or ``...``
    if (ch === '`') {
      let tickLen = 1
      while (src[i + tickLen] === '`') tickLen += 1
      const closer = '`'.repeat(tickLen)
      const end = src.indexOf(closer, i + tickLen)
      if (end !== -1) {
        flush()
        const code = document.createElement('code')
        code.className = 'md-inline-code'
        let content = src.slice(i + tickLen, end)
        if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && content.trim().length > 0) {
          content = content.slice(1, -1)
        }
        code.textContent = content
        parent.append(code)
        i = end + tickLen
        continue
      }
    }

    // Safe link representation: [label](url) -> non-navigating span
    if (ch === '[') {
      const closeBracket = findClosingBracket(src, i)
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const closeParen = findClosingParen(src, closeBracket + 1)
        if (closeParen !== -1) {
          const label = src.slice(i + 1, closeBracket)
          const rawUrl = src.slice(closeBracket + 2, closeParen).trim()
          if (label.length > 0 && rawUrl.length > 0) {
            flush()
            const span = document.createElement('span')
            span.className = 'md-link'
            appendInline(span, label)
            const urlHint = document.createElement('span')
            urlHint.className = 'md-link-url'
            urlHint.textContent = `(${rawUrl})`
            span.append(urlHint)
            parent.append(span)
            i = closeParen + 1
            continue
          }
        }
      }
    }

    // Bold + Italic: ***text***
    if (src.startsWith('***', i) && src[i + 3] && src[i + 3] !== ' ') {
      const end = src.indexOf('***', i + 3)
      if (end !== -1 && end > i + 3) {
        flush()
        const strong = document.createElement('strong')
        const em = document.createElement('em')
        appendInline(em, src.slice(i + 3, end))
        strong.append(em)
        parent.append(strong)
        i = end + 3
        continue
      }
    }

    // Bold: **text** or __text__
    if ((src.startsWith('**', i) || src.startsWith('__', i)) && src[i + 2] && src[i + 2] !== ' ') {
      const marker = src.slice(i, i + 2)
      // Avoid matching mid-identifier underscores like foo__bar__baz
      const prev = i > 0 ? src[i - 1] : ''
      if (marker === '**' || !/[A-Za-z0-9]/.test(prev)) {
        const end = src.indexOf(marker, i + 2)
        if (end !== -1 && end > i + 2 && src[end - 1] !== ' ') {
          flush()
          const strong = document.createElement('strong')
          appendInline(strong, src.slice(i + 2, end))
          parent.append(strong)
          i = end + 2
          continue
        }
      }
    }

    // Strikethrough: ~~text~~
    if (src.startsWith('~~', i) && src[i + 2] && src[i + 2] !== ' ') {
      const end = src.indexOf('~~', i + 2)
      if (end !== -1 && end > i + 2) {
        flush()
        const del = document.createElement('del')
        appendInline(del, src.slice(i + 2, end))
        parent.append(del)
        i = end + 2
        continue
      }
    }

    // Italic: *text* (single asterisk, not followed by space or another asterisk)
    if (ch === '*' && src[i + 1] && src[i + 1] !== '*' && src[i + 1] !== ' ') {
      const end = findSingleDelimiter(src, '*', i + 1)
      if (end !== -1 && end > i + 1 && src[end - 1] !== ' ') {
        flush()
        const em = document.createElement('em')
        appendInline(em, src.slice(i + 1, end))
        parent.append(em)
        i = end + 1
        continue
      }
    }

    buf += ch
    i += 1
  }

  flush()
}

function findClosingBracket(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i += 1) {
    if (src[i] === '\\') {
      i += 1
      continue
    }
    if (src[i] === '[') depth += 1
    else if (src[i] === ']') {
      depth -= 1
      if (depth === 0) return i
    } else if (src[i] === '\n') {
      return -1
    }
  }
  return -1
}

function findClosingParen(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i += 1) {
    if (src[i] === '\\') {
      i += 1
      continue
    }
    if (src[i] === '(') depth += 1
    else if (src[i] === ')') {
      depth -= 1
      if (depth === 0) return i
    } else if (src[i] === '\n' || src[i] === ' ') {
      return -1
    }
  }
  return -1
}

function findSingleDelimiter(src, ch, startIdx) {
  for (let i = startIdx; i < src.length; i += 1) {
    if (src[i] === '\\') {
      i += 1
      continue
    }
    if (src[i] === ch && src[i - 1] !== ch && src[i + 1] !== ch) {
      return i
    }
    if (src[i] === '\n') return -1
  }
  return -1
}

function isTableSeparator(line) {
  const trimmed = line.trim()
  if (!trimmed.includes('-')) return false
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  const cells = stripped.split('|')
  if (cells.length === 0) return false
  return cells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell))
}

function parseTableRow(line) {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  const cells = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
    } else if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += trimmed[i]
    }
  }
  cells.push(current.trim())
  return cells
}

function parseTableAlignments(sepLine) {
  return parseTableRow(sepLine).map((cell) => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

function isBlockStart(lines, idx) {
  const line = lines[idx]
  if (line == null) return false
  const trimmed = line.trim()
  if (!trimmed) return true
  if (/^(`{3,}|~{3,})/.test(trimmed)) return true
  if (/^#{1,6}\s+/.test(trimmed)) return true
  if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) return true
  if (/^\s*>\s?/.test(line)) return true
  if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) return true
  if (trimmed.includes('|') && idx + 1 < lines.length && isTableSeparator(lines[idx + 1])) return true
  return false
}

function renderCodeBlock(lang, codeLines) {
  const wrap = document.createElement('div')
  wrap.className = 'md-code-block'
  if (lang) {
    const head = document.createElement('div')
    head.className = 'md-code-head'
    head.textContent = lang
    wrap.append(head)
  }
  const pre = document.createElement('pre')
  pre.className = 'md-code-pre'
  const code = document.createElement('code')
  code.textContent = codeLines.join('\n')
  pre.append(code)
  wrap.append(pre)
  return wrap
}

function renderList(lines, startIdx) {
  const firstMatch = lines[startIdx].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
  const baseIndent = firstMatch[1].length
  const ordered = /^\d/.test(firstMatch[2])
  const listEl = document.createElement(ordered ? 'ol' : 'ul')

  let i = startIdx
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      // Allow a single blank line only if another list item at same/greater indent follows
      const next = lines[i + 1]
      if (next && /^\s*([-*+]|\d+[.)])\s+/.test(next)) {
        const nextIndent = next.match(/^(\s*)/)[1].length
        if (nextIndent >= baseIndent) {
          i += 1
          continue
        }
      }
      break
    }

    const match = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
    if (!match) break
    const indent = match[1].length
    const isOrd = /^\d/.test(match[2])

    if (indent < baseIndent) break
    if (indent === baseIndent && isOrd !== ordered) break

    if (indent > baseIndent) {
      const lastLi = listEl.lastElementChild
      const nested = renderList(lines, i)
      if (lastLi) lastLi.append(nested.node)
      else listEl.append(nested.node)
      i = nested.nextIdx
      continue
    }

    const li = document.createElement('li')
    let itemText = match[3]
    const taskMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/)
    if (taskMatch) {
      const box = document.createElement('span')
      box.className = 'md-task-box'
      box.textContent = taskMatch[1].toLowerCase() === 'x' ? '[x]' : '[ ]'
      li.append(box)
      itemText = taskMatch[2]
    }
    appendInline(li, itemText)
    i += 1

    // Continuation indented text lines belonging to this list item
    while (i < lines.length) {
      const cont = lines[i]
      if (!cont.trim()) break
      if (/^\s*([-*+]|\d+[.)])\s+/.test(cont)) break
      if (isBlockStart(lines, i) && !/^\s+/.test(cont)) break
      const contIndent = cont.match(/^(\s*)/)[1].length
      if (contIndent > baseIndent) {
        li.append(document.createElement('br'))
        appendInline(li, cont.trim())
        i += 1
      } else {
        break
      }
    }

    listEl.append(li)
  }

  return { node: listEl, nextIdx: i }
}

function renderBlocks(lines, target) {
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block (gracefully handles unclosed fence while streaming)
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([^\s`~]*)/)
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0]
      const fenceLen = fenceMatch[1].length
      const lang = fenceMatch[2] || ''
      const codeLines = []
      i += 1
      while (i < lines.length) {
        const closeTrim = lines[i].trim()
        if (closeTrim.startsWith(fenceChar.repeat(fenceLen)) && new RegExp(`^${fenceChar}{${fenceLen},}$`).test(closeTrim)) {
          i += 1
          break
        }
        codeLines.push(lines[i])
        i += 1
      }
      target.append(renderCodeBlock(lang, codeLines))
      continue
    }

    // Horizontal rule
    if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) {
      const hr = document.createElement('hr')
      hr.className = 'md-hr'
      target.append(hr)
      i += 1
      continue
    }

    // Heading (keep trailing # when part of a word like "C#")
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      const h = document.createElement(`h${level}`)
      appendInline(h, headingMatch[2])
      target.append(h)
      i += 1
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      const bq = document.createElement('blockquote')
      bq.className = 'md-quote'
      renderBlocks(quoteLines, bq)
      target.append(bq)
      continue
    }

    // Pipe Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(line)
      const aligns = parseTableAlignments(lines[i + 1])
      i += 2

      const wrap = document.createElement('div')
      wrap.className = 'md-table-wrap'
      const table = document.createElement('table')
      table.className = 'md-table'

      const thead = document.createElement('thead')
      const headTr = document.createElement('tr')
      headers.forEach((cell, colIdx) => {
        const th = document.createElement('th')
        if (aligns[colIdx] && aligns[colIdx] !== 'left') th.style.textAlign = aligns[colIdx]
        appendInline(th, cell)
        headTr.append(th)
      })
      thead.append(headTr)
      table.append(thead)

      const tbody = document.createElement('tbody')
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const rowCells = parseTableRow(lines[i])
        const tr = document.createElement('tr')
        const colCount = Math.max(headers.length, rowCells.length)
        for (let c = 0; c < colCount; c += 1) {
          const td = document.createElement('td')
          if (aligns[c] && aligns[c] !== 'left') td.style.textAlign = aligns[c]
          appendInline(td, rowCells[c] ?? '')
          tr.append(td)
        }
        tbody.append(tr)
        i += 1
      }
      table.append(tbody)
      wrap.append(table)
      target.append(wrap)
      continue
    }

    // Unordered or Ordered List
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const rendered = renderList(lines, i)
      target.append(rendered.node)
      i = rendered.nextIdx
      continue
    }

    // Paragraph (preserve line breaks nicely)
    const paraLines = [line]
    i += 1
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i])
      i += 1
    }
    const p = document.createElement('p')
    paraLines.forEach((pLine, idx) => {
      if (idx > 0) p.append(document.createElement('br'))
      appendInline(p, pLine)
    })
    target.append(p)
  }
}

/**
 * Render Markdown text into a safe DocumentFragment using pure DOM nodes.
 * @param {string} markdown
 * @returns {DocumentFragment}
 */
export function renderMarkdown(markdown) {
  const frag = document.createDocumentFragment()
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n')
  if (!normalized.trim()) return frag
  renderBlocks(normalized.split('\n'), frag)
  return frag
}

/**
 * Render Markdown safely into a container element, replacing its children.
 * @param {HTMLElement} container
 * @param {string} markdown
 */
export function renderMarkdownInto(container, markdown) {
  container.replaceChildren(renderMarkdown(markdown))
}

/**
 * Produce a clean single-line plain-text preview from Markdown.
 * @param {string} markdown
 * @param {number} [maxLen=120]
 * @returns {string}
 */
export function stripMarkdownPreview(markdown, maxLen = 120) {
  const clean = String(markdown ?? '')
    .replace(/```[\s\S]*?```/g, '[代码段]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*>]\s+/gm, '')
    .replace(/[*~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}
