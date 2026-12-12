import { createHash } from 'node:crypto'

const MAX_MARKS = 32
const MAX_ANALYZED_CHARS = 120_000
const WINDOW = 6

function sentences(text) {
  return Array.from(text.matchAll(/[^。！？!?；;.\r\n]+[。！？!?；;.]*[”’」』"]*/gu), m => {
    const raw = m[0].trim()
    const start = m.index + m[0].indexOf(raw)
    return { raw, start, end: start + raw.length }
  }).filter(s => /[\p{L}\p{N}]/u.test(s.raw))
}

const fingerprint = text => createHash('sha256').update(text).digest('hex')
const wording = text => text.replace(/[\s\p{P}]/gu, '')

// 只存指纹，不另存被删掉的原文；旧版的整章 manual 标记不能证明哪句话是作者写的。
export function normalizeVoiceEvidence(value) {
  if (!Array.isArray(value?.marks)) return undefined
  const marks = [...new Set(value.marks.filter(s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)))].slice(
    -MAX_MARKS
  )
  return marks.length ? { at: Number(value.at) || 0, marks } : undefined
}

export function retainVoiceEvidence(content, evidence) {
  if (!evidence?.marks.length || content.length > MAX_ANALYZED_CHARS) return undefined
  const present = new Set(sentences(content).map(s => fingerprint(s.raw)))
  const marks = evidence.marks.filter(id => present.has(id))
  return marks.length ? { at: evidence.at, marks } : undefined
}

function minorRewrite(old, next) {
  let start = 0
  while (start < Math.min(old.length, next.length) && old[start] === next[start]) start++
  let end = 0
  while (end < Math.min(old.length, next.length) - start && old[old.length - end - 1] === next[next.length - end - 1])
    end++
  return start + end > 0 && start + end >= next.length / 2
}

export function evidenceAfterEdit(before, after, evidence, aiBaseline) {
  const previous = normalizeVoiceEvidence(evidence)
  if (Math.max(before.length, after.length, aiBaseline?.length || 0) > MAX_ANALYZED_CHARS) return undefined
  if (after === aiBaseline) return retainVoiceEvidence(after, previous)
  const known = new Set(previous?.marks)
  const old = sentences(before)
  const retained = new Set(old.map(s => fingerprint(s.raw)).filter(id => known.has(id)))
  const baseSentences = aiBaseline === undefined ? old : sentences(aiBaseline)
  const basis = aiBaseline === undefined ? old : [...old, ...baseSentences]
  const unknownText = basis
    .filter(({ raw }) => !retained.has(fingerprint(raw)))
    .map(({ raw }) => wording(raw))
    .join('')
  const inherited = new Set()
  for (let i = 0; i <= unknownText.length - WINDOW; i++) inherited.add(unknownText.slice(i, i + WINDOW))
  const kept = new Set()
  const added = new Set()
  for (const [i, { raw }] of sentences(after).entries()) {
    const id = fingerprint(raw)
    if (retained.has(id)) {
      kept.add(id)
      continue
    }
    const key = wording(raw)
    if (!key || (key.length < WINDOW && unknownText.includes(key))) continue
    const peer = baseSentences[i]?.raw
    if (peer && !retained.has(fingerprint(peer)) && minorRewrite(wording(peer), key)) continue
    // 改标点、换人名或微调一句 AI 稿，不能据此把整句未改的措辞算作亲笔。
    let overlaps = false
    for (let i = 0; i <= key.length - WINDOW && !overlaps; i++) overlaps = inherited.has(key.slice(i, i + WINDOW))
    if (!overlaps) added.add(id)
  }
  const marks = [...(previous?.marks || []).filter(id => kept.has(id)), ...added].slice(-MAX_MARKS)
  return marks.length ? { at: added.size ? Date.now() : previous.at, marks } : undefined
}

export function verifiedVoiceSamples(novel, { beforeIndex = Infinity, enabled = true } = {}) {
  if (!enabled) return ''
  const chapters = (novel?.chapters || [])
    .filter(c => c.index < beforeIndex && c.status !== 'draft' && c.content && c.context?.voiceEvidence?.marks?.length)
    .sort((a, b) => b.context.voiceEvidence.at - a.context.voiceEvidence.at || b.index - a.index)
  const samples = []
  for (const c of chapters) {
    const marks = new Set(normalizeVoiceEvidence(c.context.voiceEvidence)?.marks)
    const seen = new Set()
    let piece = ''
    let lastEnd = 0
    for (const { raw, start, end } of sentences(c.content)) {
      const id = fingerprint(raw)
      if (!marks.has(id) || seen.has(id)) continue
      seen.add(id)
      const gap = c.content.slice(lastEnd, start)
      if (piece) piece += gap.trim() ? '\n……\n' : gap
      piece += raw
      lastEnd = end
      if (piece.length >= 850) break
    }
    if (wording(piece).length >= WINDOW) samples.push(`【第${c.index}章手写节选】\n${piece.slice(0, 850)}`)
    if (samples.length === 2) break
  }
  return samples.join('\n\n')
}
