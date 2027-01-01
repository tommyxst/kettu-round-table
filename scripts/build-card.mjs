import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const repo = path.resolve(path.dirname(script), '..')
const source = path.join(repo, 'cards', 'review-decision')

// KettuAI/Kettu src/shared/market-cards.ts, plus the project's stricter publishing checks.
const required = new Map([['card.json', 32], ['card.html', 512], ['sample.md', 16]])
const builtins = new Set(['chart', 'stats', 'usage', 'compare', 'choice', 'ask', 'form', 'table', 'app', 'gallery'])
const asset = /^assets\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:png|jpe?g|webp|gif|svg|woff2)$/i
const utf8 = new TextDecoder('utf-8', { fatal: true })

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function documentation(name) {
  if (/^licen[sc]e(?:\.(?:txt|md))?$/i.test(name)) return true
  const match = /^README(?:\.([a-z0-9-]{1,35}))?\.md$/i.exec(name)
  if (match?.[1]) {
    try {
      Intl.getCanonicalLocales(match[1])
    } catch {
      return false
    }
  }
  return Boolean(match)
}

function readFiles(dir) {
  const files = new Map()
  let bytes = 0
  function visit(relative) {
    const filename = path.resolve(dir, relative)
    const stat = fs.lstatSync(filename)
    check(!stat.isSymbolicLink(), `${filename}: 禁止符号链接`)
    if (stat.isDirectory()) {
      check(!relative || /^assets(?:\/[\w-]+)*$/i.test(relative), `${relative}: 非白名单目录`)
      for (const name of fs.readdirSync(filename)) visit(relative ? `${relative}/${name}` : name)
      return
    }
    check(stat.isFile(), `${filename}: 必须为普通文件`)
    const limit = required.get(relative) ?? (asset.test(relative) ? 512 : null)
    check(limit || documentation(relative), `${relative}: 非白名单文件`)
    check(!limit || stat.size <= limit * 1024, `${relative}: 超过 ${limit} KB`)
    bytes += stat.size
    check(files.size < 60 && bytes <= 1536 * 1024, '卡片最多 60 个文件，共 1536 KB')
    const data = fs.readFileSync(filename)
    check(data.length === stat.size, `${relative}: 读取时文件大小发生变化`)
    files.set(relative, data)
  }
  visit('')
  return { files, bytes }
}

function line(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max && !/[\r\n\0]/.test(text) ? text : ''
}

function validateManifest(json) {
  let card
  try {
    card = JSON.parse(json)
  } catch (error) {
    throw new Error(`card.json: ${error.message}`)
  }
  check(card?.format === 1, 'card.json: format 必须为 1')
  check(typeof card.id === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(card.id)
    && !builtins.has(card.id), 'card.json: id 非法或与内置卡重名')
  check(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[\w.-]{1,40})?$/.test(line(card.version, 64)), 'card.json: version 非法')
  for (const [key, max] of [['name', 40], ['description', 60]]) {
    const value = card[key]
    const translations = value && typeof value === 'object' && !Array.isArray(value) ? Object.values(value) : [value]
    check(translations.length && translations.every(text => line(text, max)),
      `card.json: ${key} 每种语言须为 1..${max} 字的单行文字`)
  }
  check(/^[a-z][A-Za-z0-9 ,'()/&+-]*$/.test(line(card.use, 100)), 'card.json: use 非法或超过 100 字')
  check(Array.isArray(card.columns) && card.columns.length >= 1 && card.columns.length <= 10
    && card.columns.every(column => /^[\p{L}\p{N}][\p{L}\p{N} ,.'()/&%+:-]*$/u.test(line(column, 40))),
    'card.json: columns 须有 1..10 个合法列名，每列最多 40 字')
  if (card.options !== undefined) {
    const valid = Array.isArray(card.options) && card.options.length <= 8 && card.options.every(option =>
      typeof option?.name === 'string' && /^[a-z]{2,20}$/.test(option.name) && line(option.about, 100))
    check(valid, 'card.json: options 最多 8 项，须包含合法 name 和 about')
  }
  return card
}

function validatePage(page) {
  check(page.trim(), 'card.html: 内容为空')
  const outside = /<[\w:-]+\b[^>]*\s(?:src|href|srcset|poster|xlink:href)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\/|@import\b/i
  check(!outside.test(page), 'card.html: 禁止外链或 @import')
  const unsafe = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|eval|new\s+Function)\b/i.exec(page)
  check(!unsafe, `card.html: 禁止使用 ${unsafe?.[0]}`)
}

function validateSample(markdown) {
  const lines = markdown.split(/\r\n?|\n/)
  let block
  const fenceError = 'sample.md: 必须恰有一个闭合的 ui 代码块'
  // Skip other fenced examples, including any literal ui fences inside them.
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i])
    if (!open) continue
    const [, mark, info] = open
    const start = i + 1
    const close = new RegExp(`^ {0,3}${mark[0]}{${mark.length},}[ \\t]*$`)
    while (++i < lines.length && !close.test(lines[i])) {}
    if (!/^ui(?:[ \t]|$)/i.test(info.trim())) continue
    check(!block && i < lines.length, fenceError)
    block = lines.slice(start, i)
  }
  check(block, fenceError)
  const cells = row => row.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim())
  const rule = row => row.every(cell => /^:?-+:?$/.test(cell))
  const start = block.findIndex(row => /(?<!\\)\|/.test(row))
  const [head, divider, ...rows] = block.slice(start).map(cells)
  check(start >= 0 && head.some(Boolean) && !rule(head) && divider?.length === head.length && rule(divider)
    && rows[0]?.length === head.length && rows[0].some(Boolean) && !rule(rows[0]),
    'sample.md: ui 块内需要 Markdown 表头、分隔行和至少一行数据')
}

