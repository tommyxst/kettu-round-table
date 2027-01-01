// Kettu Round Table — Custom View Controller (Native ES Module)
// Strictly adheres to docs/protocol.md and Kettu Custom View constraints:
// - Pure DOM construction via createElement / createElementNS + textContent (zero innerHTML)
// - In-memory view state, native <dialog> modals, selectable read-only copy boxes
// - Focus is only requested inside direct user click handlers

import { renderMarkdownInto, stripMarkdownPreview } from './markdown.js'

const bridge = typeof globalThis.kettu !== 'undefined' ? globalThis.kettu : null
const SVG_NS = 'http://www.w3.org/2000/svg'

// ===========================
// Templates & Copy Tables
// ===========================

const TEMPLATES = [
  {
    id: 'arch-review',
    title: '技术方案评审',
    tag: '严肃评审 · 盲答互评',
    desc: '各位先独立写下方案评估，亮牌后再匿名互相挑刺，最后整理共识与少数派意见。',
    mode: 'review',
    workspaceMode: 'none',
    maxRounds: 4,
    topicPlaceholder: '写清备选方案、当前业务背景、核心关注点，以及你最纠结的取舍…',
    personas: [
      '侧重架构简洁性、可维护性与落地成本',
      '侧重边界条件、异常恢复与隐藏风险',
      '侧重性能瓶颈、扩展性与替代思路',
      '侧重长期演进与团队上手难度',
    ],
  },
  {
    id: 'code-review',
    title: '代码变更挑刺',
    tag: '严肃评审 · 项目只读',
    desc: '绑定本地项目只读核对源码，专门排查逻辑漏洞、遗漏边界和回归风险。',
    mode: 'review',
    workspaceMode: 'existing',
    maxRounds: 4,
    topicPlaceholder: '说明本次改动的模块、文件范围或评审重点，席位会在所选项目内只读查证…',
    personas: [
      '重点排查边界漏洞、状态竞争与异常处理',
      '重点排查接口兼容、调用链影响与回归风险',
      '重点审视是否过度复杂、有无更直接的写法',
      '重点核对测试覆盖与真实运行路径缺口',
    ],
  },
  {
    id: 'free-discuss',
    title: '自由圆桌讨论',
    tag: '自由讨论 · 实时围观',
    desc: '并发回答、边写边看，适合头脑风暴、多角度问诊和随时 @ 某位席位深入追问。',
    mode: 'discussion',
    workspaceMode: 'none',
    maxRounds: 6,
    topicPlaceholder: '抛出你想探讨的问题、想法或遇到的卡点，各位席位会从不同角度展开讨论…',
    personas: [
      '给出务实、可直接执行的方案建议',
      '专门扮演反方，挑出盲点与反例',
      '从使用者体验与长期影响补充视角',
      '帮大家梳理取舍点，提炼清晰选项',
    ],
  },
]

const DOING_LABELS = {
  thinking: '思考中…',
  read: '读文件中…',
  search: '搜索代码中…',
  fetch: '查资料中…',
  writing: '正在输出…',
  execute: '执行检查中…',
  edit: '整理修改中…',
  compacting: '整理上下文中…',
  approval: '等待你确认',
  question: '等待你回复',
  working: '处理中…',
  waiting_background: '等待后台任务…',
  waiting_model: '等待模型响应…',
}

const STANCE_LABELS = {
  propose: '提出方案',
  support: '赞同',
  challenge: '提出质疑',
  revise: '修正观点',
  abstain: '暂不表态',
}

const ROUND_KIND_LABELS = {
  discuss: '自由讨论',
  blind_r1: '独立盲答（互相不可见）',
  cross_exam: '匿名互相挑刺',
}

const OUTCOME_LABELS = {
  completed: { text: '本轮完成', cls: 'pill-success' },
  revealed: { text: '已亮牌公开', cls: 'pill-success' },
  early_revealed: { text: '已提前亮牌', cls: 'pill-warning' },
  stopped: { text: '已停止', cls: 'pill-muted' },
}

const AGENT_STATE_META = {
  ready: { label: '已就绪', tone: 'success', hint: '' },
  needs_sign_in: { label: '待登录', tone: 'warning', hint: '当前尚未登录，请在 Kettu 设置中完成登录后使用，或切换其他已就绪 Agent。' },
  installing: { label: '安装中', tone: 'warning', hint: '当前正在安装，完成后刷新环境即可使用。' },
  not_installed: { label: '未安装', tone: 'muted', hint: '当前尚未安装，请在 Kettu 设置中安装后再启用，或切换其他已就绪 Agent。' },
  failed: { label: '异常', tone: 'danger', hint: '当前状态异常，请在 Kettu 设置中排查或切换其他已就绪 Agent。' },
}

const EFFORT_META = {
  off: { label: '关闭', desc: '关闭深度思考' },
  none: { label: '无', desc: '不做额外推理' },
  minimal: { label: '极低', desc: '最快响应，极简思考' },
  low: { label: '低', desc: '快速响应，轻量思考' },
  medium: { label: '中', desc: '速度与深度均衡' },
  high: { label: '高', desc: '深入分析，推荐默认' },
  xhigh: { label: '极高', desc: '更充分推理，适合难题' },
  max: { label: '最大', desc: '高预算深度推理' },
  ultra: { label: '极致', desc: '接近上限的深度推演' },
  persistent: { label: '持久', desc: '长时持续推理，适合攻坚' },
}

const PROVIDER_DISPLAY_NAMES = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  gemini: 'Gemini',
  codex: 'Codex',
  magpie: 'Magpie',
  deepseek: 'DeepSeek',
  xai: 'xAI',
  qwen: 'Qwen',
  moonshot: 'Moonshot',
  kimi: 'Kimi',
  zhipu: 'Zhipu',
  glm: 'GLM',
  minimax: 'MiniMax',
  mistral: 'Mistral',
  meta: 'Meta',
  openrouter: 'OpenRouter',
  copilot: 'Copilot',
  pi: 'Pi',
}

// ===========================
// Pure DOM SVG Icon System (zero innerHTML)
// ===========================

function svgNode(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, val] of Object.entries(attrs)) {
    if (val !== undefined && val !== null) node.setAttribute(key, String(val))
  }
  return node
}

function normalizeAgentKind(agentId, harness = null) {
  for (const candidate of [harness, agentId]) {
    const raw = String(candidate || '').trim().toLowerCase()
    if (!raw) continue
    if (raw === 'antigravity' || raw.includes('antigravity') || raw.includes('gemini')) return 'antigravity'
    if (raw === 'codex' || raw.includes('codex') || raw.includes('openai')) return 'codex'
    if (raw === 'pi' || raw.startsWith('pi-') || raw.startsWith('pi_') || raw.startsWith('pi~')) return 'pi'
    if (raw === 'claude-code' || raw.includes('claude') || raw.includes('anthropic')) return 'claude-code'
    if (raw === 'copilot' || raw.includes('copilot')) return 'copilot'
  }
  return 'unknown'
}

