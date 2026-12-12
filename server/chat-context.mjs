const AUTHOR_DECISION =
  /以后|始终|保留|不要|不能|必须|定为|确定|改为|改成|更正|取消|只用|视角|禁用|约定|伏笔|决定|只讨论|仅讨论|只分析|禁止|不得/
const QUOTE_START = /【附加文档|【选中的原文|【附件|```/
const DIGEST_HEADER = '【早期会话摘录 · 仅作背景，以当前委托为准，勿重复执行历史动作】\n'
const DIGEST_END = '\n【近期对话】\n'

function foldEarlier(rows, budget, fit) {
  if (budget < DIGEST_HEADER.length + DIGEST_END.length + 24) return ''
  const candidates = []
  for (const [i, row] of rows.entries()) {
    if (row.role === 'user') {
      const body = row.text.split(QUOTE_START, 1)[0]
      const sentences = body
        .split(/(?<=[。！？!?])|\n/u)
        .map(s => s.trim())
        .filter(Boolean)
      const decisions = sentences.filter(s => AUTHOR_DECISION.test(s)).slice(-2)
      for (const line of decisions.length ? decisions : sentences.slice(0, 1)) {
        candidates.push({ i, score: decisions.length ? 3 : 1, line: `作者原话「${fit(line, 140)}」` })
      }
    } else {
      for (const a of (row.actions || []).slice(-4)) {
        if (['applied', 'started', 'rejected', 'failed'].includes(a.status)) {
          candidates.push({ i, score: 2, line: `历史回执 ${a.status} · ${fit(String(a.label || a.type), 90)}` })
        }
      }
    }
  }
  let left = budget - DIGEST_HEADER.length - DIGEST_END.length
  const selected = []
  const seen = new Set()
  for (const entry of candidates.sort((a, b) => b.score - a.score || b.i - a.i)) {
    if (seen.has(entry.line) || entry.line.length + 1 > left) continue
    seen.add(entry.line)
    selected.push(entry)
    left -= entry.line.length + 1
  }
  if (!selected.length) return ''
  return (
    DIGEST_HEADER +
    selected
      .sort((a, b) => a.i - b.i)
      .map(e => e.line)
      .join('\n') +
    DIGEST_END
  )
}

export function namedChapterIndices(text) {
  const digits = '零一二三四五六七八九'
  const units = { 十: 10, 百: 100, 千: 1000 }
  const indices = new Set()
  for (const m of String(text || '').matchAll(/第\s*([\d零〇一二两三四五六七八九十百千]+)\s*章/g)) {
    const number = m[1].replace(/两/g, '二').replace(/〇/g, '零')
    let total = 0,
      digit = 0
    for (const char of number) {
      if (units[char]) {
        total += (digit || 1) * units[char]
        digit = 0
      } else digit = digit * 10 + (digits.includes(char) ? digits.indexOf(char) : Number(char))
    }
    if (total + digit > 0) indices.add(total + digit)
    if (indices.size >= 2) break
  }
  return indices
}

// 短板块用不完的空间按权重归还给仍被截短的材料。
export function fitBookSections(parts, limit, fit) {
  const sections = parts
    .filter(([, text]) => text)
    .map(([label, text, weight]) => ({ text: `【${label}】${text}`, weight, size: 0 }))
  let left = Math.max(0, limit - Math.max(0, sections.length - 1) * 2)
  let open = sections
  while (left && open.length) {
    const pool = left
    const weights = open.reduce((sum, part) => sum + part.weight, 0)
    for (const part of open) {
      const extra = Math.min(
        left,
        part.text.length - part.size,
        Math.max(1, Math.floor((pool * part.weight) / weights))
      )
      part.size += extra
      left -= extra
    }
    open = open.filter(part => part.size < part.text.length)
  }
  return sections
    .map(part => fit(part.text, part.size))
    .filter(Boolean)
    .join('\n\n')
}

// followup 回合固定保留原始委托、上次回复和本次回执；图片始终属于原始委托。
export function packChatHistory(history, { capacity, followup, images, fit }) {
  const rows = (history || []).map(m => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    text: String(m.content || ''),
    actions: m.actions
  }))
  const pinnedCount = Math.min(rows.length, followup ? 3 : 1)
  const boundary = rows.length - pinnedCount
  const past = rows.slice(0, boundary)
  const pinned = rows.slice(boundary)
  const tight = rows.length > 16 || rows.reduce((n, r) => n + r.text.length, 0) > capacity
  const requestLength = pinned[0]?.text.length ?? 0
  const feedbackReserve = Math.min(
    pinned.slice(1).reduce((n, r) => n + r.text.length, 0),
    Math.floor(capacity * 0.35)
  )
  const fitsRequest = requestLength + feedbackReserve <= capacity
  const reserved = fitsRequest ? requestLength + feedbackReserve : 0
  const memoryBudget = past.length && tight ? Math.min(1800, Math.floor(capacity * 0.15), capacity - reserved) : 0
  const available = capacity - memoryBudget
  const pastSize = past.reduce((n, r) => n + r.text.length, 0)
  const pinnedBudget = available - Math.min(pastSize, Math.floor(available * 0.25), available - reserved)
  const weights = pinnedCount === 3 ? [0.44, 0.12, 0.44] : pinned.map(() => 1 / pinnedCount)
  const lengths = pinned.map((r, i) => {
    if (!fitsRequest) return Math.min(r.text.length, Math.floor(pinnedBudget * weights[i]))
    if (i === 0) return requestLength
    return Math.min(r.text.length, Math.floor(((pinnedBudget - requestLength) * weights[i]) / (1 - weights[0])))
  })
  let spare = pinnedBudget - lengths.reduce((sum, n) => sum + n, 0)
  for (const i of [0, 2, 1].filter(i => i < pinned.length)) {
    const extra = Math.min(spare, pinned[i].text.length - lengths[i])
    lengths[i] += extra
    spare -= extra
  }
  let excerptedMessages = 0
  const render = (row, max) => {
    if (row.text.length > max) excerptedMessages++
    return { role: row.role, content: row.text.length > max ? fit(row.text, max) : row.text }
  }
  const tail = pinned.map((r, i) => render(r, lengths[i]))
  const requestExcerpted = requestLength > (lengths[0] ?? 0)
  if (requestExcerpted) {
    const directText = pinned[0].text.split(QUOTE_START, 1)[0]
    const maxQuote = Math.min(240, Math.floor(lengths[0] / 3))
    const constraints = directText
      .split(/(?<=[。！？!?])|\n/u)
      .map(s => s.trim())
      .filter(s => s && s.length <= maxQuote && AUTHOR_DECISION.test(s) && !tail[0].content.includes(s))
    const excerpt = [...new Set(constraints)].slice(-3).join('\n')
    const note = `【委托中的要求节选】\n${excerpt}\n\n`
    if (excerpt && note.length <= maxQuote) tail[0].content = note + fit(pinned[0].text, lengths[0] - note.length)
  }
  let left = available - tail.reduce((n, r) => n + r.content.length, 0)
  const recent = []
  let start = past.length
  while (start > 0) {
    let first = start - 1
    while (first > 0 && past[first].role === 'assistant') first--
    const turn = past.slice(first, start)
    if (recent.length + tail.length + turn.length > 16) break
    const cap = tight ? Math.max(80, Math.min(6000, Math.floor(available / 5))) : Infinity
    const cost = turn.reduce((n, r) => n + Math.min(r.text.length, cap), 0)
    if (cost > left) break
    recent.unshift(...turn.map(r => render(r, cap)))
    left -= cost
    start = first
  }
  const digest = start ? foldEarlier(past.slice(0, start), memoryBudget + Math.min(left, 300), fit) : ''
  const messages = [...recent, ...tail]
  // 摘录属于会话内容，保留 user 角色，并标明旧动作不构成本轮授权。
  if (digest && messages.length) {
    const firstUser = messages.find(m => m.role === 'user')
    if (firstUser) firstUser.content = digest + firstUser.content
  }
  const textChars = messages.reduce((n, r) => n + r.content.length, 0)
  const original = tail[0]
  const pics = (images || []).filter(p => p?.dataUrl)
  if (original?.role === 'user' && pics.length) {
    original.content = [
      { type: 'text', text: original.content },
      ...pics.map(p => ({ type: 'image_url', image_url: { url: p.dataUrl } }))
    ]
  }
  return {
    messages,
    textChars,
    foldedMessages: start,
    recentMessages: messages.length,
    excerptedMessages,
    requestExcerpted
  }
}
