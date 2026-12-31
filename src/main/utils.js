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

function parseReply(text) {
  const core = text.split(/^##[ \t]*核心结论[ \t]*[：:]?[ \t]*\r?$/m)[1]
  const summary = core?.split(/^#{1,2}\s/m)[0].trim() || text.trim().split(/\r?\n\s*\r?\n/)[0]
  const stance = text.match(/^(?:##\s*)?立场[：:][ \t]*(.+)$/m)?.[1]
  return { summary: summary.slice(0, 600), stance: stance?.trim().slice(0, 100) || null }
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