function createAgentIcon(agentId, size = 16, harness = null) {
  const resolvedHarness = harness ?? getAgentInfo(agentId)?.harness ?? null
  const kind = normalizeAgentKind(agentId, resolvedHarness)
  const svg = svgNode('svg', {
    width: size,
    height: size,
    viewBox: '0 0 20 20',
    fill: 'none',
    'aria-hidden': 'true',
    class: 'agent-svg-icon',
    'data-agent': kind,
  })

  if (kind === 'antigravity') {
    // Sleek geometric flying-wing "A" echoing Kettu's sidebar mark
    svg.append(
      svgNode('path', {
        d: 'M4.2 15.8L9.35 4.3C9.62 3.7 10.38 3.7 10.65 4.3L15.8 15.8',
        stroke: 'currentColor',
        'stroke-width': '1.85',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
      svgNode('path', {
        d: 'M6.8 12.35C8.55 11.2 11.45 11.2 13.2 12.35',
        stroke: 'currentColor',
        'stroke-width': '1.7',
        'stroke-linecap': 'round',
      }),
      svgNode('circle', {
        cx: '10',
        cy: '8.4',
        r: '1.15',
        fill: 'currentColor',
        opacity: '0.5',
      }),
    )
    return svg
  }

  if (kind === 'codex') {
    // Crisp 6-petal interwoven knot / node ring echoing Codex mark
    const g = svgNode('g', {
      stroke: 'currentColor',
      'stroke-width': '1.45',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
    for (let i = 0; i < 6; i += 1) {
      const petal = svgNode('path', {
        d: 'M10 3.1C12.3 3.1 13.7 4.7 13.45 6.85L12.1 9.05',
        transform: `rotate(${i * 60} 10 10)`,
      })
      g.append(petal)
    }
    svg.append(
      g,
      svgNode('circle', {
        cx: '10',
        cy: '10',
        r: '2.1',
        stroke: 'currentColor',
        'stroke-width': '1.25',
        opacity: '0.55',
      }),
    )
    return svg
  }

  if (kind === 'pi') {
    // Clean geometric π emblem with balanced crossbar and gentle right hook
    svg.append(
      svgNode('path', {
        d: 'M3.8 6.5C6.8 5.2 13.1 5.2 16.3 6.2',
        stroke: 'currentColor',
        'stroke-width': '1.85',
        'stroke-linecap': 'round',
      }),
      svgNode('path', {
        d: 'M7.7 6.0L7.1 15.2',
        stroke: 'currentColor',
        'stroke-width': '1.85',
        'stroke-linecap': 'round',
      }),
      svgNode('path', {
        d: 'M12.5 5.9L12.2 13.2C12.15 14.7 13.05 15.5 14.3 15.4C15.1 15.35 15.75 14.9 16.1 14.3',
        stroke: 'currentColor',
        'stroke-width': '1.85',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
    )
    return svg
  }

  if (kind === 'claude-code') {
    // Refined 8-ray starburst mark
    const g = svgNode('g', {
      stroke: 'currentColor',
      'stroke-linecap': 'round',
    })
    const rays = [
      [10, 2.8, 10, 7.1, 1.85],
      [10, 12.9, 10, 17.2, 1.85],
      [2.8, 10, 7.1, 10, 1.85],
      [12.9, 10, 17.2, 10, 1.85],
      [4.95, 4.95, 7.95, 7.95, 1.55],
      [12.05, 12.05, 15.05, 15.05, 1.55],
      [15.05, 4.95, 12.05, 7.95, 1.55],
      [7.95, 12.05, 4.95, 15.05, 1.55],
    ]
    for (const [x1, y1, x2, y2, sw] of rays) {
      g.append(svgNode('line', { x1, y1, x2, y2, 'stroke-width': sw }))
    }
    svg.append(
      g,
      svgNode('circle', {
        cx: '10',
        cy: '10',
        r: '1.5',
        fill: 'currentColor',
      }),
    )
    return svg
  }

  if (kind === 'copilot') {
    // Crisp visor / terminal twin-node icon
    svg.append(
      svgNode('rect', {
        x: '3.2',
        y: '5.2',
        width: '13.6',
        height: '9.6',
        rx: '3.4',
        stroke: 'currentColor',
        'stroke-width': '1.65',
      }),
      svgNode('circle', { cx: '7.6', cy: '10', r: '1.35', fill: 'currentColor' }),
      svgNode('circle', { cx: '12.4', cy: '10', r: '1.35', fill: 'currentColor' }),
      svgNode('path', {
        d: 'M7.5 3.3H12.5',
        stroke: 'currentColor',
        'stroke-width': '1.5',
        'stroke-linecap': 'round',
        opacity: '0.65',
      }),
    )
    return svg
  }

  // Fallback terminal + four-point star badge for unknown agents
  svg.append(
    svgNode('rect', {
      x: '3',
      y: '3.5',
      width: '14',
      height: '13',
      rx: '3.2',
      stroke: 'currentColor',
      'stroke-width': '1.55',
      opacity: '0.72',
    }),
    svgNode('path', {
      d: 'M10 6.2L10.95 9.05L13.8 10L10.95 10.95L10 13.8L9.05 10.95L6.2 10L9.05 9.05Z',
      fill: 'currentColor',
    }),
  )
  return svg
}

function createUiIcon(name, size = 14) {
  const svg = svgNode('svg', {
    width: size,
    height: size,
    viewBox: '0 0 20 20',
    fill: 'none',
    'aria-hidden': 'true',
    class: 'ui-svg-icon',
  })

  switch (name) {
    case 'roundtable':
      svg.append(
        svgNode('circle', { cx: '10', cy: '10', r: '4.2', stroke: 'currentColor', 'stroke-width': '1.7' }),
        svgNode('circle', { cx: '10', cy: '3.1', r: '1.55', fill: 'currentColor' }),
        svgNode('circle', { cx: '4.1', cy: '13.6', r: '1.55', fill: 'currentColor' }),
        svgNode('circle', { cx: '15.9', cy: '13.6', r: '1.55', fill: 'currentColor' }),
      )
      break
    case 'plus':
      svg.append(
        svgNode('path', {
          d: 'M10 4.5V15.5M4.5 10H15.5',
          stroke: 'currentColor',
          'stroke-width': '1.85',
          'stroke-linecap': 'round',
        }),
      )
      break
    case 'check':
      svg.append(
        svgNode('path', {
          d: 'M4.8 10.4L8.3 13.9L15.4 6.4',
          stroke: 'currentColor',
          'stroke-width': '2',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        }),
      )
      break
    case 'chevron-right':
      svg.append(
        svgNode('path', {
          d: 'M7.5 5.2L12.5 10L7.5 14.8',
          stroke: 'currentColor',
          'stroke-width': '1.8',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        }),
      )
      break
    case 'chevron-down':
      svg.append(
        svgNode('path', {
          d: 'M5.2 7.6L10 12.4L14.8 7.6',
          stroke: 'currentColor',
          'stroke-width': '1.8',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        }),
      )
      break
    case 'search':
      svg.append(
        svgNode('circle', { cx: '9', cy: '9', r: '5.1', stroke: 'currentColor', 'stroke-width': '1.7' }),
        svgNode('path', {
          d: 'M13 13L16.5 16.5',
          stroke: 'currentColor',
          'stroke-width': '1.8',
          'stroke-linecap': 'round',
        }),
      )
      break
    case 'send':
      svg.append(
        svgNode('path', {
          d: 'M10 15.6V4.8M5.4 9.2L10 4.6L14.6 9.2',
          stroke: 'currentColor',
          'stroke-width': '1.95',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        }),
      )
      break
    case 'close':
      svg.append(
        svgNode('path', {
          d: 'M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5',
          stroke: 'currentColor',
          'stroke-width': '1.8',
          'stroke-linecap': 'round',
        }),
      )
      break
    case 'sparkle':
      svg.append(
        svgNode('path', {
          d: 'M10 2.8L11.75 8.25L17.2 10L11.75 11.75L10 17.2L8.25 11.75L2.8 10L8.25 8.25Z',
          stroke: 'currentColor',
          'stroke-width': '1.55',
          'stroke-linejoin': 'round',
        }),
      )
      break
    case 'eye-off':
      svg.append(
        svgNode('path', {
          d: 'M3.2 10C4.8 7 7.2 5.6 10 5.6C12.8 5.6 15.2 7 16.8 10C15.2 13 12.8 14.4 10 14.4C7.2 14.4 4.8 13 3.2 10Z',
          stroke: 'currentColor',
          'stroke-width': '1.55',
          'stroke-linejoin': 'round',
        }),
        svgNode('path', {
          d: 'M4.2 15.8L15.8 4.2',
          stroke: 'currentColor',
          'stroke-width': '1.65',
          'stroke-linecap': 'round',
        }),
      )
      break
    default:
      break
  }

  return svg
}

function getAgentStateMeta(agentState) {
  const key = String(agentState || '').trim().toLowerCase()
  if (!key || key === 'ready') return AGENT_STATE_META.ready
  return AGENT_STATE_META[key] || {
    label: String(agentState),
    tone: 'muted',
    hint: `当前状态为「${agentState}」，请在 Kettu 设置中检查或切换其他已就绪 Agent。`,
  }
}

function getAgentHarnessLabel(agentObj) {
  const raw = String(agentObj?.harnessName || agentObj?.harness || '').trim()
  if (!raw) return ''
  const name = String(agentObj?.name || '').trim()
  const id = String(agentObj?.id || '').trim()
  if (raw.toLowerCase() === name.toLowerCase() || raw.toLowerCase() === id.toLowerCase()) return ''
  return raw
}

function formatEffortLabel(effort) {
  const key = String(effort || '').trim().toLowerCase()
  return EFFORT_META[key]?.label || effort || '默认'
}

function formatEffortDesc(effort) {
  const key = String(effort || '').trim().toLowerCase()
  return EFFORT_META[key]?.desc || ''
}

function computeEffortLevel(effort, efforts = []) {
  const key = String(effort || '').trim().toLowerCase()
  if (!key || key === 'off' || key === 'none') return 0
  const ranked = (Array.isArray(efforts) ? efforts : []).filter((e) => {
    const k = String(e || '').trim().toLowerCase()
    return k && k !== 'off' && k !== 'none'
  })
  const idx = ranked.indexOf(effort)
  if (idx < 0) return 2
  if (ranked.length <= 1) return 3
  return Math.max(1, Math.min(4, Math.ceil(((idx + 1) / ranked.length) * 4)))
}

function createEffortIcon(effort, efforts = [], size = 14) {
  const level = computeEffortLevel(effort, efforts)
  const svg = svgNode('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': 'true',
    class: 'ui-svg-icon effort-meter-icon',
    'data-level': String(level),
  })
  const bars = [
    [1.8, 10.6, 2.3, 3.6],
    [5.2, 8.2, 2.3, 6.0],
    [8.6, 5.5, 2.3, 8.7],
    [12.0, 2.8, 2.3, 11.4],
  ]
  bars.forEach(([x, y, width, height], idx) => {
    svg.append(
      svgNode('rect', {
        x,
        y,
        width,
        height,
        rx: '1.1',
        fill: 'currentColor',
        opacity: idx < level ? '1' : '0.24',
      }),
    )
  })
  return svg
}

function buildAgentPickerOptions(agents) {
  const list = Array.isArray(agents) ? agents : []
  const ready = list.filter((a) => !a.state || a.state === 'ready')
  const unavailable = list.filter((a) => a.state && a.state !== 'ready')
  const hasBothGroups = ready.length > 0 && unavailable.length > 0

  const toOption = (a, group) => {
    const isReady = !a.state || a.state === 'ready'
    const stateMeta = getAgentStateMeta(a.state)
    const harnessLabel = getAgentHarnessLabel(a)
    const subParts = []
    if (harnessLabel) subParts.push(`Harness: ${harnessLabel}`)
    if (a.id && a.id.toLowerCase() !== String(a.name || '').toLowerCase()) subParts.push(a.id)
    if (isReady && Array.isArray(a.models) && a.models.length > 0) subParts.push(`${a.models.length} 个模型`)
    if (!isReady && subParts.length === 0 && a.id) subParts.push(a.id)

    return {
      value: a.id,
      label: a.name || a.id,
      sub: subParts.join(' · '),
      subPlain: true,
      badge: !isReady ? stateMeta.label : a.isDefault ? '默认' : '',
      badgeTone: !isReady ? stateMeta.tone : 'muted',
      dimmed: !isReady,
      group,
      renderIcon: () => createAgentIcon(a.id, 15, a.harness),
      searchText: `${a.name || ''} ${a.id || ''} ${a.harness || ''} ${a.harnessName || ''} ${stateMeta.label} ${a.state || ''}`.toLowerCase(),
    }
  }

  return [
    ...ready.map((a) => toOption(a, hasBothGroups ? '已就绪' : '本机已接入 Agent / Harness')),
    ...unavailable.map((a) => toOption(a, hasBothGroups ? '暂不可用（需在 Kettu 中配置）' : '本机已接入 Agent / Harness')),
  ]
}

function formatProviderName(rawProvider) {
  const key = String(rawProvider || '').trim().toLowerCase()
  if (!key) return ''
  if (PROVIDER_DISPLAY_NAMES[key]) return PROVIDER_DISPLAY_NAMES[key]
  return key.charAt(0).toUpperCase() + key.slice(1)
}

function parseModelMeta(modelObj) {
  const id = String(modelObj?.id || '')
  const rawLabel = String(modelObj?.label || id)
  let provider = ''
  let displayName = rawLabel

  const slashIdx = id.indexOf('/')
  if (slashIdx > 0 && slashIdx < id.length - 1) {
    provider = formatProviderName(id.slice(0, slashIdx))
    const labelSlash = rawLabel.indexOf('/')
    displayName = labelSlash > 0 ? rawLabel.slice(labelSlash + 1) : rawLabel
  }

  const efforts = Array.isArray(modelObj?.efforts) ? modelObj.efforts : []
  return {
    id,
    rawLabel,
    displayName,
    provider,
    efforts,
    effortCount: efforts.length,
    searchText: `${id} ${rawLabel} ${displayName} ${provider}`.toLowerCase(),
  }
}

function inferModelFamily(meta) {
  const lower = meta.displayName.toLowerCase()
  if (lower.startsWith('gpt-') || lower.startsWith('chatgpt')) return 'GPT 系列'
  if (/^o\d/.test(lower)) return 'O 推理系列'
  if (lower.includes('claude')) return 'Claude 系列'
  if (lower.includes('gemini') || lower.includes('neon') || lower.includes('helium') || lower.includes('carbon') || lower.includes('hydrogen')) {
    return 'Gemini 系列'
  }
  if (lower.includes('deepseek')) return 'DeepSeek 系列'
  if (lower.includes('qwen')) return 'Qwen 系列'
  if (lower.includes('kimi') || lower.includes('moonshot')) return 'Kimi / Moonshot'
  if (lower.includes('glm')) return 'GLM 系列'
  if (lower.includes('minimax')) return 'MiniMax'
  if (lower.includes('grok')) return 'Grok 系列'
  return '其他模型'
}

function buildGroupedModelOptions(models, agentName) {
  const metas = models.map(parseModelMeta)
  const hasExplicitProviders = metas.some((m) => Boolean(m.provider))

  if (!hasExplicitProviders && metas.length <= 8) {
    return metas.map((m) => ({
      value: m.id,
      label: m.displayName,
      sub: m.id !== m.displayName ? m.id : '',
      badge: m.effortCount > 0 ? `${m.effortCount} 档` : '',
      group: '推荐 / 可用模型',
      searchText: m.searchText,
    }))
  }

  const defaultProviderTitle = agentName ? `推荐 / 默认（${agentName}）` : '推荐 / 默认'

  if (hasExplicitProviders) {
    const nativeCount = metas.filter((m) => !m.provider).length
    return metas.map((m, idx) => {
      let group = m.provider || defaultProviderTitle
      if (nativeCount === 0 && idx < 3) {
        group = '推荐 / 默认'
      }
      return {
        value: m.id,
        label: m.displayName,
        sub: m.provider ? m.id : m.id !== m.displayName ? m.id : '',
        badge: m.effortCount > 0 ? `${m.effortCount} 档` : '',
        group,
        searchText: m.searchText,
      }
    })
  }

  return metas.map((m, idx) => ({
    value: m.id,
    label: m.displayName,
    sub: m.id !== m.displayName ? m.id : '',
    badge: m.effortCount > 0 ? `${m.effortCount} 档` : '',
    group: idx < 3 ? '推荐 / 默认' : inferModelFamily(m),
    searchText: m.searchText,
  }))
}

// ===========================
// In-Memory State
// ===========================

const state = {
  catalog: {
    agents: [],
    projects: [],
    roles: [],
    limits: null,
  },
  index: {
    activeRoomId: null,
    rooms: [],
  },
  room: null,
  rounds: [],
  openedParamRoom: false,

  // Body cache & live streaming buffers (memory only)
  bodyCache: new Map(), // bodyId -> { text, summary?, stance? }
  loadingBodyIds: new Set(),
  streamBuffers: new Map(), // streamKey -> string
  expandedBodies: new Set(), // key -> true
  synthesisCopyOpen: new Set(), // roundNo -> boolean

  // UI local view toggles
  rightOpen: true,
  leftDrawerOpen: false,
  rightDrawerOpen: false,
  archivedExpanded: false,
  briefExpanded: false,
  briefEditing: false,

  // Composer state
  roomDrafts: new Map(), // roomId -> { text, blind, targetSeatIds, targetSelectionInvalidated }
  selectedTargetSeatIds: new Set(),
  targetSelectionInvalidated: false,
  pendingConflictDraft: null, // { text, targetSeatIds, blind }
  queuedPrompt: null, // { roomId, text, targetSeatIds, blind }
  inFlightQueued: null, // { prompt, prevRoundNo }
  inFlightDirect: null, // { roomId, text, prevRoundNo }

  // Modal state
  activeTemplateId: 'arch-review',
  workspaceRequest: null,
  createProjectKey: '',
  createProjectInitialized: false,
  createProjectInvalidated: false,
  createSeats: [],
  createEvidence: [],
  briefEditEvidence: [],
  synthTargetRoomId: null,
  synthTargetRoundNo: null,
  archiveTargetRoomId: null,
  confirmAction: null,

  // Streaming rAF coalescing
  pendingStreamKeys: new Set(),
  streamRafId: null,
}

// Active custom popover state (lives inside <dialog id="dialog-create"> Top Layer)
let activePopover = null

// ===========================
// DOM References
// ===========================

const el = {
  app: document.getElementById('app'),
  backdrop: document.getElementById('drawer-backdrop'),
  brandIconSlot: document.getElementById('brand-icon-slot'),
  btnNewRoomIcon: document.getElementById('btn-new-room-icon'),
  roomList: document.getElementById('room-list'),
  limitsSummary: document.getElementById('limits-summary'),
  btnNewRoom: document.getElementById('btn-new-room'),
  btnRefreshCatalog: document.getElementById('btn-refresh-catalog'),

  welcomeView: document.getElementById('welcome-view'),
  welcomeTemplates: document.getElementById('welcome-templates'),
  welcomeAgentsHint: document.getElementById('welcome-agents-hint'),
  btnWelcomeCreate: document.getElementById('btn-welcome-create'),
  btnWelcomeMenu: document.getElementById('btn-welcome-menu'),

  roomView: document.getElementById('room-view'),
  roomTitle: document.getElementById('room-title'),
  roomArchivedPill: document.getElementById('room-archived-pill'),
  roomMeta: document.getElementById('room-meta'),
  btnToggleLeft: document.getElementById('btn-toggle-left'),
  btnStopRoundTop: document.getElementById('btn-stop-round-top'),
  btnArchiveRoom: document.getElementById('btn-archive-room'),
  btnDeleteRoom: document.getElementById('btn-delete-room'),
  btnToggleRight: document.getElementById('btn-toggle-right'),
  rightToggleLabel: document.getElementById('right-toggle-label'),
  rightToggleDot: document.getElementById('right-toggle-dot'),
  btnCloseRight: document.getElementById('btn-close-right'),
  inspectorBody: document.getElementById('inspector-body'),

  briefSection: document.getElementById('brief-section'),
  btnBriefToggle: document.getElementById('btn-brief-toggle'),
  briefChevron: document.getElementById('brief-chevron'),
  briefVersionBadge: document.getElementById('brief-version-badge'),
  briefTopicPreview: document.getElementById('brief-topic-preview'),
  briefEvidenceCount: document.getElementById('brief-evidence-count'),
  btnBriefEdit: document.getElementById('btn-brief-edit'),
  briefReadBody: document.getElementById('brief-read-body'),
  briefEditForm: document.getElementById('brief-edit-form'),
  briefEditTopic: document.getElementById('brief-edit-topic'),
  briefEditGoals: document.getElementById('brief-edit-goals'),
  briefEditConstraints: document.getElementById('brief-edit-constraints'),
  briefEditEvidenceList: document.getElementById('brief-edit-evidence-list'),
  btnBriefAddEvidence: document.getElementById('btn-brief-add-evidence'),
  btnBriefCancel: document.getElementById('btn-brief-cancel'),

  timeline: document.getElementById('timeline'),
  timelineInner: document.getElementById('timeline-inner'),

  composerDock: document.getElementById('composer-dock'),
  stageActions: document.getElementById('stage-actions'),
  interruptBar: document.getElementById('interrupt-bar'),
  interruptBarTitle: document.getElementById('interrupt-bar-title'),
  interruptBarPreview: document.getElementById('interrupt-bar-preview'),
  btnQueueAfter: document.getElementById('btn-queue-after'),
  btnInterruptNow: document.getElementById('btn-interrupt-now'),
  btnInterruptCancel: document.getElementById('btn-interrupt-cancel'),
  queuedBar: document.getElementById('queued-bar'),
  queuedBarPreview: document.getElementById('queued-bar-preview'),
  btnQueuedSendNow: document.getElementById('btn-queued-send-now'),
  btnQueuedCancel: document.getElementById('btn-queued-cancel'),
  targetBar: document.getElementById('target-bar'),
  targetPills: document.getElementById('target-pills'),
  mentionHint: document.getElementById('mention-hint'),
  composerWrap: document.getElementById('composer-wrap'),
  composerInput: document.getElementById('composer-input'),
  blindToggleWrap: document.getElementById('blind-toggle-wrap'),
  blindPillIcon: document.getElementById('blind-pill-icon'),
  composerBlindToggle: document.getElementById('composer-blind-toggle'),
  btnSend: document.getElementById('btn-send'),
  btnSendIcon: document.getElementById('btn-send-icon'),

  toastStack: document.getElementById('toast-stack'),

  // Dialogs
  dialogCreate: document.getElementById('dialog-create'),
  createForm: document.getElementById('create-form'),
  createDialogBody: document.getElementById('create-dialog-body'),
  createPopoverHost: document.getElementById('create-popover-host'),
  createTemplatePills: document.getElementById('create-template-pills'),
  createTitle: document.getElementById('create-title'),
  createProjectWrap: document.getElementById('create-project-wrap'),
  createProjectPicker: document.getElementById('create-project-picker'),
  createProjectHint: document.getElementById('create-project-hint'),
  workspaceSetup: document.getElementById('workspace-setup'),
  workspaceConfigured: document.getElementById('workspace-configured'),
  workspaceName: document.getElementById('workspace-name'),
  workspaceLocation: document.getElementById('workspace-location'),
  workspacePending: document.getElementById('workspace-pending'),
  workspaceStatus: document.getElementById('workspace-status'),
  workspaceCancel: document.getElementById('workspace-cancel'),
  workspaceRetry: document.getElementById('workspace-retry'),
  workspaceNone: document.getElementById('workspace-none'),
  workspaceEdit: document.getElementById('workspace-edit'),
  createFooter: document.getElementById('create-footer'),
  createTopic: document.getElementById('create-topic'),
  createBriefExtra: document.getElementById('create-brief-extra'),
  createGoals: document.getElementById('create-goals'),
  createConstraints: document.getElementById('create-constraints'),
  createEvidenceList: document.getElementById('create-evidence-list'),
  btnCreateAddEvidence: document.getElementById('btn-create-add-evidence'),
  createSeatsLimitHint: document.getElementById('create-seats-limit-hint'),
  createSeatsList: document.getElementById('create-seats-list'),
  btnAddSeat: document.getElementById('btn-add-seat'),
  createFormError: document.getElementById('create-form-error'),
  btnCreateClose: document.getElementById('btn-create-close'),
  btnCreateCancel: document.getElementById('btn-create-cancel'),
  btnCreateOnly: document.getElementById('btn-create-only'),
  btnCreateStart: document.getElementById('btn-create-start'),

  dialogSynth: document.getElementById('dialog-synthesize'),
  synthForm: document.getElementById('synth-form'),
  dialogSynthSub: document.getElementById('dialog-synth-sub'),
  synthSeatList: document.getElementById('synth-seat-list'),
  synthError: document.getElementById('synth-error'),
  btnSynthClose: document.getElementById('btn-synth-close'),
  btnSynthCancel: document.getElementById('btn-synth-cancel'),
  btnSynthSubmit: document.getElementById('btn-synth-submit'),

  dialogArchive: document.getElementById('dialog-archive'),
  archiveForm: document.getElementById('archive-form'),
  archiveDesc: document.getElementById('archive-desc'),
  archiveSessionsCheck: document.getElementById('archive-sessions-check'),
  btnArchiveClose: document.getElementById('btn-archive-close'),
  btnArchiveCancel: document.getElementById('btn-archive-cancel'),

  dialogConfirm: document.getElementById('dialog-confirm'),
  confirmForm: document.getElementById('confirm-form'),
  dialogConfirmTitle: document.getElementById('dialog-confirm-title'),
  confirmMessage: document.getElementById('confirm-message'),
  btnConfirmClose: document.getElementById('btn-confirm-close'),
  btnConfirmCancel: document.getElementById('btn-confirm-cancel'),
  btnConfirmOk: document.getElementById('btn-confirm-ok'),
}

// ===========================
// Bridge & Utilities
// ===========================

function send(message) {
  if (bridge && typeof bridge.postMessage === 'function') {
    bridge.postMessage(message)
  }
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function makeCheckBadge() {
  const badge = makeEl('span', 'choice-check-badge')
  badge.setAttribute('aria-hidden', 'true')
  badge.append(createUiIcon('check', 11))
  return badge
}

function streamKey(roomId, roundNo, seatId, execId) {
  return execId ? `${roomId}:${roundNo}:exec:${execId}` : `${roomId}:${roundNo}:seat:${seatId}`
}

function isNarrowDesktop() {
  return window.innerWidth <= 1120
}

function isMobileWidth() {
  return window.innerWidth <= 820
}

function syncLayoutAttrs() {
  el.app.dataset.rightOpen = String(state.rightOpen)
  el.app.dataset.leftDrawer = String(state.leftDrawerOpen)
  el.app.dataset.rightDrawer = String(state.rightDrawerOpen)
  const anyDrawer = (isMobileWidth() && state.leftDrawerOpen) || (isNarrowDesktop() && state.rightDrawerOpen)
  el.backdrop.hidden = !anyDrawer
  el.btnToggleRight.setAttribute(
    'aria-expanded',
    String(isNarrowDesktop() ? state.rightDrawerOpen : state.rightOpen),
  )
}

function closeAllDrawers() {
  state.leftDrawerOpen = false
  state.rightDrawerOpen = false
  syncLayoutAttrs()
}

function isNearBottom(scroller) {
  if (!scroller) return true
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 84
}

function scrollTimelineToBottom() {
  requestAnimationFrame(() => {
    el.timeline.scrollTop = el.timeline.scrollHeight
  })
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}m ${s}s`
}

function formatTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

function formatRelativeTime(ts) {
  if (!ts) return ''
  const diff = Date.now() - ts
  if (diff < 60000) return '刚刚'
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function formatUsageReference(totals) {
  if (!totals) return ''
  const inT = Number(totals.inputTokens || 0)
  const outT = Number(totals.outputTokens || 0)
  const sum = inT + outT
  if (sum <= 0 && totals.estUsd == null) return ''
  const parts = []
  if (sum > 0) parts.push(`约 ${formatTokens(sum)} tokens`)
  if (typeof totals.estUsd === 'number' && Number.isFinite(totals.estUsd)) {
    parts.push(`$${totals.estUsd.toFixed(totals.estUsd < 0.01 ? 4 : 2)}`)
  }
  const label = parts.join(' · ')
  return totals.partialCost ? `${label}（参考）` : label
}

function getSeatConfig(room, seatId) {
  if (!room || !Array.isArray(room.seats)) return null
  return room.seats.find((s) => s.seatId === seatId) || null
}

function getAgentInfo(agentId) {
  return (state.catalog.agents || []).find((a) => a.id === agentId) || null
}

function isSeatBusyStatus(sessionStatus) {
  return (
    sessionStatus === 'busy' ||
    sessionStatus === 'running' ||
    sessionStatus === 'waiting_user' ||
    sessionStatus === 'awaiting_permission' ||
    sessionStatus === 'stopping'
  )
}

function isReplyDoneStatus(replyStatus) {
  return replyStatus === 'replied' || replyStatus === 'submitted' || replyStatus === 'done'
}

function normalizeSynthesis(rawSyn, room) {
  if (!rawSyn || typeof rawSyn !== 'object') return null
  const chairSeatId = rawSyn.chairSeatId || rawSyn.seatId || null
  const seatCfg = chairSeatId ? getSeatConfig(room, chairSeatId) : null
  const status = rawSyn.sessionStatus || rawSyn.status || rawSyn.replyStatus || 'pending'
  const replyStatus = rawSyn.replyStatus || rawSyn.status || null
  const isBusy =
    replyStatus === 'pending' ||
    status === 'busy' ||
    status === 'running' ||
    status === 'pending' ||
    status === 'waiting_user' ||
    status === 'awaiting_permission' ||
    status === 'stopping'
  const isDone =
    !isBusy &&
    (isReplyDoneStatus(replyStatus) ||
      status === 'completed' ||
      status === 'done' ||
      Boolean(rawSyn.bodyId || rawSyn.text || rawSyn.body || rawSyn.markdown || rawSyn.bodyPreview))

  return {
    execId: rawSyn.execId || null,
    chairSeatId,
    chairLabel: rawSyn.chairLabel || rawSyn.displayLabel || seatCfg?.label || '总结主持',
    chairAgent: seatCfg?.agent || null,
    sessionStatus: status,
    replyStatus,
    doing: rawSyn.doing || null,
    waiting: rawSyn.waiting || 0,
    bodyId: rawSyn.bodyId || null,
    inlineText: rawSyn.text || rawSyn.body || rawSyn.markdown || rawSyn.bodyPreview || rawSyn.summary || '',
    bodyChars: rawSyn.bodyChars || 0,
    error: rawSyn.error || null,
    durationMs: rawSyn.durationMs ?? null,
    isBusy,
    isDone,
  }
}

function isMainRoundRunning(round) {
  if (!round || round.settledOutcome) return false
  if (Array.isArray(round.seats)) {
    return round.seats.some((s) => isSeatBusyStatus(s.sessionStatus) || s.replyStatus === 'pending')
  }
  return false
}

function getPendingExecTask(round) {
  if (!round) return null
  const syn = normalizeSynthesis(round.synthesis, state.room)
  if (syn && syn.isBusy) return { kind: 'synthesis', execId: syn.execId, seatId: syn.chairSeatId }
  const retrySeat = (round.seats || []).find(
    (s) => s.execId && (isSeatBusyStatus(s.sessionStatus) || s.replyStatus === 'pending'),
  )
  if (retrySeat) return { kind: 'retry', execId: retrySeat.execId, seatId: retrySeat.seatId }
  return null
}

function isRoundRunning(round) {
  if (!round) return false
  if (isMainRoundRunning(round)) return true
  return Boolean(getPendingExecTask(round))
}

function isRoomAnyRunning(rounds) {
  if (!Array.isArray(rounds) || rounds.length === 0) return false
  return rounds.some((r) => isRoundRunning(r))
}

function hasUnsettledStop(rounds) {
  if (!Array.isArray(rounds) || rounds.length === 0) return false
  return rounds.some((r) => {
    const seats = Array.isArray(r.seats) ? r.seats : []
    if (seats.some((s) => s.sessionStatus === 'stopping' || s.sessionStatus === 'stop_unknown')) return true
    const synStatus = r.synthesis?.sessionStatus
    return synStatus === 'stopping' || synStatus === 'stop_unknown'
  })
}

function getLatestRound() {
  if (!Array.isArray(state.rounds) || state.rounds.length === 0) return null
  return state.rounds[state.rounds.length - 1]
}

function getRunningRound() {
  if (!Array.isArray(state.rounds)) return null
  for (let i = state.rounds.length - 1; i >= 0; i -= 1) {
    if (isRoundRunning(state.rounds[i])) return state.rounds[i]
  }
  return null
}

function getOtherActiveRoom() {
  const activeId = state.index.activeRoomId
  if (!activeId || (state.room && activeId === state.room.id)) return null
  return (state.index.rooms || []).find((r) => r.id === activeId) || { id: activeId, title: '进行中的圆桌' }
}

function getSeatLatestState(seatId) {
  for (let i = state.rounds.length - 1; i >= 0; i -= 1) {
    const round = state.rounds[i]
    const syn = normalizeSynthesis(round.synthesis, state.room)
    if (syn && syn.chairSeatId === seatId && syn.isBusy) {
      return {
        sessionStatus: syn.sessionStatus,
        doing: syn.doing || 'writing',
        waiting: syn.waiting || 0,
        note: '整理总结中',
      }
    }
    const found = (round.seats || []).find((s) => s.seatId === seatId)
    if (found) return found
  }
  return null
}

function seatActivityLabel(seatState) {
  if (!seatState) return { text: '空闲', dot: 'muted' }
  const st = seatState.sessionStatus
  if (st === 'waiting_user' || st === 'awaiting_permission' || seatState.waiting > 0) {
    return { text: '等待你确认', dot: 'attention', needsFocus: true }
  }
  if (st === 'stopping') return { text: '正在停止…', dot: 'warning' }
  if (st === 'stop_unknown') return { text: '停止状态待确认', dot: 'warning', needsFocus: true }
  if (st === 'busy' || st === 'running') {
    const doingText = seatState.note || DOING_LABELS[seatState.doing] || '思考中…'
    return { text: doingText, dot: 'running' }
  }
  if (isReplyDoneStatus(seatState.replyStatus)) {
    if (seatState.visibility === 'hidden') {
      return { text: '已回答，等待亮牌', dot: 'success' }
    }
    return { text: '已回答', dot: 'success' }
  }
  if (seatState.replyStatus === 'failed') return { text: '回答失败', dot: 'danger' }
  if (seatState.replyStatus === 'cancelled') return { text: '已取消', dot: 'muted' }
  if (seatState.replyStatus === 'missing') return { text: '未返回回答', dot: 'warning' }
  return { text: '空闲', dot: 'muted' }
}

function requestBodyIfNeeded(bodyId) {
  if (!bodyId) return
  if (state.bodyCache.has(bodyId) || state.loadingBodyIds.has(bodyId)) return
  state.loadingBodyIds.add(bodyId)
  send({ type: 'body:load', bodyId })
}

function showToast(tone, text) {
  if (!text) return
  const validTone = ['info', 'success', 'warning', 'danger'].includes(tone) ? tone : 'info'
  const card = makeEl('div', 'toast')
  card.dataset.tone = validTone

  const body = makeEl('div', 'toast-body')
  body.append(makeEl('span', 'toast-dot'), makeEl('span', '', text))

  const closeBtn = makeEl('button', 'toast-close')
  closeBtn.type = 'button'
  closeBtn.setAttribute('aria-label', '关闭提示')
  closeBtn.append(createUiIcon('close', 13))
  closeBtn.addEventListener('click', () => card.remove())

  card.append(body, closeBtn)
  el.toastStack.append(card)

  const ttl = validTone === 'danger' || validTone === 'warning' ? 6500 : 4000
  setTimeout(() => {
    if (card.isConnected) card.remove()
  }, ttl)
}

// ===========================
// Custom Searchable Popover Engine (Top-Layer Safe inside <dialog>)
// ===========================

function closeActivePopover(restoreFocus = false) {
  if (!activePopover) return
  const prev = activePopover
  activePopover = null

  if (prev.triggerEl && prev.triggerEl.isConnected) {
    prev.triggerEl.setAttribute('aria-expanded', 'false')
  }
  if (prev.cleanup) prev.cleanup()
  el.createPopoverHost.replaceChildren()
  el.createPopoverHost.hidden = true

  if (restoreFocus && prev.triggerEl && prev.triggerEl.isConnected) {
    prev.triggerEl.focus()
  }
}

function positionPopoverPanel(triggerEl, panelEl, minWidth = 280, align = 'left') {
  if (!triggerEl || !triggerEl.isConnected || !panelEl) return false
  const rect = triggerEl.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return false

  // If trigger scrolled outside visible dialog body bounds, close gracefully
  const bodyRect = el.createDialogBody?.getBoundingClientRect()
  if (bodyRect && (rect.bottom < bodyRect.top + 4 || rect.top > bodyRect.bottom - 4)) {
    return false
  }

  const vw = window.innerWidth
  const vh = window.innerHeight
  const margin = 12
  const width = Math.min(Math.max(rect.width, minWidth), vw - margin * 2)
  const rawLeft = align === 'right' ? rect.right - width : rect.left
  const left = Math.min(Math.max(margin, rawLeft), vw - width - margin)

  const dlgRect = el.dialogCreate?.getBoundingClientRect()
  const spaceBelow = vh - rect.bottom - margin
  const spaceBelowInDialog = dlgRect ? dlgRect.bottom - rect.bottom - 10 : spaceBelow
  const spaceAbove = rect.top - margin
  const openUpward = (spaceBelow < 300 || spaceBelowInDialog < 220) && spaceAbove > spaceBelow

  panelEl.style.width = `${Math.round(width)}px`
  panelEl.style.left = `${Math.round(left)}px`

  if (openUpward) {
    const maxH = Math.max(160, Math.min(396, spaceAbove - 6))
    panelEl.style.top = 'auto'
    panelEl.style.bottom = `${Math.round(vh - rect.top + 6)}px`
    panelEl.style.maxHeight = `${Math.round(maxH)}px`
  } else {
    const maxH = Math.max(160, Math.min(396, spaceBelow - 6))
    panelEl.style.bottom = 'auto'
    panelEl.style.top = `${Math.round(rect.bottom + 6)}px`
    panelEl.style.maxHeight = `${Math.round(maxH)}px`
  }

  return true
}

function openPopoverPicker({
  triggerEl,
  options,
  selectedValue,
  searchable = true,
  searchPlaceholder = '搜索…',
  emptyText = '暂无匹配项',
  minWidth = 300,
  align = 'left',
  onSelect,
}) {
  // Toggle closed if clicking the same active trigger
  if (activePopover && activePopover.triggerEl === triggerEl) {
    closeActivePopover(true)
    return
  }
  closeActivePopover(false)

  const host = el.createPopoverHost
  const backdrop = makeEl('div', 'popover-backdrop')
  const panel = makeEl('div', 'popover-panel')
  panel.setAttribute('role', 'listbox')

  let query = ''
  let filteredOptions = options
  let highlightedIdx = -1

  let searchInput = null
  let countEl = null
  let clearBtn = null

  if (searchable) {
    const searchWrap = makeEl('div', 'popover-search-wrap')
    const iconSpan = makeEl('span', 'popover-search-icon')
    iconSpan.append(createUiIcon('search', 14))

    searchInput = document.createElement('input')
    searchInput.type = 'text'
    searchInput.className = 'popover-search-input'
    searchInput.placeholder = searchPlaceholder
    searchInput.setAttribute('aria-label', searchPlaceholder)

    countEl = makeEl('span', 'popover-search-count', `${options.length}`)

    clearBtn = makeEl('button', 'popover-clear-btn')
    clearBtn.type = 'button'
    clearBtn.hidden = true
    clearBtn.setAttribute('aria-label', '清空搜索')
    clearBtn.append(createUiIcon('close', 12))
    clearBtn.addEventListener('click', () => {
      query = ''
      searchInput.value = ''
      clearBtn.hidden = true
      renderList()
      searchInput.focus()
    })

    searchWrap.append(iconSpan, searchInput, clearBtn, countEl)
    panel.append(searchWrap)
  }

  const listEl = makeEl('div', 'popover-list')
  panel.append(listEl)

  function filterOptions(q) {
    const clean = String(q || '').trim().toLowerCase()
    if (!clean) return options
    const tokens = clean.split(/\s+/).filter(Boolean)
    return options.filter((opt) => {
      const hay = opt.searchText || `${opt.label || ''} ${opt.sub || ''} ${opt.group || ''}`.toLowerCase()
      return tokens.every((t) => hay.includes(t))
    })
  }

  function commitOption(opt) {
    closeActivePopover(true)
    if (typeof onSelect === 'function') onSelect(opt.value)
  }

  function renderList(scrollSelected = false) {
    filteredOptions = filterOptions(query)
    if (countEl) {
      countEl.textContent = query.trim() ? `${filteredOptions.length}/${options.length}` : `${options.length}`
    }

    if (filteredOptions.length === 0) {
      highlightedIdx = -1
      listEl.replaceChildren(makeEl('div', 'popover-empty', emptyText))
      return
    }

    const selIdx = filteredOptions.findIndex((o) => o.value === selectedValue)
    if (highlightedIdx < 0 || highlightedIdx >= filteredOptions.length) {
      highlightedIdx = selIdx >= 0 ? selIdx : 0
    }

    // Group options preserving original appearance order
    const groupOrder = []
    const grouped = new Map()
    for (let i = 0; i < filteredOptions.length; i += 1) {
      const opt = filteredOptions[i]
      const gKey = opt.group || ''
      if (!grouped.has(gKey)) {
        grouped.set(gKey, [])
        groupOrder.push(gKey)
      }
      grouped.get(gKey).push({ opt, flatIdx: i })
    }

    const frag = document.createDocumentFragment()
    let selectedBtn = null

    for (const gKey of groupOrder) {
      if (gKey && (groupOrder.length > 1 || options.length > 6)) {
        frag.append(makeEl('div', 'popover-group-title', gKey))
      }
      for (const { opt, flatIdx } of grouped.get(gKey)) {
        const isSelected = opt.value === selectedValue
        const btn = makeEl('button', 'popover-option')
        btn.type = 'button'
        btn.setAttribute('role', 'option')
        btn.setAttribute('aria-selected', String(isSelected))
        btn.dataset.selected = String(isSelected)
        btn.dataset.highlighted = String(flatIdx === highlightedIdx)
        btn.dataset.flatIdx = String(flatIdx)
        if (opt.dimmed) btn.dataset.dimmed = 'true'

        const left = makeEl('div', 'popover-option-left')
        if (typeof opt.renderIcon === 'function') {
          const iconSlot = makeEl('span', 'popover-option-icon')
          iconSlot.append(opt.renderIcon())
          left.append(iconSlot)
        }

        const main = makeEl('div', 'popover-option-main')
        main.append(makeEl('span', 'popover-option-label', opt.label))
        if (opt.sub) {
          main.append(makeEl('span', opt.subPlain ? 'popover-option-sub is-plain' : 'popover-option-sub', opt.sub))
        }
        left.append(main)

        const right = makeEl('div', 'popover-option-right')
        if (opt.badge) {
          const badgeEl = makeEl('span', 'popover-option-badge', opt.badge)
          if (opt.badgeTone) badgeEl.dataset.tone = opt.badgeTone
          right.append(badgeEl)
        }
        const checkSlot = makeEl('span', 'popover-option-check')
        if (isSelected) checkSlot.append(createUiIcon('check', 13))
        right.append(checkSlot)

        btn.append(left, right)
        btn.addEventListener('mouseenter', () => {
          highlightedIdx = flatIdx
          syncHighlight()
        })
        btn.addEventListener('click', () => commitOption(opt))

        if (isSelected) selectedBtn = btn
        frag.append(btn)
      }
    }

    listEl.replaceChildren(frag)
    if (scrollSelected && selectedBtn) {
      requestAnimationFrame(() => {
        selectedBtn.scrollIntoView({ block: 'nearest' })
      })
    }
  }

  function syncHighlight(scrollIntoView = false) {
    const btns = listEl.querySelectorAll('.popover-option')
    for (const btn of btns) {
      const idx = Number(btn.dataset.flatIdx)
      const isHi = idx === highlightedIdx
      btn.dataset.highlighted = String(isHi)
      if (isHi && scrollIntoView) {
        btn.scrollIntoView({ block: 'nearest' })
      }
    }
  }

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      query = searchInput.value
      clearBtn.hidden = query.length === 0
      highlightedIdx = 0
      renderList(false)
    })
  }

  const handleKeyDown = (event) => {
    if (!activePopover || event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeActivePopover(true)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (filteredOptions.length > 0) {
        highlightedIdx = (highlightedIdx + 1) % filteredOptions.length
        syncHighlight(true)
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (filteredOptions.length > 0) {
        highlightedIdx = (highlightedIdx - 1 + filteredOptions.length) % filteredOptions.length
        syncHighlight(true)
      }
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (highlightedIdx >= 0 && filteredOptions[highlightedIdx]) {
        commitOption(filteredOptions[highlightedIdx])
      }
    }
  }

  const handleReposition = () => {
    if (!positionPopoverPanel(triggerEl, panel, minWidth, align)) {
      closeActivePopover(false)
    }
  }

  backdrop.addEventListener('mousedown', (event) => {
    event.preventDefault()
    closeActivePopover(true)
  })

  host.replaceChildren(backdrop, panel)
  host.hidden = false
  triggerEl.setAttribute('aria-expanded', 'true')

  renderList(true)
  positionPopoverPanel(triggerEl, panel, minWidth, align)

  el.createDialogBody?.addEventListener('scroll', handleReposition, { passive: true })
  window.addEventListener('resize', handleReposition)
  el.dialogCreate.addEventListener('keydown', handleKeyDown, true)

  activePopover = {
    triggerEl,
    panelEl: panel,
    cleanup: () => {
      el.createDialogBody?.removeEventListener('scroll', handleReposition)
      window.removeEventListener('resize', handleReposition)
      el.dialogCreate.removeEventListener('keydown', handleKeyDown, true)
    },
  }

  if (searchInput) {
    requestAnimationFrame(() => searchInput.focus())
  }
}

// ===========================
// Rendering: Sidebar & Welcome
// ===========================

function renderLimitsFooter() {
  const limits = state.catalog.limits
  const agents = state.catalog.agents || []
  const readyAgents = agents.filter((a) => a.state === 'ready')

  if (limits) {
    const parts = []
    if (limits.atOnce != null) parts.push(`在线 ${limits.working || 0}/${limits.atOnce}`)
    else if (limits.working > 0) parts.push(`在线 ${limits.working}`)
    if (limits.perDay != null) parts.push(`今日 ${limits.startedToday || 0}/${limits.perDay}`)
    if (parts.length === 0) parts.push(`已就绪 ${readyAgents.length} 个 Agent`)
    el.limitsSummary.textContent = parts.join(' · ')
  } else if (agents.length > 0) {
    el.limitsSummary.textContent = `已就绪 ${readyAgents.length} 个 Agent`
  } else {
    el.limitsSummary.textContent = '等待加载环境…'
  }

  if (readyAgents.length > 0) {
    el.welcomeAgentsHint.textContent = `当前已就绪：${readyAgents.map((a) => a.name || a.id).join('、')}`
  } else if (agents.length > 0) {
    el.welcomeAgentsHint.textContent = '尚未检测到已就绪的 Agent，可先在 Kettu 完成登录配置'
  } else {
    el.welcomeAgentsHint.textContent = ''
  }
}

function renderWelcomeTemplates() {
  const frag = document.createDocumentFragment()
  for (const tpl of TEMPLATES) {
    const btn = makeEl('button', 'template-card')
    btn.type = 'button'
    btn.append(
      makeEl('span', 'template-card-tag', tpl.tag),
      makeEl('strong', 'template-card-title', tpl.title),
      makeEl('span', 'template-card-desc', tpl.desc),
    )
    btn.addEventListener('click', () => openCreateDialog(tpl.id))
    frag.append(btn)
  }
  el.welcomeTemplates.replaceChildren(frag)
}

function buildRoomItemNode(item) {
  const btn = makeEl('button', 'room-item')
  btn.type = 'button'
  btn.dataset.active = String(state.room?.id === item.id)
  btn.dataset.archived = String(Boolean(item.archived))

  const top = makeEl('div', 'room-item-top')
  const dot = makeEl('span', 'status-dot')
  if (item.archived) dot.classList.add('muted')
  else if (item.attentionCount > 0) dot.classList.add('attention')
  else if (item.status === 'running' || item.id === state.index.activeRoomId) dot.classList.add('running')
  else dot.classList.add('success')

  const title = makeEl('span', 'room-item-title', item.title || '未命名圆桌')
  top.append(dot, title)

  if (item.attentionCount > 0) {
    top.append(makeEl('span', 'room-item-badge', `需处理 ${item.attentionCount}`))
  }

  const meta = makeEl('div', 'room-item-meta')
  meta.append(makeEl('span', 'room-item-meta-mode', item.mode === 'review' ? '评审' : '讨论'))

  const extras = []
  if (item.currentRound > 0) extras.push(`第 ${item.currentRound} 轮`)
  else extras.push('未开始')
  if (item.seatCount) extras.push(`${item.seatCount} 席`)
  if (item.projectName) extras.push(item.projectName)
  else if (item.updatedAt) extras.push(formatRelativeTime(item.updatedAt))

  meta.append(makeEl('span', 'room-item-meta-extra', extras.join(' · ')))
  btn.append(top, meta)

  btn.addEventListener('click', () => {
    closeAllDrawers()
    if (state.room?.id !== item.id) {
      send({ type: 'room:open', roomId: item.id })
    }
  })

  return btn
}

function renderSidebar() {
  const rooms = Array.isArray(state.index.rooms) ? state.index.rooms : []
  const activeRooms = rooms
    .filter((r) => !r.archived)
    .sort((a, b) => {
      const aRun = a.status === 'running' || a.id === state.index.activeRoomId ? 1 : 0
      const bRun = b.status === 'running' || b.id === state.index.activeRoomId ? 1 : 0
      if (aRun !== bRun) return bRun - aRun
      return (b.updatedAt || 0) - (a.updatedAt || 0)
    })
  const archivedRooms = rooms
    .filter((r) => r.archived)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))

  const frag = document.createDocumentFragment()

  if (activeRooms.length === 0 && archivedRooms.length === 0) {
    frag.append(makeEl('div', 'room-list-empty', '还没有圆桌房间。\n点上方「新建圆桌」或选右侧模板快速开始。'))
  } else {
    if (activeRooms.length > 0) {
      frag.append(makeEl('div', 'room-group-label', `进行中与活跃（${activeRooms.length}）`))
      for (const item of activeRooms) {
        frag.append(buildRoomItemNode(item))
      }
    }

    if (archivedRooms.length > 0) {
      const toggle = makeEl('button', 'room-group-toggle')
      toggle.type = 'button'
      toggle.append(
        makeEl('span', '', `已归档（${archivedRooms.length}）`),
        createUiIcon(state.archivedExpanded ? 'chevron-down' : 'chevron-right', 12),
      )
      toggle.addEventListener('click', () => {
        state.archivedExpanded = !state.archivedExpanded
        renderSidebar()
      })
      frag.append(toggle)

      if (state.archivedExpanded || archivedRooms.some((r) => r.id === state.room?.id)) {
        for (const item of archivedRooms) {
          frag.append(buildRoomItemNode(item))
        }
      }
    }
  }

  el.roomList.replaceChildren(frag)
}

// ===========================
// Rendering: Stage Header & Brief
// ===========================

function renderStageHeader() {
  const room = state.room
  if (!room) return

  el.roomTitle.textContent = room.title || '未命名圆桌'
  el.roomArchivedPill.hidden = !room.archived

  const modeText = room.mode === 'review' ? '严肃评审' : '自由讨论'
  const scopeText =
    room.toolPolicy === 'scoped_review'
      ? `只读: ${room.projectName || room.projectKey || '已绑定项目'}`
      : '仅看题面'

  const metaItems = [`${modeText} · ${scopeText}`]
  const currentNo = room.lastRoundNo || state.rounds.length || 0
  if (room.maxRounds) {
    metaItems.push(`第 ${currentNo} / ${room.maxRounds} 轮`)
  } else if (currentNo > 0) {
    metaItems.push(`第 ${currentNo} 轮`)
  }

  const usageText = formatUsageReference(room.totals)
  if (usageText) metaItems.push(usageText)

  const frag = document.createDocumentFragment()
  metaItems.forEach((text, idx) => {
    if (idx > 0) frag.append(makeEl('span', 'meta-sep', '·'))
    frag.append(makeEl('span', '', text))
  })
  el.roomMeta.replaceChildren(frag)

  const runningRound = getRunningRound()
  const topPendingExec = runningRound && !isMainRoundRunning(runningRound) ? getPendingExecTask(runningRound) : null
  el.btnStopRoundTop.hidden = !runningRound || room.archived
  el.btnStopRoundTop.textContent =
    topPendingExec?.kind === 'synthesis'
      ? '停止总结'
      : topPendingExec?.kind === 'retry'
        ? '停止重试'
        : '停止本轮'
  el.btnArchiveRoom.hidden = room.archived
  el.btnDeleteRoom.hidden = !room.archived

  const seatCount = Array.isArray(room.seats) ? room.seats.length : 0
  el.rightToggleLabel.textContent = `席位与规则 (${seatCount})`
  const hasAttention = (room.seats || []).some((s) => {
    const st = getSeatLatestState(s.seatId)
    return st && (st.sessionStatus === 'waiting_user' || st.waiting > 0 || st.replyStatus === 'failed')
  })
  el.rightToggleDot.hidden = !hasAttention
}

function renderBriefSection() {
  const room = state.room
  if (!room) return
  const brief = room.brief || { version: 1, topic: '', goals: '', constraints: '', evidence: [] }
  const evidence = Array.isArray(brief.evidence) ? brief.evidence : []

  el.briefSection.dataset.expanded = String(state.briefExpanded || state.briefEditing)
  el.briefSection.dataset.editing = String(state.briefEditing)
  el.btnBriefToggle.setAttribute('aria-expanded', String(state.briefExpanded || state.briefEditing))

  el.briefVersionBadge.textContent = `v${brief.version || 1}`
  el.briefTopicPreview.textContent = stripMarkdownPreview(brief.topic || '未填写议题说明', 90)
  if (evidence.length > 0) {
    el.briefEvidenceCount.textContent = `${evidence.length} 份材料`
    el.briefEvidenceCount.hidden = false
  } else {
    el.briefEvidenceCount.hidden = true
  }

  el.btnBriefEdit.hidden = room.archived || state.briefEditing
  el.briefReadBody.hidden = !state.briefExpanded || state.briefEditing
  el.briefEditForm.hidden = !state.briefEditing

  if (state.briefExpanded && !state.briefEditing) {
    const frag = document.createDocumentFragment()

    const addBlock = (title, value) => {
      if (!value || !String(value).trim()) return
      const box = makeEl('div')
      box.append(makeEl('div', 'brief-block-title', title), makeEl('div', 'brief-block-text', value))
      frag.append(box)
    }

    addBlock('议题与背景', brief.topic || '（暂无）')
    addBlock('期望目标', brief.goals)
    addBlock('约束与前提', brief.constraints)

    if (evidence.length > 0) {
      const evBox = makeEl('div')
      evBox.append(makeEl('div', 'brief-block-title', `参考材料（${evidence.length} 份）`))
      const grid = makeEl('div', 'brief-evidence-grid')
      evidence.forEach((ev, idx) => {
        const card = makeEl('div', 'brief-evidence-item')
        const head = makeEl('div', 'brief-evidence-head')
        head.append(
          makeEl('span', 'brief-evidence-id', ev.id || `E${String(idx + 1).padStart(2, '0')}`),
          makeEl('span', '', ev.label || '未命名材料'),
        )
        card.append(head, makeEl('div', 'brief-evidence-content', ev.content || ''))
        grid.append(card)
      })
      evBox.append(grid)
      frag.append(evBox)
    }

    el.briefReadBody.replaceChildren(frag)
  }
}

function renderEvidenceEditorList(container, items, onMutate) {
  const frag = document.createDocumentFragment()
  items.forEach((ev, idx) => {
    const row = makeEl('div', 'evidence-row')
    const top = makeEl('div', 'evidence-row-top')

    const labelInput = document.createElement('input')
    labelInput.type = 'text'
    labelInput.maxLength = 80
    labelInput.placeholder = `材料 ${idx + 1} 标题（如：接口说明 / 日志摘录）`
    labelInput.value = ev.label || ''
    labelInput.addEventListener('input', () => {
      ev.label = labelInput.value
    })

    const delBtn = makeEl('button', 'btn btn-ghost btn-xs', '移除')
    delBtn.type = 'button'
    delBtn.addEventListener('click', () => {
      items.splice(idx, 1)
      onMutate()
    })

    top.append(labelInput, delBtn)

    const contentArea = document.createElement('textarea')
    contentArea.rows = 2
    contentArea.maxLength = 6000
    contentArea.placeholder = '粘贴参考内容或关键摘录…'
    contentArea.value = ev.content || ''
    contentArea.addEventListener('input', () => {
      ev.content = contentArea.value
    })

    row.append(top, contentArea)
    frag.append(row)
  })
  container.replaceChildren(frag)
}

function openBriefEditor() {
  if (!state.room || state.room.archived) return
  const brief = state.room.brief || {}
  state.briefExpanded = true
  state.briefEditing = true
  el.briefEditTopic.value = brief.topic || ''
  el.briefEditGoals.value = brief.goals || ''
  el.briefEditConstraints.value = brief.constraints || ''
  state.briefEditEvidence = (brief.evidence || []).map((ev) => ({
    id: ev.id,
    label: ev.label || '',
    content: ev.content || '',
  }))
  rerenderBriefEvidence()
  renderBriefSection()
  el.briefEditTopic.focus()
}

function rerenderBriefEvidence() {
  renderEvidenceEditorList(el.briefEditEvidenceList, state.briefEditEvidence, rerenderBriefEvidence)
}

// ===========================
// Rendering: Timeline
// ===========================

function buildActivityChip(roomId, roundNo, seatState) {
  const info = seatActivityLabel(seatState)
  const seatCfg = getSeatConfig(state.room, seatState.seatId)
  const chip = makeEl('div', 'activity-chip')
  chip.dataset.activityChip = `${roomId}:${roundNo}:${seatState.seatId}`
  chip.dataset.state = seatState.sessionStatus || 'idle'

  const dot = makeEl('span', `status-dot ${info.dot}`)
  const icon = createAgentIcon(seatCfg?.agent, 13)
  const name = makeEl('span', 'activity-chip-name', seatState.displayLabel || seatState.seatId)
  const statusText = makeEl('span', '', info.text)
  chip.append(dot, icon, name, statusText)

  if (info.needsFocus) {
    const focusLink = makeEl('button', 'activity-chip-link', '查看原会话')
    focusLink.type = 'button'
    focusLink.addEventListener('click', () => {
      requestFocusSeat(roomId, seatState.seatId, seatState.displayLabel || seatCfg?.label)
    })
    chip.append(focusLink)
  }

  return chip
}

function hasHiddenBlindSession(roomId, seatId) {
  if (!state.room || state.room.id !== roomId) return false
  const seatCfg = getSeatConfig(state.room, seatId)
  if (typeof seatCfg?.blindConfirmNeeded === 'boolean') return seatCfg.blindConfirmNeeded
  if (!Array.isArray(state.rounds)) return false
  let latestSeatRound = null
  for (const round of state.rounds) {
    const found = round.seats?.find((t) => t.seatId === seatId)
    if (!found) continue
    if (round.blind && !round.settledOutcome && found.visibility === 'hidden') return true
    latestSeatRound = { round, task: found }
  }
  return Boolean(latestSeatRound && latestSeatRound.round.blind && latestSeatRound.task.visibility === 'hidden')
}

function requestFocusSeat(roomId, seatId, labelHint = '') {
  if (hasHiddenBlindSession(roomId, seatId)) {
    const seatCfg = state.room?.id === roomId ? getSeatConfig(state.room, seatId) : null
    const name = labelHint || seatCfg?.label || seatId
    openConfirmDialog({
      title: '进入盲答原会话？',
      message: `「${name}」的原会话中可能包含尚未亮牌的内容，确认要跳转到原会话吗？`,
      confirmText: '进入原会话',
      danger: false,
      onConfirm: () => {
        send({ type: 'seat:focus', roomId, seatId })
      },
    })
    return
  }
  send({ type: 'seat:focus', roomId, seatId })
}

function buildBlindCard(room, round, seatState) {
  const seatCfg = getSeatConfig(room, seatState.seatId)
  const card = makeEl('article', 'msg-blind-card')
  card.dataset.blindCard = `${room.id}:${round.roundNo}:${seatState.seatId}`

  const info = seatActivityLabel(seatState)
  const left = makeEl('div', 'msg-blind-left')

  const avatar = makeEl('span', 'msg-avatar')
  avatar.append(createAgentIcon(seatCfg?.agent, 16))
  left.append(avatar)

  const textBox = makeEl('div', 'msg-blind-info')
  const titleRow = makeEl('div', 'msg-blind-title')
  titleRow.append(
    makeEl('span', `status-dot ${info.dot}`),
    makeEl('span', '', seatState.displayLabel || seatCfg?.label || seatState.seatId),
  )
  if (seatCfg?.model) {
    titleRow.append(makeEl('span', 'msg-model', seatCfg.model))
  }

  let statusLine = '正在独立作答（亮牌前互相不可见）'
  if (seatState.sessionStatus === 'waiting_user' || seatState.waiting > 0) {
    statusLine = '正在原会话等待你确认，确认后才会继续作答'
  } else if (seatState.sessionStatus === 'busy' || seatState.sessionStatus === 'running') {
    statusLine = `独立作答中 · ${DOING_LABELS[seatState.doing] || '思考中…'}（亮牌前隐藏正文）`
  } else if (isReplyDoneStatus(seatState.replyStatus)) {
    const dur = formatDuration(seatState.durationMs)
    statusLine = `已写好回答，内容已锁定${dur ? `（用时 ${dur}）` : ''}，等本轮全部完成或提前亮牌后一起公开`
  } else if (seatState.replyStatus === 'failed') {
    statusLine = seatState.error ? `回答失败：${seatState.error}` : '回答失败'
  } else if (seatState.replyStatus === 'cancelled') {
    statusLine = '本轮已停止，未公开内容'
  } else if (seatState.replyStatus === 'missing') {
    statusLine = '本轮未返回有效回答'
  }

  textBox.append(titleRow, makeEl('div', 'msg-blind-status', statusLine))
  left.append(textBox)

  const actions = makeEl('div', 'msg-blind-actions')
  if (seatCfg?.sessionId) {
    const focusBtn = makeEl(
      'button',
      info.needsFocus ? 'btn btn-secondary btn-xs' : 'btn btn-ghost btn-xs',
      '查看原会话',
    )
    focusBtn.type = 'button'
    focusBtn.addEventListener('click', () => {
      requestFocusSeat(room.id, seatState.seatId, seatState.displayLabel || seatCfg?.label)
    })
    actions.append(focusBtn)
  }

  const isStoppedBlind = Boolean(round.blind && round.settledOutcome === 'stopped')
  if (
    !room.archived &&
    round.settledOutcome &&
    !isStoppedBlind &&
    (seatState.replyStatus === 'failed' || seatState.replyStatus === 'cancelled' || seatState.replyStatus === 'missing')
  ) {
    const retryBtn = makeEl('button', 'btn btn-secondary btn-xs', '重试')
    retryBtn.type = 'button'
    retryBtn.addEventListener('click', () => {
      send({ type: 'seat:retry', roomId: room.id, roundNo: round.roundNo, seatId: seatState.seatId })
    })
    actions.append(retryBtn)
  } else if (isStoppedBlind && !room.archived) {
    actions.append(makeEl('span', 'pill pill-muted', '请开启新一轮'))
  }

  card.append(left, actions)
  return card
}

function buildRevealedCard(room, round, seatState, isRecentRound = false) {
  const seatCfg = getSeatConfig(room, seatState.seatId)
  const card = makeEl('article', 'msg-card')
  card.dataset.status = seatState.replyStatus || 'pending'

  // Header
  const head = makeEl('div', 'msg-head')
  const identity = makeEl('div', 'msg-identity')
  const displayName = seatState.displayLabel || seatCfg?.label || seatState.seatId

  const avatar = makeEl('span', 'msg-avatar')
  avatar.append(createAgentIcon(seatCfg?.agent, 16))
  identity.append(avatar, makeEl('span', 'msg-author', displayName))

  if (round.anonymized && seatCfg?.label && seatCfg.label !== displayName) {
    identity.append(makeEl('span', 'pill pill-subtle', `匿名 · 原为 ${seatCfg.label}`))
  }

  if (seatCfg?.model) {
    const spec = seatCfg.effort ? `${seatCfg.model} · ${seatCfg.effort}` : seatCfg.model
    identity.append(makeEl('span', 'msg-model', spec))
  }

  if (seatState.stance && STANCE_LABELS[seatState.stance]) {
    identity.append(makeEl('span', 'pill pill-teal', STANCE_LABELS[seatState.stance]))
  }

  const dur = formatDuration(seatState.durationMs)
  if (dur) {
    identity.append(makeEl('span', 'msg-duration', dur))
  }

  const sKey = streamKey(room.id, round.roundNo, seatState.seatId, seatState.execId || null)
  const liveStream = state.streamBuffers.get(sKey) || ''

  if (seatState.sessionStatus === 'busy' || seatState.sessionStatus === 'running') {
    const busyText = DOING_LABELS[seatState.doing] || (liveStream.length > 0 ? '正在输出…' : '思考中…')
    identity.append(makeEl('span', 'pill pill-subtle', busyText))
  }

  const actions = makeEl('div', 'msg-actions')
  const isRetryingSeat = Boolean(
    seatState.execId && (isSeatBusyStatus(seatState.sessionStatus) || seatState.replyStatus === 'pending'),
  )
  if (isRetryingSeat && !room.archived) {
    const stopRetryBtn = makeEl('button', 'btn btn-danger-soft btn-xs', '停止重试')
    stopRetryBtn.type = 'button'
    stopRetryBtn.addEventListener('click', () => {
      send({ type: 'exec:stop', roomId: room.id, roundNo: round.roundNo, execId: seatState.execId })
    })
    actions.append(stopRetryBtn)
  }

  if (!room.archived) {
    const askBtn = makeEl('button', 'btn btn-ghost btn-xs', '@追问')
    askBtn.type = 'button'
    askBtn.addEventListener('click', () => handleMentionSeat(seatState.seatId))
    actions.append(askBtn)
  }

  if (seatCfg?.sessionId) {
    const focusBtn = makeEl('button', 'btn btn-ghost btn-xs', '查看原会话')
    focusBtn.type = 'button'
    focusBtn.addEventListener('click', () => {
      requestFocusSeat(room.id, seatState.seatId, seatState.displayLabel || seatCfg?.label)
    })
    actions.append(focusBtn)
  }

  const canRetry =
    !room.archived &&
    !isRoomAnyRunning(state.rounds) &&
    !getOtherActiveRoom() &&
    (seatState.replyStatus === 'failed' ||
      seatState.replyStatus === 'cancelled' ||
      seatState.replyStatus === 'missing')
  if (canRetry) {
    const retryBtn = makeEl('button', 'btn btn-secondary btn-xs', '重试')
    retryBtn.type = 'button'
    retryBtn.addEventListener('click', () => {
      send({ type: 'seat:retry', roomId: room.id, roundNo: round.roundNo, seatId: seatState.seatId })
    })
    actions.append(retryBtn)
  }

  head.append(identity, actions)
  card.append(head)

  // Body determination (supports both main round stream and single-seat retry execId stream)
  const cachedBody = seatState.bodyId ? state.bodyCache.get(seatState.bodyId) : null
  const isStreaming = (seatState.sessionStatus === 'busy' || seatState.sessionStatus === 'running') && liveStream.length > 0

  // Auto-fetch full body for recent revealed rounds so replies over 240 chars render cleanly without extra clicks
  if (
    isRecentRound &&
    seatState.bodyId &&
    seatState.visibility === 'revealed' &&
    !cachedBody &&
    !isStreaming &&
    (seatState.bodyChars > (seatState.bodyPreview || '').length || !seatState.bodyPreview)
  ) {
    requestBodyIfNeeded(seatState.bodyId)
  }

  if (seatState.summary && (!cachedBody || cachedBody.text !== seatState.summary)) {
    const cleanSummary = stripMarkdownPreview(seatState.summary, 280)
    if (cleanSummary) card.append(makeEl('div', 'msg-summary-callout', `要点：${cleanSummary}`))
  }

  if (isStreaming) {
    const mdWrap = makeEl('div', 'msg-body-wrap')
    const mdEl = makeEl('div', 'md-content')
    mdEl.dataset.streamTarget = sKey
    renderMarkdownInto(mdEl, liveStream)
    mdEl.append(makeEl('span', 'streaming-caret'))
    mdWrap.append(mdEl)
    card.append(mdWrap)
  } else if (cachedBody && cachedBody.text) {
    const fullText = cachedBody.text
    const bodyKey = `body:${seatState.bodyId}`
    const isLong = fullText.length > 1400 || fullText.split('\n').length > 24
    const expanded = state.expandedBodies.has(bodyKey)

    const mdWrap = makeEl('div', 'msg-body-wrap')
    mdWrap.dataset.collapsed = String(isLong && !expanded)
    const mdEl = makeEl('div', 'md-content')
    renderMarkdownInto(mdEl, fullText)
    mdWrap.append(mdEl)
    card.append(mdWrap)

    if (isLong) {
      const row = makeEl('div', 'msg-expand-row')
      const btn = makeEl(
        'button',
        'btn btn-ghost btn-xs',
        expanded ? '收起内容' : `展开全文（共 ${fullText.length} 字）`,
      )
      btn.type = 'button'
      btn.addEventListener('click', () => {
        if (expanded) state.expandedBodies.delete(bodyKey)
        else state.expandedBodies.add(bodyKey)
        renderTimeline(false)
      })
      row.append(btn)
      card.append(row)
    }
  } else if (seatState.bodyPreview) {
    const preview = seatState.bodyPreview
    const needsLoadFull =
      Boolean(seatState.bodyId) &&
      ((seatState.bodyChars && seatState.bodyChars > preview.length) || preview.endsWith('…') || preview.endsWith('...'))

    const mdWrap = makeEl('div', 'msg-body-wrap')
    const mdEl = makeEl('div', 'md-content')
    renderMarkdownInto(mdEl, preview)
    mdWrap.append(mdEl)
    card.append(mdWrap)

    if (needsLoadFull) {
      const isLoading = state.loadingBodyIds.has(seatState.bodyId)
      const row = makeEl('div', 'msg-expand-row')
      const totalHint = seatState.bodyChars ? `（共 ${seatState.bodyChars} 字）` : ''
      const btn = makeEl('button', 'btn btn-secondary btn-xs', isLoading ? '正在加载全文…' : `展开完整回复${totalHint}`)
      btn.type = 'button'
      btn.disabled = isLoading
      btn.addEventListener('click', () => {
        state.expandedBodies.add(`body:${seatState.bodyId}`)
        requestBodyIfNeeded(seatState.bodyId)
        renderTimeline(false)
      })
      row.append(btn)
      card.append(row)
    }
  } else if (seatState.bodyId) {
    requestBodyIfNeeded(seatState.bodyId)
    card.append(makeEl('div', 'msg-state-box', '正在加载完整回复…'))
  } else if (seatState.sessionStatus === 'waiting_user' || seatState.waiting > 0) {
    const box = makeEl('div', 'msg-state-box is-warning')
    box.append(makeEl('span', '', '该席位正在原会话等待你的确认'))
    if (seatCfg?.sessionId) {
      const btn = makeEl('button', 'btn btn-secondary btn-xs', '查看原会话')
      btn.type = 'button'
      btn.addEventListener('click', () => requestFocusSeat(room.id, seatState.seatId, seatState.displayLabel || seatCfg?.label))
      box.append(btn)
    }
    card.append(box)
  } else if (seatState.sessionStatus === 'busy' || seatState.sessionStatus === 'running') {
    const mdWrap = makeEl('div', 'msg-body-wrap')
    const mdEl = makeEl('div', 'md-content')
    mdEl.dataset.streamTarget = sKey
    mdEl.append(makeEl('span', 'msg-duration', DOING_LABELS[seatState.doing] || '正在思考并组织回答…'))
    mdWrap.append(mdEl)
    card.append(mdWrap)
  } else if (seatState.replyStatus === 'failed' || seatState.error) {
    const box = makeEl('div', 'msg-state-box is-danger')
    box.append(makeEl('span', '', seatState.error || '该席位本轮回答失败'))
    card.append(box)
  } else if (seatState.replyStatus === 'cancelled') {
    card.append(makeEl('div', 'msg-state-box', '本轮已停止，未输出完整回复。'))
  } else if (seatState.replyStatus === 'missing') {
    card.append(makeEl('div', 'msg-state-box', '该席位本轮未返回有效内容，可点击右上角「重试」。'))
  } else if (seatState.replyStatus === 'pending') {
    const mdWrap = makeEl('div', 'msg-body-wrap')
    const mdEl = makeEl('div', 'md-content')
    mdEl.dataset.streamTarget = sKey
    mdEl.append(makeEl('span', 'msg-duration', '等待席位开始发言…'))
    mdWrap.append(mdEl)
    card.append(mdWrap)
  }

  return card
}

function buildSynthesisCard(room, round) {
  const syn = normalizeSynthesis(round.synthesis, room)
  if (!syn) return null

  const card = makeEl('section', 'synthesis-card')
  const head = makeEl('div', 'synthesis-head')

  const titleWrap = makeEl('div', 'synthesis-title-wrap')
  const badgeIcon = makeEl('span', 'synthesis-badge-icon')
  badgeIcon.append(createUiIcon('sparkle', 14))

  const chairPill = makeEl('span', 'pill pill-teal')
  if (syn.chairAgent) chairPill.append(createAgentIcon(syn.chairAgent, 12))
  chairPill.append(makeEl('span', '', `主持：${syn.chairLabel}`))

  titleWrap.append(
    badgeIcon,
    makeEl('h3', 'synthesis-title', '五段式圆桌总结'),
    chairPill,
    makeEl('span', 'synthesis-sub', round.roundNo > 1 ? `汇总第 1–${round.roundNo} 轮` : `基于第 ${round.roundNo} 轮`),
  )
  if (syn.durationMs) {
    titleWrap.append(makeEl('span', 'msg-duration', formatDuration(syn.durationMs)))
  }

  const actions = makeEl('div', 'msg-actions')
  if (syn.isBusy && !room.archived) {
    const stopBtn = makeEl('button', 'btn btn-danger-soft btn-xs', '停止总结')
    stopBtn.type = 'button'
    stopBtn.addEventListener('click', () => {
      const payload = { type: 'exec:stop', roomId: room.id, roundNo: round.roundNo }
      if (syn.execId) payload.execId = syn.execId
      send(payload)
    })
    actions.append(stopBtn)
  }

  const sKey = syn.execId ? streamKey(room.id, round.roundNo, syn.chairSeatId || 'chair', syn.execId) : null
  const streamText = sKey ? state.streamBuffers.get(sKey) || '' : ''
  const cached = syn.bodyId ? state.bodyCache.get(syn.bodyId) : null

  // Auto-load full synthesis body once available
  if (syn.bodyId && !cached && !syn.isBusy) {
    requestBodyIfNeeded(syn.bodyId)
  }

  const finalMarkdown = cached?.text || syn.inlineText || streamText || ''

  head.append(titleWrap, actions)
  card.append(head)

  if (syn.isBusy) {
    const mdEl = makeEl('div', 'md-content')
    if (sKey) mdEl.dataset.streamTarget = sKey
    if (streamText) {
      renderMarkdownInto(mdEl, streamText)
      mdEl.append(makeEl('span', 'streaming-caret'))
    } else if (syn.sessionStatus === 'waiting_user' || syn.waiting > 0) {
      const box = makeEl('div', 'msg-state-box is-warning')
      box.append(makeEl('span', '', '总结主持正在原会话等待你确认'))
      if (syn.chairSeatId) {
        const focusBtn = makeEl('button', 'btn btn-secondary btn-xs', '查看原会话')
        focusBtn.type = 'button'
        focusBtn.addEventListener('click', () => requestFocusSeat(room.id, syn.chairSeatId, syn.chairLabel))
        box.append(focusBtn)
      }
      mdEl.append(box)
    } else {
      mdEl.append(makeEl('span', 'msg-duration', DOING_LABELS[syn.doing] || '正在整理五段式总结…'))
    }
    card.append(mdEl)
  } else if (syn.error && !finalMarkdown) {
    const box = makeEl('div', 'msg-state-box is-danger')
    box.append(makeEl('span', '', `总结生成失败：${syn.error}`))
    const errActions = makeEl('div', 'msg-actions')
    const chairCfg = syn.chairSeatId ? getSeatConfig(room, syn.chairSeatId) : null
    if (chairCfg?.sessionId) {
      const focusBtn = makeEl('button', 'btn btn-secondary btn-xs', '查看席位会话')
      focusBtn.type = 'button'
      focusBtn.addEventListener('click', () => requestFocusSeat(room.id, syn.chairSeatId, syn.chairLabel))
      errActions.append(focusBtn)
    }
    if (!room.archived && !isRoomAnyRunning(state.rounds) && !getOtherActiveRoom()) {
      const retryBtn = makeEl('button', 'btn btn-secondary btn-xs', '重新生成总结')
      retryBtn.type = 'button'
      retryBtn.addEventListener('click', () => openSynthesizeDialog(round.roundNo))
      errActions.append(retryBtn)
    }
    if (errActions.childNodes.length > 0) box.append(errActions)
    card.append(box)
  } else if (finalMarkdown) {
    const mdEl = makeEl('div', 'md-content')
    renderMarkdownInto(mdEl, finalMarkdown)
    card.append(mdEl)

    // Built-in read-only Markdown copy box (select + Ctrl+C / Cmd+C)
    const copyBox = makeEl('div', 'copy-box')
    const copyHead = makeEl('div', 'copy-box-head')
    const hint = makeEl('span', 'copy-box-hint', '可复制原文（点击右侧全选后按 Ctrl+C / ⌘C 复制）')
    const selectBtn = makeEl('button', 'btn btn-secondary btn-xs', '一键全选 Markdown')
    selectBtn.type = 'button'

    const textarea = document.createElement('textarea')
    textarea.className = 'copy-textarea'
    textarea.readOnly = true
    textarea.value = finalMarkdown
    textarea.setAttribute('aria-label', '五段式总结 Markdown 原文')

    selectBtn.addEventListener('click', () => {
      textarea.focus()
      textarea.select()
      hint.textContent = '已全选，现在按 Ctrl+C（Mac 按 ⌘C）即可复制'
    })

    copyHead.append(hint, selectBtn)
    copyBox.append(copyHead, textarea)
    card.append(copyBox)
  } else if (syn.bodyId) {
    card.append(makeEl('div', 'msg-state-box', '正在加载总结正文…'))
  }

  return card
}

function renderTimeline(shouldAutoScroll = false) {
  const room = state.room
  if (!room) return

  const stickBottom = shouldAutoScroll || isNearBottom(el.timeline)
  const frag = document.createDocumentFragment()

  if (!Array.isArray(state.rounds) || state.rounds.length === 0) {
    const empty = makeEl('div', 'timeline-empty')
    empty.append(
      makeEl('div', 'timeline-empty-title', '圆桌已准备好'),
      makeEl(
        'div',
        'timeline-empty-desc',
        room.mode === 'review'
          ? '本房为严肃评审模式：第 1 轮各席位将独立盲答，互相看不到内容，待全部答完或提前亮牌后再统一公开。'
          : '本房为自由讨论模式：各位席位会并发作答并实时输出，你可以随时插话或 @ 某位席位追问。',
      ),
    )
    if (!room.archived) {
      const startBtn = makeEl(
        'button',
        'btn btn-primary',
        room.mode === 'review' ? '开始第 1 轮（独立盲答）' : '开始第 1 轮讨论',
      )
      startBtn.type = 'button'
      startBtn.addEventListener('click', () => startInitialRound())
      empty.append(startBtn)
    }
    frag.append(empty)
  } else {
    for (const round of state.rounds) {
      const section = makeEl('section', 'round-block')
      section.dataset.roundNo = String(round.roundNo)

      // Round divider
      const divider = makeEl('div', 'round-divider')
      const pill = makeEl('div', 'round-divider-pill')
      const kindLabel = ROUND_KIND_LABELS[round.kind] || (round.blind ? '独立盲答' : '讨论')
      const verTag = round.briefVersion ? ` · 议题 v${round.briefVersion}` : ''
      pill.append(makeEl('span', '', `第 ${round.roundNo} 轮 · ${kindLabel}${verTag}`))

      if (round.settledOutcome) {
        const out = OUTCOME_LABELS[round.settledOutcome] || { text: round.settledOutcome, cls: 'pill-subtle' }
        pill.append(makeEl('span', `pill ${out.cls}`, out.text))
      } else if (isRoundRunning(round)) {
        pill.append(makeEl('span', 'pill pill-teal', '进行中'))
      }

      divider.append(pill)
      section.append(divider)

      // Host prompt if present
      if (round.userPrompt && String(round.userPrompt).trim()) {
        const hostBox = makeEl('div', 'host-prompt')
        hostBox.append(
          makeEl('div', 'host-prompt-head', '你 · 主持人'),
          makeEl('div', 'host-prompt-text', round.userPrompt),
        )
        section.append(hostBox)
      }

      // Live seat activity strip while round is running
      const seats = Array.isArray(round.seats) ? round.seats : []
      if (isRoundRunning(round) && seats.length > 0) {
        const strip = makeEl('div', 'activity-strip')
        for (const s of seats) {
          strip.append(buildActivityChip(room.id, round.roundNo, s))
        }
        section.append(strip)
      }

      // Seat cards
      const isRecentRound = round.roundNo >= Math.max(1, state.rounds.length - 1)
      for (const s of seats) {
        if (s.visibility === 'hidden') {
          section.append(buildBlindCard(room, round, s))
        } else {
          section.append(buildRevealedCard(room, round, s, isRecentRound))
        }
      }

      // Synthesis card
      const synCard = buildSynthesisCard(room, round)
      if (synCard) section.append(synCard)

      frag.append(section)
    }
  }

  el.timelineInner.replaceChildren(frag)
  if (stickBottom) scrollTimelineToBottom()
}

function findByDataset(root, attr, expected) {
  const nodes = root.querySelectorAll(`[data-${attr}]`)
  for (const node of nodes) {
    if (node.getAttribute(`data-${attr}`) === expected) return node
  }
  return null
}

// Targeted streaming patch (zero full re-render, zero flicker)
function flushStreamUpdates() {
  state.streamRafId = null
  const keys = Array.from(state.pendingStreamKeys)
  state.pendingStreamKeys.clear()
  if (keys.length === 0) return

  const stickBottom = isNearBottom(el.timeline)
  let needsFullRender = false

  for (const key of keys) {
    const target = findByDataset(el.timelineInner, 'stream-target', key)
    if (!target) {
      needsFullRender = true
      continue
    }
    const text = state.streamBuffers.get(key) || ''
    renderMarkdownInto(target, text)
    target.append(makeEl('span', 'streaming-caret'))
  }

  if (needsFullRender) {
    renderTimeline(stickBottom)
  } else if (stickBottom) {
    el.timeline.scrollTop = el.timeline.scrollHeight
  }
}

function scheduleStreamPatch(key) {
  state.pendingStreamKeys.add(key)
  if (state.streamRafId == null) {
    state.streamRafId = requestAnimationFrame(flushStreamUpdates)
  }
}

// ===========================
// Rendering: Composer & Stage Actions
// ===========================

function detectAllMentions(text) {
  if (!state.room || !text) return { active: [], muted: [] }
  const allSeats = Array.isArray(state.room.seats) ? state.room.seats : []
  // Match longest labels across ALL seats first (including muted) so "@Codex 2" never falls through to "@Codex"
  const sorted = [...allSeats].sort((a, b) => (b.label || '').length - (a.label || '').length)
  let remaining = text
  const active = []
  const muted = []
  const seen = new Set()
  for (const seat of sorted) {
    const label = (seat.label || '').trim()
    if (!label) continue
    const token = `@${label}`
    if (remaining.includes(token) && !seen.has(seat.seatId)) {
      seen.add(seat.seatId)
      if (seat.muted) muted.push(seat)
      else active.push(seat)
      remaining = remaining.split(token).join(' ')
    }
  }
  return { active, muted }
}

function detectMentions(text) {
  return detectAllMentions(text).active
}

function invalidateConflictDraft() {
  if (!state.pendingConflictDraft) return
  state.pendingConflictDraft = null
  renderStageActions()
}

function renderTargetPills() {
  const room = state.room
  if (!room || room.archived) {
    el.targetBar.hidden = true
    return
  }
  el.targetBar.hidden = false

  const seats = Array.isArray(room.seats) ? room.seats : []
  const unmuted = seats.filter((s) => !s.muted)
  const allSelected = unmuted.length > 0 && unmuted.every((s) => state.selectedTargetSeatIds.has(s.seatId))

  const frag = document.createDocumentFragment()

  const allBtn = makeEl('button', 'seat-pill', '全选')
  allBtn.type = 'button'
  allBtn.dataset.selected = String(allSelected)
  allBtn.disabled = unmuted.length === 0
  allBtn.addEventListener('click', () => {
    state.selectedTargetSeatIds = new Set(unmuted.map((s) => s.seatId))
    state.targetSelectionInvalidated = false
    invalidateConflictDraft()
    renderTargetPills()
  })
  frag.append(allBtn)

  for (const seat of seats) {
    const btn = makeEl('button', 'seat-pill')
    btn.type = 'button'
    btn.disabled = Boolean(seat.muted)
    btn.dataset.selected = String(!seat.muted && state.selectedTargetSeatIds.has(seat.seatId))
    btn.append(
      createAgentIcon(seat.agent, 13),
      makeEl('span', '', seat.muted ? `${seat.label}（已静音）` : seat.label),
    )
    btn.addEventListener('click', () => {
      if (seat.muted) return
      if (state.selectedTargetSeatIds.has(seat.seatId)) {
        if (state.selectedTargetSeatIds.size === 1) {
          // Clicking the sole selected seat restores all unmuted seats
          state.selectedTargetSeatIds = new Set(unmuted.map((s) => s.seatId))
        } else {
          state.selectedTargetSeatIds.delete(seat.seatId)
        }
      } else {
        state.selectedTargetSeatIds.add(seat.seatId)
      }
      state.targetSelectionInvalidated = false
      invalidateConflictDraft()
      renderTargetPills()
    })
    frag.append(btn)
  }

  el.targetPills.replaceChildren(frag)
  updateMentionHint()
}

function updateMentionHint() {
  const { active, muted } = detectAllMentions(el.composerInput.value)
  if (active.length > 0) {
    const extra = muted.length > 0 ? `（已忽略静音席位 @${muted.map((s) => s.label).join('、')}）` : ''
    el.mentionHint.textContent = `已识别 @${active.map((s) => s.label).join('、')}，将仅向这 ${active.length} 位提问${extra}`
    el.mentionHint.hidden = false
  } else if (muted.length > 0) {
    el.mentionHint.textContent = `@${muted.map((s) => s.label).join('、')} 当前已静音，请先取消静音或改 @ 其他席位`
    el.mentionHint.hidden = false
  } else {
    el.mentionHint.hidden = true
  }
}

function renderStageActions() {
  const room = state.room
  if (!room) return

  const left = makeEl('div', 'stage-actions-left')
  const right = makeEl('div', 'stage-actions-right')

  if (room.archived) {
    left.append(makeEl('span', 'stage-actions-hint', '该圆桌已归档，目前为只读查阅状态。'))
    const delBtn = makeEl('button', 'btn btn-danger-ghost btn-xs', '删除记录')
    delBtn.type = 'button'
    delBtn.addEventListener('click', () => promptDeleteRoom())
    right.append(delBtn)
    el.stageActions.replaceChildren(left, right)
    el.composerWrap.hidden = true
    el.interruptBar.hidden = true
    el.queuedBar.hidden = true
    return
  }

  el.composerWrap.hidden = false
  const runningRound = getRunningRound()
  const mainRunning = runningRound && isMainRoundRunning(runningRound)
  const pendingExec = runningRound && !mainRunning ? getPendingExecTask(runningRound) : null
  const latestRound = getLatestRound()
  const anyRunning = isRoomAnyRunning(state.rounds)
  const otherActive = getOtherActiveRoom()
  const reachedCap = Boolean(room.maxRounds && (room.lastRoundNo || state.rounds.length) >= room.maxRounds)

  if (otherActive) {
    left.append(makeEl('span', 'stage-actions-hint', `「${otherActive.title}」正在进行中，结束后可在此房发起新一轮`))
    const jumpBtn = makeEl('button', 'btn btn-secondary btn-xs', '去看看')
    jumpBtn.type = 'button'
    jumpBtn.addEventListener('click', () => send({ type: 'room:open', roomId: otherActive.id }))
    right.append(jumpBtn)
    el.stageActions.replaceChildren(left, right)
    el.composerWrap.hidden = false
    el.btnSend.disabled = true
    el.interruptBar.hidden = true
    el.queuedBar.hidden = true
    return
  }

  el.btnSend.disabled = reachedCap

  if (mainRunning) {
    const seats = runningRound.seats || []
    const doneCount = seats.filter((s) => isReplyDoneStatus(s.replyStatus)).length
    if (runningRound.blind) {
      const revealBtn = makeEl('button', 'btn btn-primary btn-sm', '提前亮牌')
      revealBtn.type = 'button'
      revealBtn.addEventListener('click', () => {
        openConfirmDialog({
          title: '确认提前亮牌？',
          message: `将停止第 ${runningRound.roundNo} 轮仍在作答的席位，并立刻公开目前已答完的 ${doneCount} 位席位内容。`,
          confirmText: '立刻亮牌',
          danger: false,
          onConfirm: () => {
            send({ type: 'round:reveal', roomId: room.id, roundNo: runningRound.roundNo })
          },
        })
      })
      left.append(revealBtn)
    }

    const stopBtn = makeEl('button', 'btn btn-danger-soft btn-sm', '停止本轮')
    stopBtn.type = 'button'
    stopBtn.addEventListener('click', () => {
      send({ type: 'exec:stop', roomId: room.id, roundNo: runningRound.roundNo })
    })
    left.append(stopBtn)

    right.append(makeEl('span', 'stage-actions-hint', `第 ${runningRound.roundNo} 轮进行中：已答 ${doneCount}/${seats.length}`))
  } else if (pendingExec) {
    const stopExecBtn = makeEl(
      'button',
      'btn btn-danger-soft btn-sm',
      pendingExec.kind === 'synthesis' ? '停止总结' : '停止重试',
    )
    stopExecBtn.type = 'button'
    stopExecBtn.addEventListener('click', () => {
      const payload = { type: 'exec:stop', roomId: room.id, roundNo: runningRound.roundNo }
      if (pendingExec.execId) payload.execId = pendingExec.execId
      send(payload)
    })
    left.append(stopExecBtn)
    right.append(
      makeEl(
        'span',
        'stage-actions-hint',
        pendingExec.kind === 'synthesis' ? '正在生成五段式总结…' : '正在重试单个席位…',
      ),
    )
  } else if (!latestRound) {
    const startBtn = makeEl(
      'button',
      'btn btn-primary btn-sm',
      room.mode === 'review' ? '开始第 1 轮（独立盲答）' : '开始第 1 轮讨论',
    )
    startBtn.type = 'button'
    startBtn.addEventListener('click', () => startInitialRound())
    left.append(startBtn)
    right.append(makeEl('span', 'stage-actions-hint', '也可直接在下方输入问题发出第 1 轮'))
  } else {
    const revealedSeats = (latestRound.seats || []).filter(
      (s) => s.visibility !== 'hidden' && isReplyDoneStatus(s.replyStatus),
    )
    const syn = normalizeSynthesis(latestRound.synthesis, room)
    const hasFinishedSyn = Boolean(syn && syn.bodyId)

    if (revealedSeats.length >= 2 && !reachedCap) {
      const crossBtn = makeEl('button', 'btn btn-secondary btn-sm', '发起匿名交叉质疑')
      crossBtn.type = 'button'
      crossBtn.disabled = anyRunning
      crossBtn.addEventListener('click', () => startCrossExamRound())
      left.append(crossBtn)
    }

    if (revealedSeats.length >= 1 && !hasFinishedSyn) {
      const synthBtn = makeEl('button', 'btn btn-primary btn-sm', '生成五段式总结')
      synthBtn.type = 'button'
      synthBtn.disabled = anyRunning
      synthBtn.addEventListener('click', () => openSynthesizeDialog(latestRound.roundNo))
      left.append(synthBtn)
    }

    if (reachedCap) {
      right.append(
        makeEl(
          'span',
          'stage-actions-hint',
          hasFinishedSyn
            ? `已达到本房 ${room.maxRounds} 轮上限并完成总结，可归档或新建圆桌`
            : `已达到本房 ${room.maxRounds} 轮上限，建议点击「生成五段式总结」收束`,
        ),
      )
    } else if (hasFinishedSyn) {
      right.append(makeEl('span', 'stage-actions-hint', '本轮已生成总结，仍可继续提问开启下一轮'))
    } else {
      right.append(makeEl('span', 'stage-actions-hint', '随时可继续追问或发起下一轮'))
    }
  }

  el.stageActions.replaceChildren(left, right)

  // Optional blind toggle in composer (useful when starting custom follow-up rounds)
  el.blindToggleWrap.hidden = reachedCap
  el.composerInput.disabled = reachedCap
  el.composerInput.placeholder = reachedCap
    ? `本房已达到 ${room.maxRounds} 轮上限，请生成五段式总结或新建圆桌继续讨论`
    : '输入问题或追问，支持 @席位名 单独提问（Enter 发送，Shift+Enter 换行）'

  // Conflict & queued banners
  const roomBusy = Boolean(runningRound || hasUnsettledStop(state.rounds) || state.index.activeRoomId === room.id)
  if (state.pendingConflictDraft && roomBusy) {
    el.interruptBar.hidden = false
    el.interruptBarTitle.textContent = runningRound
      ? `第 ${runningRound.roundNo} 轮还在进行中，要怎么处理新问题？`
      : '上一轮正在确认停止，要怎么处理新问题？'
    el.interruptBarPreview.textContent = `“${stripMarkdownPreview(state.pendingConflictDraft.text, 60)}”`
    el.btnInterruptNow.hidden = !runningRound
  } else {
    el.interruptBar.hidden = true
    if (!roomBusy) state.pendingConflictDraft = null
  }

  if (state.queuedPrompt && state.queuedPrompt.roomId === room.id) {
    el.queuedBar.hidden = false
    el.queuedBarPreview.textContent = `“${stripMarkdownPreview(state.queuedPrompt.text, 64)}”`
  } else {
    el.queuedBar.hidden = true
  }
}

// ===========================
// Rendering: Right Inspector
// ===========================

function renderInspector() {
  const room = state.room
  if (!room) {
    el.inspectorBody.replaceChildren(makeEl('div', 'inspector-empty', '打开或新建一个圆桌后，可在这里管理席位与查看本房规则。'))
    return
  }

  const frag = document.createDocumentFragment()

  // Section 1: Seats
  const seatsSection = makeEl('div', 'inspector-section')
  seatsSection.append(makeEl('div', 'inspector-section-title', `参与席位（${(room.seats || []).length} 位）`))

  for (const seat of room.seats || []) {
    const latest = getSeatLatestState(seat.seatId)
    const act = seat.muted ? { text: '已静音', dot: 'muted' } : seatActivityLabel(latest)
    const agentInfo = getAgentInfo(seat.agent)

    const card = makeEl('div', 'seat-card')
    card.dataset.muted = String(Boolean(seat.muted))
    card.dataset.inspectorSeat = seat.seatId

    const top = makeEl('div', 'seat-card-top')
    const nameWrap = makeEl('div', 'seat-card-name')
    const iconWrap = makeEl('span', 'seat-card-icon-wrap')
    iconWrap.append(createAgentIcon(seat.agent, 14))
    nameWrap.append(iconWrap, makeEl('span', 'seat-card-name-text', seat.label || seat.seatId))

    const statusPill = makeEl('span', 'pill pill-subtle')
    if (act.dot === 'attention') statusPill.className = 'pill pill-warning'
    else if (act.dot === 'danger') statusPill.className = 'pill pill-danger'
    else if (act.dot === 'success') statusPill.className = 'pill pill-success'
    statusPill.append(makeEl('span', `status-dot ${act.dot}`), makeEl('span', '', act.text))
    top.append(nameWrap, statusPill)

    const specParts = [agentInfo?.name || seat.agent || 'Agent']
    if (seat.model) specParts.push(seat.model)
    if (seat.effort) specParts.push(seat.effort)
    if (seat.role) specParts.push(`角色: ${seat.role}`)
    const spec = makeEl('div', 'seat-card-spec', specParts.join(' · '))

    card.append(top, spec)

    if (seat.personaPrompt) {
      card.append(makeEl('div', 'seat-card-persona', `人设：${seat.personaPrompt}`))
    }

    const guardText =
      seat.guardLabel || (room.toolPolicy === 'scoped_review' ? '只读模式 + 项目路径检查' : '仅看题面（禁用外部工具）')
    card.append(makeEl('div', 'seat-card-guard', `防护：${guardText}`))

    const actions = makeEl('div', 'seat-card-actions')
    if (!room.archived) {
      const muteBtn = makeEl('button', 'btn btn-ghost btn-xs', seat.muted ? '恢复发言' : '静音')
      muteBtn.type = 'button'
      muteBtn.addEventListener('click', () => {
        send({ type: 'seat:toggle_mute', roomId: room.id, seatId: seat.seatId, muted: !seat.muted })
      })
      actions.append(muteBtn)
    }

    const focusBtn = makeEl('button', 'btn btn-ghost btn-xs', '查看原会话')
    focusBtn.type = 'button'
    focusBtn.disabled = !seat.sessionId
    focusBtn.title = seat.sessionId ? '跳转到该席位对应的原始会话' : '首轮发言后将自动建立会话'
    focusBtn.addEventListener('click', () => {
      if (seat.sessionId) requestFocusSeat(room.id, seat.seatId, seat.label)
    })
    actions.append(focusBtn)

    if (!room.archived && seat.sessionId) {
      const unbindBtn = makeEl('button', 'btn btn-ghost btn-xs', '解除绑定')
      unbindBtn.type = 'button'
      unbindBtn.addEventListener('click', () => {
        openConfirmDialog({
          title: `解除「${seat.label}」的会话绑定？`,
          message: '若原会话仍在运行会先尝试停止；确认停止后将保留原会话不被删除并释放本插件拦截（未能确认停止时将保留绑定，供稍后重试）；下一轮发言时将为该席位新建干净会话。',
          confirmText: '确认解除',
          danger: false,
          onConfirm: () => {
            send({ type: 'seat:unbind', roomId: room.id, seatId: seat.seatId })
          },
        })
      })
      actions.append(unbindBtn)
    }

    card.append(actions)
    seatsSection.append(card)
  }

  frag.append(seatsSection)

  // Section 2: Room Rules & Cost
  const rulesSection = makeEl('div', 'inspector-section')
  rulesSection.append(makeEl('div', 'inspector-section-title', '本房规则与消耗'))

  const rulesCard = makeEl('div', 'rules-card')
  const addRule = (k, v) => {
    const row = makeEl('div', 'rule-row')
    row.append(makeEl('span', 'rule-key', k), makeEl('span', 'rule-val', v))
    rulesCard.append(row)
  }

  addRule('讨论模式', room.mode === 'review' ? '严肃评审（首轮盲答）' : '自由讨论')
  const shared = room.workspaceMode === 'new'
  addRule('讨论工作区', room.toolPolicy === 'scoped_review'
    ? `${shared ? '新建讨论项目' : '存量项目'} · ${room.projectName || '已绑定'}（只读）`
    : '无项目 · 仅看题面')
  addRule('共享归档', shared ? room.workspaceError || `已归档 ${(room.workspaceFiles || []).length} 个公开文件` : '未启用')
  addRule('轮次进度', `${room.lastRoundNo || state.rounds.length} / ${room.maxRounds || '不限'} 轮`)
  addRule('议题版本', `v${room.brief?.version || 1}`)

  const inT = Number(room.totals?.inputTokens || 0)
  const outT = Number(room.totals?.outputTokens || 0)
  if (inT > 0 || outT > 0) {
    addRule('Token 消耗', `输入 ${formatTokens(inT)} / 输出 ${formatTokens(outT)}`)
  }
  if (typeof room.totals?.estUsd === 'number' && Number.isFinite(room.totals.estUsd)) {
    addRule('估算费用', `$${room.totals.estUsd.toFixed(room.totals.estUsd < 0.01 ? 4 : 2)}（仅供参考）`)
  }

  const boundaryText = shared
    ? '席位只读查证（受 Agent 模式与 Kettu 权限事件边界约束）。插件在专属目录中更新题面和材料，归档已公开的回复与总结。'
    : room.toolPolicy === 'scoped_review'
      ? '席位以只读方式查证绑定项目内的代码，插件会在 Agent 只读模式及 Kettu 触发的工具/权限事件中约束写文件、命令和越界路径（非系统级物理隔离）；本插件只管理自己创建的席位会话，绝不触碰你的其他对话。'
      : '席位仅根据你给出的题目和参考材料作答，插件会在收到的工具/权限事件中拒绝工具调用并配合 Agent 只读模式；本插件只管理自己创建的席位会话，绝不触碰你的其他对话。'
  rulesCard.append(makeEl('div', 'rule-note', boundaryText))

  rulesSection.append(rulesCard)
  frag.append(rulesSection)

  el.inspectorBody.replaceChildren(frag)
}

function renderAll(shouldAutoScroll = false) {
  renderLimitsFooter()
  renderSidebar()

  const hasRoom = Boolean(state.room)
  el.welcomeView.hidden = hasRoom
  el.roomView.hidden = !hasRoom

  if (hasRoom) {
    renderStageHeader()
    renderBriefSection()
    renderTimeline(shouldAutoScroll)
    renderTargetPills()
    renderStageActions()
  }
  renderInspector()
  syncLayoutAttrs()
}

// ===========================
// User Actions & Round Dispatch
// ===========================

function getActiveTargetSeatIds(promptText) {
  const room = state.room
  if (!room) return []
  const mentioned = detectMentions(promptText)
  if (mentioned.length > 0) return mentioned.map((s) => s.seatId)
  if (state.targetSelectionInvalidated) return []
  const unmutedIds = (room.seats || []).filter((s) => !s.muted).map((s) => s.seatId)
  const selected = unmutedIds.filter((id) => state.selectedTargetSeatIds.has(id))
  return selected.length > 0 ? selected : unmutedIds
}

function startInitialRound() {
  const room = state.room
  if (!room || room.archived) return
  const targetSeatIds = getActiveTargetSeatIds('')
  if (targetSeatIds.length === 0) {
    showToast('warning', '所有席位都处于静音状态，请先在右侧栏恢复至少一位席位。')
    return
  }
  const isReview = room.mode === 'review'
  send({
    type: 'round:start',
    roomId: room.id,
    kind: isReview ? 'blind_r1' : 'discuss',
    targetSeatIds,
    blind: isReview,
    anonymize: false,
  })
}

const MAX_PROMPT_CHARS = 10000

function startCrossExamRound() {
  const room = state.room
  if (!room || room.archived) return
  const promptText = el.composerInput.value.trim()
  if (promptText.length > MAX_PROMPT_CHARS) {
    showToast('warning', `本轮问题最多 ${MAX_PROMPT_CHARS} 字，请精简后再发。`)
    return
  }
  const mentions = detectAllMentions(promptText)
  if (mentions.muted.length > 0 && mentions.active.length === 0) {
    showToast('warning', `你 @ 的席位（${mentions.muted.map((s) => s.label).join('、')}）当前已静音，请先取消静音或改选其他席位。`)
    return
  }
  const targetSeatIds = getActiveTargetSeatIds(promptText)
  if (targetSeatIds.length < 2) {
    showToast('warning', '匿名交叉质疑至少需要选择 2 位未静音席位。')
    return
  }
  const payload = {
    type: 'round:start',
    roomId: room.id,
    kind: 'cross_exam',
    targetSeatIds,
    blind: true,
    anonymize: true,
  }
  if (promptText) {
    payload.userPrompt = promptText
    state.inFlightDirect = {
      roomId: room.id,
      text: promptText,
      prevRoundNo: room.lastRoundNo || state.rounds.length,
    }
    el.composerInput.value = ''
    autoResizeTextarea(el.composerInput)
    updateMentionHint()
  }
  send(payload)
}

function dispatchComposerPrompt({
  text,
  targetSeatIds,
  blind,
  interruptRunning = false,
  room = state.room,
  rounds = state.rounds,
}) {
  if (!room || room.archived) return
  const isFirstReview = (rounds?.length || 0) === 0 && room.mode === 'review'
  const useBlind = isFirstReview ? true : Boolean(blind)
  const payload = {
    type: 'round:start',
    roomId: room.id,
    kind: isFirstReview ? 'blind_r1' : 'discuss',
    targetSeatIds,
    userPrompt: text,
    blind: useBlind,
    anonymize: false,
  }
  if (interruptRunning) payload.interruptRunning = true
  send(payload)
}

function handleSendClick() {
  const room = state.room
  if (!room || room.archived) return
  if (getOtherActiveRoom()) {
    showToast('warning', '请先等待另一场正在进行的圆桌结束。')
    return
  }
  if (room.maxRounds && (room.lastRoundNo || state.rounds.length) >= room.maxRounds) {
    showToast('warning', `已达到本房 ${room.maxRounds} 轮上限，请生成五段式总结或新建圆桌。`)
    return
  }
  const text = el.composerInput.value.trim()
  if (!text) return
  if (text.length > MAX_PROMPT_CHARS) {
    showToast('warning', `本轮问题最多 ${MAX_PROMPT_CHARS} 字，请精简后再发。`)
    return
  }

  const mentions = detectAllMentions(text)
  if (mentions.muted.length > 0 && mentions.active.length === 0) {
    showToast('warning', `你 @ 的席位（${mentions.muted.map((s) => s.label).join('、')}）当前已静音，请先取消静音或改 @ 其他席位。`)
    return
  }

  const targetSeatIds = getActiveTargetSeatIds(text)
  if (targetSeatIds.length === 0) {
    showToast(
      'warning',
      state.targetSelectionInvalidated
        ? '之前选择的发言对象已静音或失效，请先重新勾选发言对象后再发送。'
        : '没有可发言的席位，请先取消静音。',
    )
    return
  }

  const blind = el.composerBlindToggle.checked
  const runningRound = getRunningRound()

  if (runningRound || hasUnsettledStop(state.rounds) || state.index.activeRoomId === room.id) {
    state.pendingConflictDraft = { text, targetSeatIds, blind }
    renderStageActions()
    return
  }

  state.inFlightDirect = {
    roomId: room.id,
    text,
    prevRoundNo: room.lastRoundNo || state.rounds.length,
  }
  el.composerInput.value = ''
  autoResizeTextarea(el.composerInput)
  updateMentionHint()
  dispatchComposerPrompt({ text, targetSeatIds, blind, interruptRunning: false })
}

function handleMentionSeat(seatId) {
  const room = state.room
  if (!room || room.archived) return
  const seat = getSeatConfig(room, seatId)
  if (!seat) return
  if (seat.muted) {
    showToast('warning', `「${seat.label}」当前已静音，请先在右侧栏点击「恢复发言」。`)
    return
  }
  state.selectedTargetSeatIds = new Set([seat.seatId])
  state.targetSelectionInvalidated = false
  const tag = `@${seat.label} `
  if (!detectMentions(el.composerInput.value).some((s) => s.seatId === seat.seatId)) {
    el.composerInput.value = `${tag}${el.composerInput.value}`
  }
  invalidateConflictDraft()
  renderTargetPills()
  autoResizeTextarea(el.composerInput)
  el.composerInput.focus()
}

function autoResizeTextarea(ta) {
  ta.style.height = 'auto'
  ta.style.height = `${Math.min(ta.scrollHeight, 156)}px`
}

// ===========================
// Dialogs: Create New Roundtable
// ===========================

function buildDefaultCreateSeats(template) {
  const agents = Array.isArray(state.catalog.agents) ? state.catalog.agents : []
  const ready = agents.filter((a) => a.state === 'ready')
  const pool = ready.length > 0 ? ready : agents
  const personas = template?.personas || TEMPLATES[0].personas

  const count = pool.length >= 3 ? 3 : 2
  const seats = []
  const usedCounts = new Map()

  for (let i = 0; i < count; i += 1) {
    const agent = pool.length > 0 ? pool[i % pool.length] : null
    const agentId = agent?.id || ''
    const baseName = agent?.name || agentId || `席位 ${i + 1}`
    const seen = (usedCounts.get(baseName) || 0) + 1
    usedCounts.set(baseName, seen)

    const models = agent?.models || []
    const firstModel = models[0] || null
    const efforts = firstModel?.efforts || []
    const defaultEffort = efforts.includes('high')
      ? 'high'
      : efforts.includes('medium')
        ? 'medium'
        : efforts[0] || ''

    seats.push({
      label: seen > 1 ? `${baseName} ${seen}` : baseName,
      agent: agentId,
      model: firstModel?.id || '',
      effort: defaultEffort,
      role: '',
      personaPrompt: personas[i] || '',
    })
  }

  return seats
}

function getRadioValue(name) {
  const checked = el.createForm.querySelector(`input[name="${name}"]:checked`)
  return checked ? checked.value : ''
}

function setRadioValue(name, value) {
  const target = el.createForm.querySelector(`input[name="${name}"][value="${value}"]`)
  if (target) target.checked = true
}

function renderCreateProjectPicker() {
  const projects = state.catalog.projects || []

  if (projects.length === 0) {
    if (state.createProjectKey) state.createProjectInvalidated = true
    state.createProjectKey = ''
    el.createProjectPicker.replaceChildren(makeEl('div', 'readonly-pill-box', '暂无可绑定的本地项目'))
    el.createProjectHint.textContent = '可改选「无项目」或「新建讨论项目」，也可以先在 Kettu 侧边栏添加项目。'
    return
  }

  if (!state.createProjectInitialized) {
    state.createProjectInitialized = true
    state.createProjectInvalidated = false
    state.createProjectKey = projects[0].projectKey
  } else if (state.createProjectKey && !projects.some((p) => p.projectKey === state.createProjectKey)) {
    // Previously chosen project vanished: never silently rebind to a different directory
    state.createProjectKey = ''
    state.createProjectInvalidated = true
  }

  const currentProj = projects.find((p) => p.projectKey === state.createProjectKey) || null
  const trigger = makeEl('button', 'picker-trigger')
  trigger.type = 'button'
  trigger.setAttribute('aria-haspopup', 'listbox')
  trigger.setAttribute('aria-expanded', 'false')
  trigger.title = currentProj ? currentProj.projectPath || currentProj.projectName || currentProj.projectKey : '请选择要绑定只读的本地项目'

  const main = makeEl('span', 'picker-trigger-main')
  main.append(
    makeEl(
      'span',
      currentProj ? 'picker-trigger-label' : 'picker-trigger-label is-placeholder',
      currentProj ? currentProj.projectName || currentProj.projectKey : '请重新选择本地项目',
    ),
  )

  const caret = makeEl('span', 'picker-caret')
  caret.append(createUiIcon('chevron-down', 13))
  trigger.append(main, caret)

  trigger.addEventListener('click', () => {
    const opts = projects.map((p) => ({
      value: p.projectKey,
      label: p.projectName || p.projectKey,
      sub: p.projectPath || '',
      group: '本地项目',
      searchText: `${p.projectName || ''} ${p.projectKey || ''} ${p.projectPath || ''}`.toLowerCase(),
    }))
    openPopoverPicker({
      triggerEl: trigger,
      options: opts,
      selectedValue: state.createProjectKey,
      searchable: projects.length > 4,
      searchPlaceholder: '搜索项目名称或路径…',
      emptyText: '没有找到匹配的项目',
      minWidth: 320,
      onSelect: (val) => {
        state.createProjectKey = val
        state.createProjectInvalidated = false
        renderCreateProjectPicker()
      },
    })
  })

  el.createProjectPicker.replaceChildren(trigger)
  el.createProjectHint.textContent = state.createProjectInvalidated
    ? '原选项目已不在列表中，请重新确认要绑定只读的本地项目。'
    : '席位只允许在所选项目内只读查看文件与搜索代码。'
}

function syncCreateWorkspace() {
  const mode = getRadioValue('create-workspace')
  const root = state.catalog.workspaceRoot
  el.createProjectWrap.hidden = mode !== 'existing'
  if (mode === 'existing') renderCreateProjectPicker()
  el.workspaceSetup.hidden = mode !== 'new' || Boolean(root)
  el.workspaceConfigured.hidden = mode !== 'new' || !root
  el.workspaceLocation.textContent = root ? `在 ${root} 下新建 rt-xxxx… 随机目录。显示名只用于侧边栏。` : ''
  const blocked = Boolean(state.workspaceRequest) || !el.workspaceSetup.hidden
  el.btnCreateOnly.disabled = blocked
  el.btnCreateStart.disabled = blocked || Boolean(state.index.activeRoomId)
}

function showWorkspaceStatus(status, message, projectName) {
  const waiting = status === 'naming' || status === 'confirming'
  el.createDialogBody.inert = true
  el.createFooter.hidden = true
  el.workspacePending.hidden = false
  el.workspaceStatus.textContent = status === 'naming' ? '第 1 席位正在生成项目名称…'
    : status === 'confirming' ? `请在 Kettu 中确认添加项目「${projectName}」…`
      : (projectName ? `「${projectName}」` : '') + message
  el.workspaceCancel.hidden = !waiting
  for (const button of [el.workspaceRetry, el.workspaceNone, el.workspaceEdit]) button.hidden = waiting
  syncCreateWorkspace()
}

function clearWorkspaceRequest(cancel = true) {
  if (!state.workspaceRequest) return
  if (cancel) send({ type: 'workspace:cancel', requestId: state.workspaceRequest.requestId })
  state.workspaceRequest = null
  el.createDialogBody.inert = false
  el.createFooter.hidden = false
  el.workspacePending.hidden = true
  syncCreateWorkspace()
}

function submitWorkspaceRequest() {
  const payload = state.workspaceRequest
  showWorkspaceStatus(payload.projectName ? 'confirming' : 'naming', '', payload.projectName)
  send(payload)
}

function renderCreateTemplates() {
  const frag = document.createDocumentFragment()
  for (const tpl of TEMPLATES) {
    const btn = makeEl('button', 'create-tpl-btn')
    btn.type = 'button'
    btn.dataset.active = String(state.activeTemplateId === tpl.id)
    btn.append(makeCheckBadge(), makeEl('strong', '', tpl.title), makeEl('small', '', tpl.tag))
    btn.addEventListener('click', () => applyCreateTemplate(tpl.id))
    frag.append(btn)
  }
  el.createTemplatePills.replaceChildren(frag)
}

function applyCreateTemplate(templateId) {
  const tpl = TEMPLATES.find((t) => t.id === templateId) || TEMPLATES[0]
  state.activeTemplateId = tpl.id
  setRadioValue('create-mode', tpl.mode)
  setRadioValue('create-workspace', tpl.workspaceMode)
  setRadioValue('create-max-rounds', String(tpl.maxRounds))
  el.createTopic.placeholder = tpl.topicPlaceholder
  syncCreateWorkspace()

  // Update personas while preserving user's chosen agents/models
  if (state.createSeats.length === 0) {
    state.createSeats = buildDefaultCreateSeats(tpl)
  } else {
    state.createSeats.forEach((seat, idx) => {
      if (!seat.personaPrompt || TEMPLATES.some((t) => t.personas.includes(seat.personaPrompt))) {
        seat.personaPrompt = tpl.personas[idx] || ''
      }
    })
  }
  renderCreateTemplates()
  renderCreateSeats()
}

function isAutoGeneratedSeatLabel(label, agentObj) {
  if (!label) return true
  if (!agentObj) return false
  const names = [agentObj.name, agentObj.id].filter(Boolean)
  return names.some((n) => label === n || label.startsWith(`${n} `))
}

function buildNextAutoSeatLabel(baseName, skipIndex) {
  const existing = new Set(
    state.createSeats
      .filter((_, i) => i !== skipIndex)
      .map((s) => String(s.label || '').trim())
      .filter(Boolean),
  )
  if (!existing.has(baseName)) return baseName
  for (let n = 2; n <= 9; n += 1) {
    const candidate = `${baseName} ${n}`
    if (!existing.has(candidate)) return candidate
  }
  return baseName
}

function renderCreateSeats() {
  closeActivePopover(false)

  const agents = state.catalog.agents || []
  const roles = state.catalog.roles || []
  const limits = state.catalog.limits

  if (limits?.atOnce != null && state.createSeats.length > limits.atOnce) {
    el.createSeatsLimitHint.textContent = `提示：当前并发上限为 ${limits.atOnce}，建议减少席位数。`
  } else {
    el.createSeatsLimitHint.textContent = '建议搭配 2–3 位不同 Agent，观点更有对比价值'
  }

  el.btnAddSeat.disabled = state.createSeats.length >= 4

  const frag = document.createDocumentFragment()
  state.createSeats.forEach((seat, idx) => {
    const card = makeEl('div', 'seat-row-card')
    const matchedAgent = agents.find((a) => a.id === seat.agent) || null
    const fallbackAgent = agents.find((a) => !a.state || a.state === 'ready') || agents[0] || null
    const agentObj = matchedAgent || fallbackAgent
    if (agentObj && seat.agent !== agentObj.id) {
      seat.agent = agentObj.id
    }

    const models = agentObj?.models || []
    if (models.length > 0 && !models.some((m) => m.id === seat.model)) {
      seat.model = models[0].id
    } else if (models.length === 0) {
      seat.model = ''
    }

    const selectedModelObj = models.find((m) => m.id === seat.model) || models[0] || null
    const efforts = selectedModelObj?.efforts || []
    if (efforts.length === 0) {
      seat.effort = ''
    } else if (!efforts.includes(seat.effort)) {
      seat.effort = efforts.includes('high') ? 'high' : efforts.includes('medium') ? 'medium' : efforts[0]
    }

    // Header: Seat N + concise ellipsis quota pill + remove button
    const head = makeEl('div', 'seat-row-head')
    const titleWrap = makeEl('div', 'seat-row-title-wrap')
    titleWrap.append(createAgentIcon(seat.agent, 15, agentObj?.harness), makeEl('span', 'seat-row-num', `席位 ${idx + 1}`))

    const headRight = makeEl('div', 'seat-row-head-right')
    if (agentObj?.limitsSummary) {
      const quotaText = `余量：${agentObj.limitsSummary}`
      const quotaEl = makeEl('span', 'seat-row-quota', quotaText)
      quotaEl.title = quotaText
      headRight.append(quotaEl)
    }
    if (state.createSeats.length > 2) {
      const rmBtn = makeEl('button', 'btn btn-ghost btn-xs', '移除')
      rmBtn.type = 'button'
      rmBtn.addEventListener('click', () => {
        state.createSeats.splice(idx, 1)
        renderCreateSeats()
      })
      headRight.append(rmBtn)
    }
    head.append(titleWrap, headRight)
    card.append(head)

    // Block A: Unified 3-column row — Agent / Harness + Model + Reasoning Effort
    const configRow = makeEl('div', 'seat-row-agent-config')

    // 1) Agent / Harness Picker
    const agentField = makeEl('div', 'seat-mini-field')
    agentField.append(makeEl('span', 'seat-mini-label', 'Agent'))
    const isAgentReady = !agentObj?.state || agentObj.state === 'ready'
    const agentStateMeta = getAgentStateMeta(agentObj?.state)
    const agentHarnessLabel = getAgentHarnessLabel(agentObj)

    if (agents.length === 0) {
      agentField.append(makeEl('div', 'readonly-pill-box', '正在加载可用 Agent…'))
    } else {
      const agentTrigger = makeEl('button', 'picker-trigger')
      agentTrigger.type = 'button'
      agentTrigger.setAttribute('aria-haspopup', 'listbox')
      agentTrigger.setAttribute('aria-expanded', 'false')
      agentTrigger.setAttribute('aria-label', `席位 ${idx + 1} Agent`)

      const tipParts = [agentObj?.name || seat.agent]
      if (agentHarnessLabel) tipParts.push(`Harness: ${agentHarnessLabel}`)
      if (!isAgentReady) tipParts.push(`状态：${agentStateMeta.label}`)
      if (agentObj?.limitsSummary) tipParts.push(`余量：${agentObj.limitsSummary}`)
      agentTrigger.title = tipParts.join(' · ')

      const aMain = makeEl('span', 'picker-trigger-main')
      aMain.append(
        createAgentIcon(seat.agent, 15, agentObj?.harness),
        makeEl('span', 'picker-trigger-label', agentObj?.name || seat.agent || '选择 Agent'),
      )
      if (!isAgentReady) {
        const stateTag = makeEl('span', 'picker-state-tag', agentStateMeta.label)
        stateTag.dataset.tone = agentStateMeta.tone
        aMain.append(stateTag)
      } else if (agentHarnessLabel) {
        aMain.append(makeEl('span', 'picker-provider-tag', agentHarnessLabel))
      }

      const aCaret = makeEl('span', 'picker-caret')
      aCaret.append(createUiIcon('chevron-down', 13))
      agentTrigger.append(aMain, aCaret)

      agentTrigger.addEventListener('click', () => {
        const agentOpts = buildAgentPickerOptions(agents)
        openPopoverPicker({
          triggerEl: agentTrigger,
          options: agentOpts,
          selectedValue: seat.agent,
          searchable: agents.length > 5,
          searchPlaceholder: `搜索 ${agents.length} 个已接入的 Agent 或 Harness…`,
          emptyText: '没有找到匹配的 Agent 或 Harness',
          minWidth: 288,
          onSelect: (chosenAgentId) => {
            if (seat.agent === chosenAgentId) return
            const prevAgent = agents.find((item) => item.id === seat.agent)
            const nextAgent = agents.find((item) => item.id === chosenAgentId)
            if (!nextAgent) return
            seat.agent = nextAgent.id
            const firstModel = nextAgent.models?.[0] || null
            seat.model = firstModel?.id || ''
            const effs = firstModel?.efforts || []
            seat.effort = effs.includes('high') ? 'high' : effs.includes('medium') ? 'medium' : effs[0] || ''
            if (isAutoGeneratedSeatLabel(seat.label, prevAgent)) {
              seat.label = buildNextAutoSeatLabel(nextAgent.name || nextAgent.id, idx)
            }
            renderCreateSeats()
          },
        })
      })
      agentField.append(agentTrigger)
    }

    // 2) Model Picker
    const modelField = makeEl('div', 'seat-mini-field')
    modelField.append(makeEl('span', 'seat-mini-label', '模型'))
    if (models.length === 0) {
      modelField.append(makeEl('div', 'readonly-pill-box', '跟随默认模型'))
    } else {
      const currentMeta = parseModelMeta(selectedModelObj)
      const modelTrigger = makeEl('button', 'picker-trigger')
      modelTrigger.type = 'button'
      modelTrigger.setAttribute('aria-haspopup', 'listbox')
      modelTrigger.setAttribute('aria-expanded', 'false')
      modelTrigger.setAttribute('aria-label', `席位 ${idx + 1} 模型`)
      modelTrigger.title = currentMeta.id

      const triggerMain = makeEl('span', 'picker-trigger-main')
      triggerMain.append(makeEl('span', 'picker-trigger-label', currentMeta.displayName))
      if (currentMeta.provider) {
        triggerMain.append(makeEl('span', 'picker-provider-tag', currentMeta.provider))
      }
      const caret = makeEl('span', 'picker-caret')
      caret.append(createUiIcon('chevron-down', 13))
      modelTrigger.append(triggerMain, caret)

      modelTrigger.addEventListener('click', () => {
        const groupedOpts = buildGroupedModelOptions(models, agentObj?.name || agentObj?.id)
        openPopoverPicker({
          triggerEl: modelTrigger,
          options: groupedOpts,
          selectedValue: seat.model,
          searchable: true,
          searchPlaceholder: `搜索 ${models.length} 个模型（如 neon、astra、deepseek）…`,
          emptyText: '没有找到匹配的模型，请换个关键词试试',
          minWidth: 330,
          onSelect: (chosenId) => {
            if (seat.model === chosenId) return
            seat.model = chosenId
            const mObj = models.find((m) => m.id === chosenId)
            const effs = mObj?.efforts || []
            if (!effs.includes(seat.effort)) {
              seat.effort = effs.includes('high') ? 'high' : effs.includes('medium') ? 'medium' : effs[0] || ''
            }
            renderCreateSeats()
          },
        })
      })
      modelField.append(modelTrigger)
    }

    // 3) Reasoning Effort Picker (uniform single-line trigger + aligned popover for any effort count)
    const effortField = makeEl('div', 'seat-mini-field')
    effortField.append(makeEl('span', 'seat-mini-label', '推理强度'))
    if (efforts.length === 0) {
      effortField.append(makeEl('div', 'readonly-pill-box', '默认强度'))
    } else {
      const effortTrigger = makeEl('button', 'picker-trigger')
      effortTrigger.type = 'button'
      effortTrigger.setAttribute('aria-haspopup', 'listbox')
      effortTrigger.setAttribute('aria-expanded', 'false')
      effortTrigger.setAttribute('aria-label', `席位 ${idx + 1} 推理强度`)
      const activeDesc = formatEffortDesc(seat.effort)
      effortTrigger.title = activeDesc ? `${formatEffortLabel(seat.effort)}（${seat.effort}）· ${activeDesc}` : `${formatEffortLabel(seat.effort)}（${seat.effort}）`

      const eMain = makeEl('span', 'picker-trigger-main')
      eMain.append(
        createEffortIcon(seat.effort, efforts, 14),
        makeEl('span', 'picker-trigger-label', formatEffortLabel(seat.effort)),
      )
      const eCaret = makeEl('span', 'picker-caret')
      eCaret.append(createUiIcon('chevron-down', 13))
      effortTrigger.append(eMain, eCaret)

      effortTrigger.addEventListener('click', () => {
        const effortOpts = efforts.map((ef) => {
          const label = formatEffortLabel(ef)
          const desc = formatEffortDesc(ef)
          return {
            value: ef,
            label,
            sub: desc ? `${ef} · ${desc}` : label !== ef ? ef : '',
            subPlain: true,
            renderIcon: () => createEffortIcon(ef, efforts, 14),
            searchText: `${label} ${ef} ${desc}`.toLowerCase(),
          }
        })
        openPopoverPicker({
          triggerEl: effortTrigger,
          options: effortOpts,
          selectedValue: seat.effort,
          searchable: false,
          emptyText: '暂无可选推理强度',
          minWidth: 256,
          align: 'right',
          onSelect: (chosenEffort) => {
            if (seat.effort === chosenEffort) return
            seat.effort = chosenEffort
            renderCreateSeats()
          },
        })
      })
      effortField.append(effortTrigger)
    }

    configRow.append(agentField, modelField, effortField)
    card.append(configRow)

    if (agentObj && !isAgentReady) {
      const notice = makeEl('div', 'seat-agent-notice', `${agentObj.name || agentObj.id}：${agentStateMeta.hint}`)
      notice.dataset.tone = agentStateMeta.tone
      card.append(notice)
    }

    // Block B: Seat Label & Kettu Role Picker
    const grid2 = makeEl('div', 'seat-row-grid')

    const labelField = makeEl('label', 'seat-mini-field')
    labelField.append(makeEl('span', 'seat-mini-label', '席位称呼（可用于 @追问）'))
    const labelInput = document.createElement('input')
    labelInput.type = 'text'
    labelInput.maxLength = 36
    labelInput.placeholder = `例如：席位 ${idx + 1}`
    labelInput.value = seat.label || ''
    labelInput.addEventListener('input', () => {
      seat.label = labelInput.value
    })
    labelField.append(labelInput)

    const roleField = makeEl('div', 'seat-mini-field')
    roleField.append(makeEl('span', 'seat-mini-label', 'Kettu 角色（可选）'))
    if (roles.length === 0) {
      roleField.append(makeEl('div', 'readonly-pill-box', '未配置可选角色'))
    } else {
      const activeRole = roles.find((r) => r.name === seat.role) || null
      const roleTrigger = makeEl('button', 'picker-trigger')
      roleTrigger.type = 'button'
      roleTrigger.setAttribute('aria-haspopup', 'listbox')
      roleTrigger.setAttribute('aria-expanded', 'false')

      const rMain = makeEl('span', 'picker-trigger-main')
      const rText = activeRole ? activeRole.title || activeRole.name : '不指定角色'
      const rLabel = makeEl('span', activeRole ? 'picker-trigger-label' : 'picker-trigger-label picker-trigger-placeholder', rText)
      rMain.append(rLabel)
      const rCaret = makeEl('span', 'picker-caret')
      rCaret.append(createUiIcon('chevron-down', 13))
      roleTrigger.append(rMain, rCaret)

      roleTrigger.addEventListener('click', () => {
        const roleOpts = [
          { value: '', label: '不指定角色', sub: '', group: '默认', searchText: '不指定角色 none' },
          ...roles.map((r) => ({
            value: r.name,
            label: r.title || r.name,
            sub: r.title && r.title !== r.name ? r.name : '',
            group: '已安装角色',
            searchText: `${r.title || ''} ${r.name || ''}`.toLowerCase(),
          })),
        ]
        openPopoverPicker({
          triggerEl: roleTrigger,
          options: roleOpts,
          selectedValue: seat.role || '',
          searchable: roles.length > 5,
          searchPlaceholder: '搜索角色名称…',
          emptyText: '未找到匹配的角色',
          minWidth: 260,
          align: 'right',
          onSelect: (val) => {
            seat.role = val
            renderCreateSeats()
          },
        })
      })
      roleField.append(roleTrigger)
    }

    grid2.append(labelField, roleField)
    card.append(grid2)

    // Block D: Persona prompt
    const personaField = makeEl('label', 'seat-mini-field')
    personaField.append(makeEl('span', 'seat-mini-label', '讨论视角 / 人设提示（可选）'))
    const personaInput = document.createElement('input')
    personaInput.type = 'text'
    personaInput.maxLength = 240
    personaInput.placeholder = '例如：重点挑边界漏洞和并发风险'
    personaInput.value = seat.personaPrompt || ''
    personaInput.addEventListener('input', () => {
      seat.personaPrompt = personaInput.value
    })
    personaField.append(personaInput)
    card.append(personaField)

    frag.append(card)
  })

  el.createSeatsList.replaceChildren(frag)
}

function rerenderCreateEvidence() {
  renderEvidenceEditorList(el.createEvidenceList, state.createEvidence, rerenderCreateEvidence)
}

function openCreateDialog(templateId = 'arch-review') {
  closeAllDrawers()
  closeActivePopover(false)
  el.createFormError.hidden = true
  el.createTitle.value = ''
  el.workspaceName.value = ''
  el.createTopic.value = ''
  el.createGoals.value = ''
  el.createConstraints.value = ''
  el.createBriefExtra.open = false
  state.createProjectKey = ''
  state.createProjectInitialized = false
  state.createProjectInvalidated = false
  state.createEvidence = []
  rerenderCreateEvidence()

  const tpl = TEMPLATES.find((t) => t.id === templateId) || TEMPLATES[0]
  state.createSeats = buildDefaultCreateSeats(tpl)
  applyCreateTemplate(tpl.id)

  const busyOther = Boolean(state.index.activeRoomId)
  el.btnCreateStart.title = busyOther ? '当前已有另一场圆桌正在运行，可先点「仅创建房间」' : ''
  if (busyOther) {
    el.createFormError.textContent = '当前已有另一场圆桌正在运行，建议先点「仅创建房间」，等那边结束后再开始第 1 轮。'
    el.createFormError.hidden = false
  }

  if (!el.dialogCreate.open) {
    el.dialogCreate.showModal()
  }
  el.createTitle.focus({ preventScroll: true })
  el.createDialogBody.scrollTop = 0
}

function submitCreateRoom(startImmediately) {
  if (state.workspaceRequest) return
  closeActivePopover(false)
  el.createFormError.hidden = true
  const showError = (msg) => {
    el.createFormError.textContent = msg
    el.createFormError.hidden = false
  }

  const topic = el.createTopic.value.trim()
  if (!topic) {
    showError('请先填写讨论题目与背景。')
    el.createTopic.focus()
    return
  }

  const mode = getRadioValue('create-mode') || 'review'
  const workspaceMode = getRadioValue('create-workspace')
  const projectKey = state.createProjectKey

  if (workspaceMode === 'new' && !state.catalog.workspaceRoot) return
  if (workspaceMode === 'existing' && !projectKey) {
    showError('请先选择一个存量项目，或改选「无项目」。')
    el.createProjectWrap.scrollIntoView({ block: 'center' })
    return
  }

  if (state.createSeats.length < 2 || state.createSeats.length > 4) {
    showError('圆桌席位需要配置 2 到 4 位。')
    return
  }

  const seatsPayload = []
  for (let i = 0; i < state.createSeats.length; i += 1) {
    const s = state.createSeats[i]
    if (!s.agent) {
      showError(`请为第 ${i + 1} 个席位选择 Agent。`)
      return
    }
    const agentInfo = getAgentInfo(s.agent)
    if (agentInfo && agentInfo.state && agentInfo.state !== 'ready') {
      const stateMeta = getAgentStateMeta(agentInfo.state)
      showError(`席位 ${i + 1} 选择的「${agentInfo.name || s.agent}」尚未就绪（${stateMeta.label}），请更换已就绪的 Agent。`)
      return
    }
    const item = {
      label: (s.label || '').trim() || `席位 ${i + 1}`,
      agent: s.agent,
    }
    if (s.model) item.model = s.model
    if (s.effort) item.effort = s.effort
    if (s.role) item.role = s.role
    if (s.personaPrompt && s.personaPrompt.trim()) item.personaPrompt = s.personaPrompt.trim()
    seatsPayload.push(item)
  }

  const rawTitle = el.createTitle.value.trim()
  const autoTitle = topic.split('\n')[0].trim().slice(0, 26)
  const title = rawTitle || autoTitle || '新圆桌讨论'

  const brief = { topic }
  const goals = el.createGoals.value.trim()
  const constraints = el.createConstraints.value.trim()
  if (goals) brief.goals = goals
  if (constraints) brief.constraints = constraints
  const cleanedEvidence = []
  for (let i = 0; i < state.createEvidence.length; i += 1) {
    const label = (state.createEvidence[i].label || '').trim()
    const content = (state.createEvidence[i].content || '').trim()
    if (!label && !content) continue
    if (!content) {
      showError(`第 ${i + 1} 条参考材料「${label}」还没有填写内容，请补充或移除。`)
      return
    }
    cleanedEvidence.push({ label: label || `材料 ${cleanedEvidence.length + 1}`, content })
  }
  if (cleanedEvidence.length > 0) brief.evidence = cleanedEvidence

  const payload = {
    type: 'room:create',
    title,
    mode,
    workspaceMode,
    toolPolicy: workspaceMode === 'none' ? 'brief_only' : 'scoped_review',
    brief,
    seats: seatsPayload,
    maxRounds: Number(getRadioValue('create-max-rounds')) || 4,
    startImmediately: Boolean(startImmediately),
  }
  if (workspaceMode === 'existing') payload.projectKey = projectKey
  if (workspaceMode === 'new') {
    payload.projectName = el.workspaceName.value.trim()
    payload.requestId = crypto.getRandomValues(new Uint32Array(4)).join('-')
    state.workspaceRequest = payload
    submitWorkspaceRequest()
    return
  }

  send(payload)
  el.dialogCreate.close()
}

// ===========================
// Dialogs: Synthesize, Archive, Confirm
// ===========================

function openSynthesizeDialog(roundNo) {
  const room = state.room
  if (!room) return
  state.synthTargetRoomId = room.id
  state.synthTargetRoundNo = roundNo
  el.synthError.hidden = true
  el.dialogSynthSub.textContent = `基于截止第 ${roundNo} 轮已公开的讨论内容，选一位当前空闲的席位整理共识、核心分歧、少数派意见、证据缺口与待拍板清单。`

  const frag = document.createDocumentFragment()
  let firstIdleId = null

  for (const seat of room.seats || []) {
    const latest = getSeatLatestState(seat.seatId)
    const busy = latest && isSeatBusyStatus(latest.sessionStatus)
    const disabled = Boolean(busy)
    if (!disabled && !firstIdleId && !seat.muted) firstIdleId = seat.seatId
    if (!disabled && !firstIdleId) firstIdleId = seat.seatId

    const card = makeEl('label', 'choice-card')
    card.dataset.disabled = String(disabled)

    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'synth-chair'
    radio.value = seat.seatId
    radio.disabled = disabled
    if (seat.seatId === firstIdleId) radio.checked = true

    const avatar = makeEl('span', 'choice-card-avatar')
    avatar.append(createAgentIcon(seat.agent, 17))

    const info = makeEl('div', 'choice-card-info')
    info.append(
      makeEl('strong', '', seat.label),
      makeEl(
        'small',
        '',
        disabled
          ? '当前正在忙碌中，暂不可担任总结主持'
          : `${getAgentInfo(seat.agent)?.name || seat.agent}${seat.model ? ` · ${seat.model}` : ''}${seat.muted ? '（已静音，但可做总结）' : ''}`,
      ),
    )

    card.append(radio, avatar, info, makeCheckBadge())
    frag.append(card)
  }

  el.synthSeatList.replaceChildren(frag)
  el.btnSynthSubmit.disabled = !firstIdleId
  if (!firstIdleId) {
    el.synthError.textContent = '当前没有空闲席位，请等本轮任务结束后再试。'
    el.synthError.hidden = false
  }
  el.dialogSynth.showModal()
}

function openArchiveDialog() {
  if (!state.room) return
  state.archiveTargetRoomId = state.room.id
  el.archiveDesc.textContent = `确认归档「${state.room.title}」？归档后房间将移入左侧「已归档」列表，讨论记录仍可随时查看。`
  el.archiveSessionsCheck.checked = true
  el.dialogArchive.showModal()
}

function openConfirmDialog({ title, message, confirmText = '确认', danger = false, onConfirm }) {
  el.dialogConfirmTitle.textContent = title
  el.confirmMessage.textContent = message
  el.btnConfirmOk.textContent = confirmText
  el.btnConfirmOk.className = danger ? 'btn btn-danger-soft' : 'btn btn-primary'
  state.confirmAction = onConfirm
  el.dialogConfirm.showModal()
}

function promptDeleteRoom() {
  if (!state.room) return
  const room = state.room
  openConfirmDialog({
    title: '删除这条圆桌记录？',
    message: `将永久删除「${room.title}」的圆桌记录与正文缓存（不会删除已保留的 Kettu 原始会话）。此操作不可撤销。`,
    confirmText: '确认删除',
    danger: true,
    onConfirm: () => {
      send({ type: 'room:delete', roomId: room.id })
    },
  })
}

function maybeDispatchQueuedPrompt(targetRoom = state.room, targetRounds = state.rounds) {
  if (
    !targetRoom ||
    targetRoom.archived ||
    !state.queuedPrompt ||
    state.queuedPrompt.roomId !== targetRoom.id ||
    state.index.activeRoomId ||
    isRoomAnyRunning(targetRounds) ||
    hasUnsettledStop(targetRounds)
  ) {
    return
  }
  const queued = state.queuedPrompt
  const prevRoundNo = targetRoom.lastRoundNo || (targetRounds?.length || 0)
  state.queuedPrompt = null
  state.inFlightQueued = { prompt: queued, prevRoundNo }
  if (state.room?.id === targetRoom.id) renderStageActions()
  if (targetRoom.maxRounds && prevRoundNo >= targetRoom.maxRounds) {
    state.inFlightQueued = null
    showToast('warning', `「${targetRoom.title}」已达到 ${targetRoom.maxRounds} 轮上限，已取消排队问题。`)
  } else {
    showToast('info', `「${targetRoom.title}」上一轮已结束，正在自动发送排队问题…`)
    dispatchComposerPrompt({
      text: queued.text,
      targetSeatIds: queued.targetSeatIds,
      blind: queued.blind,
      interruptRunning: false,
      room: targetRoom,
      rounds: targetRounds,
    })
  }
}

// ===========================
// Incoming Messages Handler
// ===========================

function handleIncoming(msg) {
  if (!msg || typeof msg !== 'object') return

  switch (msg.type) {
    case 'workspace:pending':
      if (state.workspaceRequest && msg.requestId === state.workspaceRequest.requestId) {
        if (msg.projectName) state.workspaceRequest.projectName = msg.projectName
        showWorkspaceStatus(msg.status, msg.message, msg.projectName)
      }
      break
    case 'catalog': {
      state.catalog = {
        workspaceRoot: msg.workspaceRoot || null,
        agents: Array.isArray(msg.agents) ? msg.agents : [],
        projects: Array.isArray(msg.projects) ? msg.projects : [],
        roles: Array.isArray(msg.roles) ? msg.roles : [],
        limits: msg.limits || null,
      }
      renderLimitsFooter()
      if (state.room) renderInspector()
      if (el.dialogCreate.open) {
        if (state.createSeats.length === 0 || state.createSeats.every((s) => !s.agent)) {
          const tpl = TEMPLATES.find((t) => t.id === state.activeTemplateId) || TEMPLATES[0]
          state.createSeats = buildDefaultCreateSeats(tpl)
        }
        syncCreateWorkspace()
        renderCreateSeats()
      }
      break
    }

    case 'index': {
      const prevActiveRoomId = state.index.activeRoomId
      state.index = {
        activeRoomId: msg.activeRoomId ?? null,
        rooms: Array.isArray(msg.rooms) ? msg.rooms : [],
      }

      // Drop queued state only when its own room was removed
      if (state.queuedPrompt && !state.index.rooms.some((r) => r.id === state.queuedPrompt.roomId)) {
        state.queuedPrompt = null
      }
      if (state.inFlightQueued && !state.index.rooms.some((r) => r.id === state.inFlightQueued.prompt.roomId)) {
        state.inFlightQueued = null
      }

      // If opened with params.roomId (e.g. from notification click), jump there once
      const paramRoomId = bridge?.params?.roomId
      if (
        !state.openedParamRoom &&
        paramRoomId &&
        state.room?.id !== paramRoomId &&
        state.index.rooms.some((r) => r.id === paramRoomId)
      ) {
        state.openedParamRoom = true
        send({ type: 'room:open', roomId: paramRoomId })
      }

      // If currently open room was deleted, return to welcome screen without wiping another room's queue
      if (state.room && !state.index.rooms.some((r) => r.id === state.room.id)) {
        state.roomDrafts.delete(state.room.id)
        state.room = null
        state.rounds = []
        state.pendingConflictDraft = null
        el.composerInput.value = ''
        el.composerBlindToggle.checked = false
        autoResizeTextarea(el.composerInput)
        renderAll(false)
      } else {
        renderSidebar()
        if (state.room && prevActiveRoomId !== state.index.activeRoomId) {
          renderStageActions()
          renderTimeline(false)
        }
        maybeDispatchQueuedPrompt()
      }
      break
    }

    case 'room': {
      if (state.workspaceRequest && msg.requestId === state.workspaceRequest.requestId) {
        clearWorkspaceRequest(false)
        el.dialogCreate.close()
      }
      const prevRoomId = state.room?.id || null
      const nextRoom = msg.room || null
      const nextRounds = Array.isArray(msg.rounds) ? msg.rounds : []

      if (
        state.inFlightQueued &&
        nextRoom &&
        state.inFlightQueued.prompt.roomId === nextRoom.id &&
        (nextRoom.lastRoundNo || nextRounds.length) > state.inFlightQueued.prevRoundNo
      ) {
        state.inFlightQueued = null
      }
      if (
        state.inFlightDirect &&
        nextRoom &&
        state.inFlightDirect.roomId === nextRoom.id &&
        (nextRoom.lastRoundNo || nextRounds.length) > state.inFlightDirect.prevRoundNo
      ) {
        state.inFlightDirect = null
      }

      // Ignore background broadcasts for other rooms so open dialogs or reading state are never hijacked,
      // while still allowing that background room's own queued prompt to dispatch
      if (state.room && nextRoom && nextRoom.id !== state.room.id && msg.open !== true) {
        maybeDispatchQueuedPrompt(nextRoom, nextRounds)
        break
      }

      const switchedRoom = Boolean(nextRoom && nextRoom.id !== prevRoomId)

      state.room = nextRoom
      state.rounds = nextRounds

      if (switchedRoom) {
        if (prevRoomId) {
          state.roomDrafts.set(prevRoomId, {
            text: el.composerInput.value,
            blind: Boolean(el.composerBlindToggle.checked),
            targetSeatIds: Array.from(state.selectedTargetSeatIds),
            targetSelectionInvalidated: Boolean(state.targetSelectionInvalidated),
          })
        }
        const savedDraft = state.roomDrafts.get(nextRoom.id) || null
        el.composerInput.value = savedDraft?.text || ''
        el.composerBlindToggle.checked = Boolean(savedDraft?.blind)
        autoResizeTextarea(el.composerInput)

        state.briefExpanded = false
        state.briefEditing = false
        state.pendingConflictDraft = null
        const validIds = new Set((nextRoom.seats || []).filter((s) => !s.muted).map((s) => s.seatId))
        if (savedDraft && Array.isArray(savedDraft.targetSeatIds)) {
          const restored = savedDraft.targetSeatIds.filter((id) => validIds.has(id))
          if (restored.length > 0) {
            state.selectedTargetSeatIds = new Set(restored)
            state.targetSelectionInvalidated = false
          } else if (savedDraft.targetSeatIds.length > 0 || savedDraft.targetSelectionInvalidated) {
            state.selectedTargetSeatIds = new Set()
            state.targetSelectionInvalidated = true
            if (savedDraft.text && savedDraft.text.trim()) {
              showToast('warning', '之前选中的发言对象已静音，请重新选择发言对象后再发送。')
            }
          } else {
            state.selectedTargetSeatIds = validIds
            state.targetSelectionInvalidated = false
          }
        } else {
          state.selectedTargetSeatIds = validIds
          state.targetSelectionInvalidated = false
        }
      } else if (nextRoom) {
        // Keep valid unmuted selections; if explicit selection became completely muted, require re-selection
        const validIds = new Set((nextRoom.seats || []).filter((s) => !s.muted).map((s) => s.seatId))
        const prevCount = state.selectedTargetSeatIds.size
        for (const id of Array.from(state.selectedTargetSeatIds)) {
          if (!validIds.has(id)) state.selectedTargetSeatIds.delete(id)
        }
        if (prevCount > 0 && state.selectedTargetSeatIds.size === 0) {
          state.targetSelectionInvalidated = true
        } else if (!state.targetSelectionInvalidated && state.selectedTargetSeatIds.size === 0) {
          state.selectedTargetSeatIds = validIds
        }
      }

      // Prune finished stream buffers
      if (nextRoom) {
        for (const round of nextRounds) {
          for (const seat of round.seats || []) {
            if (!isSeatBusyStatus(seat.sessionStatus) || seat.visibility === 'hidden') {
              state.streamBuffers.delete(streamKey(nextRoom.id, round.roundNo, seat.seatId, seat.execId || null))
              state.streamBuffers.delete(streamKey(nextRoom.id, round.roundNo, seat.seatId, null))
            }
          }
          const syn = normalizeSynthesis(round.synthesis, nextRoom)
          if (syn && !syn.isBusy && syn.execId) {
            state.streamBuffers.delete(streamKey(nextRoom.id, round.roundNo, syn.chairSeatId || 'chair', syn.execId))
          }
        }
      }

      renderAll(switchedRoom)
      maybeDispatchQueuedPrompt()
      break
    }

    case 'seat:activity': {
      if (!state.room || msg.roomId !== state.room.id) return
      const round = state.rounds.find((r) => r.roundNo === msg.roundNo)
      if (!round) return

      if (msg.execId && round.synthesis && round.synthesis.execId === msg.execId) {
        round.synthesis.sessionStatus = msg.sessionStatus ?? round.synthesis.sessionStatus
        round.synthesis.doing = msg.doing ?? round.synthesis.doing
        round.synthesis.waiting = msg.waiting ?? round.synthesis.waiting
        renderTimeline(false)
        renderInspector()
        return
      }

      const seat = (round.seats || []).find((s) => s.seatId === msg.seatId)
      if (!seat) return
      seat.sessionStatus = msg.sessionStatus ?? seat.sessionStatus
      seat.doing = msg.doing ?? seat.doing
      seat.waiting = msg.waiting ?? seat.waiting

      // Lightweight targeted updates where possible
      const key = `${msg.roomId}:${msg.roundNo}:${msg.seatId}`
      const oldChip = findByDataset(el.timelineInner, 'activity-chip', key)
      if (oldChip) {
        oldChip.replaceWith(buildActivityChip(msg.roomId, msg.roundNo, seat))
      }

      const oldBlind = findByDataset(el.timelineInner, 'blind-card', key)
      if (oldBlind) {
        oldBlind.replaceWith(buildBlindCard(state.room, round, seat))
      }

      renderStageHeader()
      renderStageActions()
      renderInspector()
      break
    }

    case 'seat:stream': {
      if (!state.room || msg.roomId !== state.room.id) return
      const round = state.rounds.find((r) => r.roundNo === msg.roundNo)
      const isSynthesisStream = Boolean(msg.execId && round?.synthesis && round.synthesis.execId === msg.execId)

      // Strict frontend blindness guard: never cache or display stream during blind hidden phase
      if (!isSynthesisStream && round) {
        const seat = (round.seats || []).find((s) => s.seatId === msg.seatId)
        if ((round.blind && (!seat || seat.visibility === 'hidden')) || seat?.visibility === 'hidden') {
          return
        }
      }

      const key = streamKey(msg.roomId, msg.roundNo, msg.seatId || 'chair', msg.execId || null)
      const chunk = String(msg.text ?? '')
      const nextText = msg.replace ? chunk : `${state.streamBuffers.get(key) || ''}${chunk}`
      state.streamBuffers.set(key, nextText)
      scheduleStreamPatch(key)
      break
    }

    case 'body': {
      if (!msg.bodyId) return
      state.loadingBodyIds.delete(msg.bodyId)
      state.bodyCache.set(msg.bodyId, {
        text: String(msg.text ?? ''),
        summary: msg.summary ?? null,
        stance: msg.stance ?? null,
      })
      if (state.room) renderTimeline(false)
      break
    }

    case 'toast': {
      if (msg.tone === 'danger' && state.inFlightQueued && !state.queuedPrompt) {
        state.queuedPrompt = state.inFlightQueued.prompt
        state.inFlightQueued = null
        renderStageActions()
      }
      if (
        msg.tone === 'danger' &&
        state.inFlightDirect &&
        state.room?.id === state.inFlightDirect.roomId &&
        !el.composerInput.value.trim()
      ) {
        el.composerInput.value = state.inFlightDirect.text
        autoResizeTextarea(el.composerInput)
        updateMentionHint()
      }
      state.inFlightDirect = null
      showToast(msg.tone || 'info', msg.text || '')
      break
    }

    default:
      break
  }
}

// ===========================
// Static SVG Slots & Event Wiring
// ===========================

function mountStaticIcons() {
  el.brandIconSlot?.replaceChildren(createUiIcon('roundtable', 14))
  el.btnNewRoomIcon?.replaceChildren(createUiIcon('plus', 14))
  el.briefChevron?.replaceChildren(createUiIcon('chevron-right', 13))
  el.blindPillIcon?.replaceChildren(createUiIcon('eye-off', 13))
  el.btnSendIcon?.replaceChildren(createUiIcon('send', 14))

  for (const closeBtn of [el.btnCreateClose, el.btnSynthClose, el.btnArchiveClose, el.btnConfirmClose]) {
    closeBtn?.replaceChildren(createUiIcon('close', 14))
  }

  for (const badge of document.querySelectorAll('.segment-card .choice-check-badge')) {
    badge.replaceChildren(createUiIcon('check', 11))
  }
}

function wireEvents() {
  // Sidebar & Drawer navigation
  el.btnNewRoom.addEventListener('click', () => openCreateDialog('arch-review'))
  el.btnWelcomeCreate.addEventListener('click', () => openCreateDialog('arch-review'))
  el.btnRefreshCatalog.addEventListener('click', () => {
    send({ type: 'catalog:refresh' })
    showToast('info', '正在刷新可用 Agent 与额度…')
  })

  const openLeftDrawer = () => {
    state.leftDrawerOpen = true
    state.rightDrawerOpen = false
    syncLayoutAttrs()
  }
  el.btnToggleLeft.addEventListener('click', openLeftDrawer)
  el.btnWelcomeMenu.addEventListener('click', openLeftDrawer)

  el.btnToggleRight.addEventListener('click', () => {
    if (isNarrowDesktop()) {
      state.rightDrawerOpen = !state.rightDrawerOpen
      state.leftDrawerOpen = false
    } else {
      state.rightOpen = !state.rightOpen
    }
    syncLayoutAttrs()
  })

  el.btnCloseRight.addEventListener('click', () => {
    if (isNarrowDesktop()) state.rightDrawerOpen = false
    else state.rightOpen = false
    syncLayoutAttrs()
  })

  el.backdrop.addEventListener('click', closeAllDrawers)

  window.addEventListener('resize', () => {
    if (!isMobileWidth()) state.leftDrawerOpen = false
    if (!isNarrowDesktop()) state.rightDrawerOpen = false
    syncLayoutAttrs()
  })

  // Top bar actions
  el.btnStopRoundTop.addEventListener('click', () => {
    const running = getRunningRound()
    if (!state.room || !running) return
    const payload = { type: 'exec:stop', roomId: state.room.id, roundNo: running.roundNo }
    if (!isMainRoundRunning(running)) {
      const execTask = getPendingExecTask(running)
      if (execTask?.execId) payload.execId = execTask.execId
    }
    send(payload)
  })
  el.btnArchiveRoom.addEventListener('click', openArchiveDialog)
  el.btnDeleteRoom.addEventListener('click', promptDeleteRoom)

  // Brief panel
  el.btnBriefToggle.addEventListener('click', () => {
    if (state.briefEditing) return
    state.briefExpanded = !state.briefExpanded
    renderBriefSection()
  })

  el.btnBriefEdit.addEventListener('click', openBriefEditor)

  el.btnBriefAddEvidence.addEventListener('click', () => {
    state.briefEditEvidence.push({ label: '', content: '' })
    rerenderBriefEvidence()
  })

  el.btnBriefCancel.addEventListener('click', () => {
    state.briefEditing = false
    renderBriefSection()
  })

  el.briefEditForm.addEventListener('submit', (event) => {
    event.preventDefault()
    if (!state.room) return
    const topic = el.briefEditTopic.value.trim()
    if (!topic) {
      showToast('warning', '议题与背景不能为空。')
      return
    }
    const brief = { topic }
    const goals = el.briefEditGoals.value.trim()
    const constraints = el.briefEditConstraints.value.trim()
    if (goals) brief.goals = goals
    if (constraints) brief.constraints = constraints
    const cleanedEv = []
    for (let i = 0; i < state.briefEditEvidence.length; i += 1) {
      const label = (state.briefEditEvidence[i].label || '').trim()
      const content = (state.briefEditEvidence[i].content || '').trim()
      if (!label && !content) continue
      if (!content) {
        showToast('warning', `第 ${i + 1} 条参考材料「${label}」的内容不能为空，请补充或移除。`)
        return
      }
      const out = { label: label || `材料 ${cleanedEv.length + 1}`, content }
      if (state.briefEditEvidence[i].id) out.id = state.briefEditEvidence[i].id
      cleanedEv.push(out)
    }
    if (cleanedEv.length > 0) brief.evidence = cleanedEv

    send({ type: 'brief:update', roomId: state.room.id, brief })
    state.briefEditing = false
    renderBriefSection()
  })

  // Composer input & running-conflict choices
  el.composerInput.addEventListener('input', () => {
    autoResizeTextarea(el.composerInput)
    updateMentionHint()
    invalidateConflictDraft()
  })

  el.composerBlindToggle.addEventListener('change', () => {
    invalidateConflictDraft()
  })

  el.composerInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      handleSendClick()
    }
  })

  el.btnSend.addEventListener('click', handleSendClick)

  el.btnQueueAfter.addEventListener('click', () => {
    if (!state.room || !state.pendingConflictDraft) return
    state.queuedPrompt = {
      roomId: state.room.id,
      ...state.pendingConflictDraft,
    }
    state.pendingConflictDraft = null
    el.composerInput.value = ''
    autoResizeTextarea(el.composerInput)
    updateMentionHint()
    renderStageActions()
  })

  el.btnInterruptNow.addEventListener('click', () => {
    if (!state.room || !state.pendingConflictDraft) return
    const draft = state.pendingConflictDraft
    state.inFlightDirect = {
      roomId: state.room.id,
      text: draft.text,
      prevRoundNo: state.room.lastRoundNo || state.rounds.length,
    }
    state.pendingConflictDraft = null
    state.queuedPrompt = null
    el.composerInput.value = ''
    autoResizeTextarea(el.composerInput)
    updateMentionHint()
    renderStageActions()
    dispatchComposerPrompt({ ...draft, interruptRunning: true })
  })

  el.btnInterruptCancel.addEventListener('click', () => {
    state.pendingConflictDraft = null
    renderStageActions()
  })

  el.btnQueuedSendNow.addEventListener('click', () => {
    if (!state.room || !state.queuedPrompt) return
    const queued = state.queuedPrompt
    state.inFlightQueued = { prompt: queued, prevRoundNo: state.room.lastRoundNo || state.rounds.length }
    state.queuedPrompt = null
    renderStageActions()
    dispatchComposerPrompt({
      text: queued.text,
      targetSeatIds: queued.targetSeatIds,
      blind: queued.blind,
      interruptRunning: Boolean(getRunningRound()),
    })
  })

  el.btnQueuedCancel.addEventListener('click', () => {
    state.queuedPrompt = null
    renderStageActions()
  })

  // Create Dialog events
  el.createForm.addEventListener('change', (event) => {
    if (event.target?.name === 'create-workspace') {
      syncCreateWorkspace()
    }
  })

  document.getElementById('workspace-refresh').addEventListener('click', () => send({ type: 'catalog:refresh' }))
  document.getElementById('workspace-existing').addEventListener('click', () => {
    setRadioValue('create-workspace', 'existing')
    syncCreateWorkspace()
  })
  el.workspaceCancel.addEventListener('click', () => clearWorkspaceRequest())
  el.workspaceEdit.addEventListener('click', () => clearWorkspaceRequest())
  el.workspaceRetry.addEventListener('click', submitWorkspaceRequest)
  el.workspaceNone.addEventListener('click', () => {
    setRadioValue('create-workspace', 'none')
    clearWorkspaceRequest()
    el.createDialogBody.scrollTop = 0
  })

  el.btnCreateAddEvidence.addEventListener('click', () => {
    state.createEvidence.push({ label: '', content: '' })
    rerenderCreateEvidence()
  })

  el.btnAddSeat.addEventListener('click', () => {
    if (state.createSeats.length >= 4) return
    const agents = state.catalog.agents || []
    const ready = agents.filter((a) => a.state === 'ready')
    const pool = ready.length > 0 ? ready : agents
    const picked = pool[state.createSeats.length % Math.max(pool.length, 1)] || null
    const firstModel = picked?.models?.[0] || null
    const efforts = firstModel?.efforts || []
    const tpl = TEMPLATES.find((t) => t.id === state.activeTemplateId) || TEMPLATES[0]

    const baseName = picked?.name || picked?.id || `席位 ${state.createSeats.length + 1}`
    state.createSeats.push({
      label: buildNextAutoSeatLabel(baseName, -1),
      agent: picked?.id || '',
      model: firstModel?.id || '',
      effort: efforts.includes('high') ? 'high' : efforts.includes('medium') ? 'medium' : efforts[0] || '',
      role: '',
      personaPrompt: tpl.personas[state.createSeats.length] || '',
    })
    renderCreateSeats()
  })

  // Esc inside <dialog> closes open popover first without accidentally closing the whole modal
  el.dialogCreate.addEventListener('cancel', (event) => {
    if (activePopover) {
      event.preventDefault()
      closeActivePopover(true)
    }
  })
  el.dialogCreate.addEventListener('close', () => {
    clearWorkspaceRequest()
    closeActivePopover(false)
  })

  el.btnCreateClose.addEventListener('click', () => el.dialogCreate.close())
  el.btnCreateCancel.addEventListener('click', () => el.dialogCreate.close())
  el.btnCreateOnly.addEventListener('click', () => submitCreateRoom(false))
  el.createForm.addEventListener('submit', (event) => {
    event.preventDefault()
    submitCreateRoom(true)
  })

  // Synthesize Dialog events
  el.btnSynthClose.addEventListener('click', () => el.dialogSynth.close())
  el.btnSynthCancel.addEventListener('click', () => el.dialogSynth.close())
  el.synthForm.addEventListener('submit', (event) => {
    event.preventDefault()
    if (!state.room || state.synthTargetRoundNo == null) return
    const chosen = el.synthForm.querySelector('input[name="synth-chair"]:checked')
    if (!chosen) {
      el.synthError.textContent = '请先选择一位空闲席位。'
      el.synthError.hidden = false
      return
    }
    send({
      type: 'round:synthesize',
      roomId: state.synthTargetRoomId || state.room.id,
      roundNo: state.synthTargetRoundNo,
      chairSeatId: chosen.value,
    })
    state.synthTargetRoomId = null
    el.dialogSynth.close()
  })

  // Archive Dialog events
  el.btnArchiveClose.addEventListener('click', () => {
    state.archiveTargetRoomId = null
    el.dialogArchive.close()
  })
  el.btnArchiveCancel.addEventListener('click', () => {
    state.archiveTargetRoomId = null
    el.dialogArchive.close()
  })
  el.archiveForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const targetRoomId = state.archiveTargetRoomId || state.room?.id
    state.archiveTargetRoomId = null
    if (!targetRoomId) return
    send({
      type: 'room:archive',
      roomId: targetRoomId,
      archiveSessions: Boolean(el.archiveSessionsCheck.checked),
    })
    el.dialogArchive.close()
  })

  // Generic Confirm Dialog events
  el.btnConfirmClose.addEventListener('click', () => el.dialogConfirm.close())
  el.btnConfirmCancel.addEventListener('click', () => el.dialogConfirm.close())
  el.confirmForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const fn = state.confirmAction
    state.confirmAction = null
    el.dialogConfirm.close()
    if (typeof fn === 'function') fn()
  })

  // Close dialogs on backdrop click (only when no popover is open inside create dialog)
  for (const dlg of [el.dialogCreate, el.dialogSynth, el.dialogArchive, el.dialogConfirm]) {
    dlg.addEventListener('click', (event) => {
      if (event.target === dlg) {
        if (dlg === el.dialogCreate && activePopover) {
          closeActivePopover(true)
          return
        }
        dlg.close()
      }
    })
  }
}

// ===========================
// Bootstrap
// ===========================

function applyTheme(theme) {
  if (!theme || !theme.mode) return
  document.documentElement.dataset.theme = theme.mode === 'dark' ? 'dark' : 'light'
}

function init() {
  if (bridge?.theme) applyTheme(bridge.theme)
  bridge?.onTheme?.(applyTheme)

  mountStaticIcons()
  renderWelcomeTemplates()
  wireEvents()
  renderAll(false)

  // Listen before handshake so zero messages are missed
  bridge?.onMessage?.(handleIncoming)
  send({ type: 'ui:init' })
}

init()
