import { createHash, randomUUID } from 'node:crypto'

// 动作回执来自模型外部。只记录实际影响的对象，允许作者在另一章继续写作。
const fields = {
  element: 'elements',
  extraRequirement: 'extraRequirements',
  applyStyle: 'authorStyleId',
  applyTemplate: 'templateId',
  applySkill: 'skillIds',
  removeSkill: 'skillIds',
  model: 'modelId'
}
export const proseActions = new Set([
  'chapterContent',
  'appendChapter',
  'editParagraph',
  'insertParagraph',
  'deleteParagraph'
])

function target(novel, a) {
  const chapter = () => novel.chapters.find(c => c.index === a.chapter)
  const outline = () => novel.outline.find(o => o.index === a.chapter)
  if (proseActions.has(a.type)) {
    const c = chapter()
    return [c?.oid, c?.title, c?.content, c?.status, outline()?.oid]
  }
  switch (a.type) {
    case 'clearChapters':
    case 'deleteChapter':
      return [novel.chapters.map(c => [c.index, c.oid, c.title, c.content, c.status]), novel.outline]
    case 'chapterPrompt':
    case 'outlineSummary':
    case 'outlineTitle':
    case 'addOutline':
    case 'deleteOutline':
      return [outline(), chapter()?.oid, chapter()?.title]
    case 'addCharacter':
    case 'updateCharacter':
    case 'removeCharacter':
      return novel.characters.find(c => c.name?.trim() === a.name)
    case 'addPlotline':
    case 'removePlotline':
    case 'plotlineStatus':
    case 'addPlotBeat':
      return novel.plotlines.find(p => p.name.trim() === a.name)
    default:
      return novel[fields[a.type] || a.type]
  }
}

export function targetHash(novel, action) {
  return createHash('sha256')
    .update(JSON.stringify([novel.id, action.type, target(novel, action)]))
    .digest('hex')
}

// 段落编辑时旧段落数组会丢失缩进和换行。保留原章及其状态，整章动作复用 before。
export function captureBefore(novel, a) {
  const chapter = novel.chapters.find(c => c.index === a.chapter)
  if (a.type === 'outlineTitle') return { previousTitle: chapter?.title }
  if (!proseActions.has(a.type)) return {}
  return { previousChapter: chapter ? { ...chapter } : null }
}

export function sealReceipt(novel, receipt, saved) {
  receipt.actionId = randomUUID()
  receipt.afterHash = targetHash(novel, receipt)
  if (saved.previousChapter) {
    if (['chapterContent', 'appendChapter'].includes(receipt.type)) delete saved.previousChapter.content
    else delete receipt.snapshot
  }
  Object.assign(receipt, saved)
}
