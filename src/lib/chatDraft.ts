// 输入、选段与排队文字按书和会话存放。附件与临时高风险授权不写入存储。
export interface QueuedMessage {
  id: string
  text: string
}
export interface ChatDraft {
  input: string
  pendingRequestId?: string
  selChapter: number
  selParas: number[]
  queued: QueuedMessage[]
}

const KEY = (id: string, sid?: string) => `chatDraft:${id}:${sid || '_'}`
const SK = (id: string, sid?: string) => `chatScroll:${id}:${sid || '_'}`
const LK = (id: string) => `chatLastSession:${id}`
const mem = new Map<string, ChatDraft>()

export function getChatDraft(id: string, sid?: string): ChatDraft {
  const k = KEY(id, sid)
  const hit = mem.get(k)
  if (hit) return hit
  try {
    const raw = localStorage.getItem(k) ?? sessionStorage.getItem(k)
    if (raw) {
      const d = JSON.parse(raw) as ChatDraft
      if (d && typeof d.input === 'string' && typeof d.selChapter === 'number') {
        const norm: ChatDraft = {
          input: d.input,
          pendingRequestId:
            typeof d.pendingRequestId === 'string' && /^[a-z0-9_-]{1,64}$/i.test(d.pendingRequestId)
              ? d.pendingRequestId
              : undefined,
          queued: Array.isArray(d.queued)
            ? d.queued.filter(q => q && typeof q.id === 'string' && typeof q.text === 'string' && q.text.trim())
            : [],
          selChapter: d.selChapter > 0 ? Math.floor(d.selChapter) : 0,
          selParas: Array.isArray(d.selParas) ? [...new Set(d.selParas.map(Number).filter(n => n > 0))] : []
        }
        mem.set(k, norm)
        return norm
      }
    }
  } catch {
    /* 忽略损坏数据 */
  }
  const empty: ChatDraft = { input: '', selChapter: 0, selParas: [], queued: [] }
  mem.set(k, empty)
  return empty
}

export function setChatDraft(id: string, patch: Partial<ChatDraft>, sid?: string): boolean {
  const k = KEY(id, sid)
  const prev = getChatDraft(id, sid)
  const d = { ...prev, ...patch }
  // 修改文本或引用后属于新请求。只改排队文字时，保留原消息的回执编号。
  if (
    !('pendingRequestId' in patch) &&
    (prev.input !== d.input || prev.selChapter !== d.selChapter || prev.selParas !== d.selParas)
  ) {
    delete d.pendingRequestId
  }
  mem.set(k, d)
  try {
    if (d.input || d.selChapter || d.queued.length || d.pendingRequestId) localStorage.setItem(k, JSON.stringify(d))
    else localStorage.removeItem(k)
    sessionStorage.removeItem(k)
    return true
  } catch {
    // 超出配额时不能把旧草稿误报成已保存。
    return false
  }
}

/** 仅对已落盘的消息销账。等待回执时新写的文字不属于旧请求。 */
export function reconcileChatDraft(id: string, sid: string, accepted: Set<string>) {
  const draft = getChatDraft(id, sid)
  const clear = !!draft.pendingRequestId && accepted.has(draft.pendingRequestId)
  const queued = draft.queued.filter(q => !accepted.has(q.id))
  if (!clear && queued.length === draft.queued.length) return true
  return setChatDraft(
    id,
    {
      queued,
      ...(clear ? { input: '', selChapter: 0, selParas: [], pendingRequestId: undefined } : {})
    },
    sid
  )
}

export function forgetChatDraft(id: string, sid?: string) {
  const keys = [KEY(id, sid), SK(id, sid)]
  keys.forEach(key => mem.delete(key))
  try {
    for (const key of keys) {
      localStorage.removeItem(key)
      sessionStorage.removeItem(key)
    }
    if (sid === getLastSession(id)) setLastSession(id, '')
  } catch {
    return false
  }
  return true
}

export function forgetBookDrafts(id: string) {
  const prefix = 'chatDraft:' + id + ':'
  for (const key of mem.keys()) if (key.startsWith(prefix)) mem.delete(key)
  try {
    for (const storage of [localStorage, sessionStorage]) {
      for (const key of Object.keys(storage)) {
        if (key.startsWith(prefix) || key.startsWith('chatScroll:' + id + ':') || key === LK(id))
          storage.removeItem(key)
      }
    }
  } catch {
    return false
  }
  return true
}

export function setChatScroll(id: string, top: number, sid?: string): void {
  try {
    sessionStorage.setItem(SK(id, sid), String(Math.round(top)))
  } catch {
    /* 忽略 */
  }
}

export function getChatScroll(id: string, sid?: string): number {
  try {
    const v = Number(sessionStorage.getItem(SK(id, sid)))
    return Number.isFinite(v) && v > 0 ? v : 0
  } catch {
    return 0
  }
}

// ── 记住每本书最后停留的会话，重新进入时直接续上 ──
export function getLastSession(id: string): string {
  try {
    return localStorage.getItem(LK(id)) ?? sessionStorage.getItem(LK(id)) ?? ''
  } catch {
    return ''
  }
}

export function setLastSession(id: string, sid: string): void {
  try {
    localStorage.setItem(LK(id), sid)
    sessionStorage.removeItem(LK(id))
  } catch {
    /* 忽略 */
  }
}

// ── 管家授权开关：跨页面 / 跨会话驻留 ──
// 组件会随路由切换卸载，这组开关必须落在 localStorage，否则「切页回来又变回未勾选」。
export interface AgentFlags {
  /** 允许管家代改与执行 */
  butler: boolean
  /** 允许危险操作（删书/删章/清空正文等） */
  allowDangerous: boolean
}

const FK = 'chatAgentFlags'
const DEFAULT_FLAGS: AgentFlags = { butler: true, allowDangerous: false }
let flagsMem: AgentFlags | null = null

export function getAgentFlags(): AgentFlags {
  if (flagsMem) return flagsMem
  try {
    const raw = localStorage.getItem(FK)
    if (raw) {
      const d = JSON.parse(raw) as Partial<AgentFlags>
      flagsMem = {
        butler: typeof d.butler === 'boolean' ? d.butler : DEFAULT_FLAGS.butler,
        allowDangerous: false
      }
      return flagsMem
    }
  } catch {
    /* 忽略损坏数据 */
  }
  flagsMem = { ...DEFAULT_FLAGS }
  return flagsMem
}

export function setAgentFlags(patch: Partial<AgentFlags>): void {
  const next = { ...getAgentFlags(), ...patch, allowDangerous: false }
  flagsMem = next
  try {
    localStorage.setItem(FK, JSON.stringify(next))
  } catch {
    /* 忽略 */
  }
}