export function validateCardDir(dir) {
  const { files, bytes } = readFiles(dir)
  function readText(name) {
    check(files.has(name), `缺少 ${name}`)
    try {
      return utf8.decode(files.get(name))
    } catch {
      throw new Error(`${name}: 必须为 UTF-8`)
    }
  }
  const manifest = validateManifest(readText('card.json'))
  validatePage(readText('card.html'))
  validateSample(readText('sample.md'))
  return { manifest, files, bytes }
}

function contains(parent, child) {
  const rel = path.relative(parent, child)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

export function exportCardDir(srcDir, outDir, { force = false } = {}) {
  const card = validateCardDir(srcDir)
  check(typeof outDir === 'string' && outDir.trim(), '--out 需要目标目录')
  const src = fs.realpathSync(srcDir)
  const target = path.resolve(outDir)
  // Resolve existing ancestors before creating anything, including through junctions.
  let existing = target
  while (!fs.lstatSync(existing, { throwIfNoEntry: false })) {
    check(existing !== path.dirname(existing), '导出目录的根路径不存在')
    existing = path.dirname(existing)
  }
  const out = path.resolve(fs.realpathSync(existing), path.relative(existing, target))
  check(!contains(src, out) && !contains(out, src), '导出目录与源目录不能重叠')
  if (contains(repo, out)) console.warn(`注意：导出目录位于仓库内，请避免误提交：${out}`)
  const replace = existing === target
  if (replace) {
    check(!fs.lstatSync(target).isSymbolicLink(), '导出目录不能是符号链接')
    if (fs.readdirSync(out).length) {
      check(force === true, '导出目录非空，仅可用 --force 覆盖同 ID 的合法卡片目录')
      const old = validateCardDir(out)
      check(old.manifest.id === card.manifest.id, '禁止覆盖其他卡片目录')
    }
  }

  // Publish the exact bytes validated above. Keep the old directory until the swap succeeds.
  const parent = path.dirname(out)
  fs.mkdirSync(parent, { recursive: true })
  const stage = fs.mkdtempSync(path.join(parent, '.card-'))
  const next = path.join(stage, 'next')
  const previous = path.join(stage, 'previous')
  try {
    for (const [name, data] of card.files) {
      const file = path.join(next, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, data, { flag: 'wx' })
    }
    if (replace) fs.renameSync(out, previous)
    try {
      fs.renameSync(next, out)
    } catch (error) {
      if (replace) fs.renameSync(previous, out)
      throw error
    }
    if (replace) fs.rmSync(previous, { recursive: true })
  } finally {
    if (!fs.existsSync(previous)) fs.rmSync(stage, { recursive: true, force: true })
  }
  return card
}

if (process.argv[1] && path.relative(script, path.resolve(process.argv[1])) === '') {
  try {
    const args = process.argv.slice(2)
    const force = args.includes('--force')
    if (force) args.splice(args.indexOf('--force'), 1)
    check((!args.length && !force) || (args.length === 2 && args[0] === '--out' && !args[1].startsWith('--')),
      '用法：node scripts/build-card.mjs [--out <dir> [--force]]')
    const card = args.length ? exportCardDir(source, args[1], { force }) : validateCardDir(source)
    console.log(`${card.manifest.id} 校验通过，${card.files.size} 个文件，${card.bytes} 字节`)
    if (args.length) console.log(`已导出到 ${path.resolve(args[1])}`)
  } catch (error) {
    console.error(`卡片构建失败：${error.message}`)
    process.exitCode = 1
  }
}
