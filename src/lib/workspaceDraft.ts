import type { Novel } from '../types'

type Patch = Partial<Novel>
type Write = (id: string, patch: Patch) => Promise<Novel>
const keys = [
  'title',
  'genre',
  'pov',
  'targetWords',
  'chapterCount',
  'synopsis',
  'protagonist',
  'characters',
  'worldview',
  'elements',
  'extraRequirements',
  'authorStyleId',
  'templateId',
  'customPrompt',
  'skillIds',
  'plotlines',
  'modelId',
  'masterOutline',
  'outline',
  'folderPath',
  'removedOids'
] as const

// 确认框打开时保存回执可能重排大纲。只删除确认过的 oid，不重用旧下标。
export function removeWorkspaceOutlineRow(draft: Novel, oid: string): Patch {
  if (!oid || !draft.outline.some(row => row.oid === oid)) return {}
  return {
    outline: draft.outline.filter(row => row.oid !== oid).map((row, i) => ({ ...row, index: i + 1 })),
    removedOids: [...(draft.removedOids || []), oid]
  }
}

// 只留待提交字段，不缓存正文。存储不可用时，同一窗口内仍可换书、返回和重试。
export function createWorkspaceDrafts(storage = () => sessionStorage) {
  const pending = new Map<string, ReturnType<typeof create>>()

  function create(id: string) {
    const key = 'workspace-draft:' + id
    let fields: Patch = {}
    try {
      const raw = JSON.parse(storage().getItem(key) || '{}')
      for (const k of keys) if (Object.prototype.hasOwnProperty.call(raw, k)) Object.assign(fields, { [k]: raw[k] })
    } catch {
      /* 空草稿 */
    }
    let base: Novel | null = null
    let revision = 0
    let flight: Promise<boolean> | null = null
    // 恢复的字段可能已经提交过；回执丢失时，旧基线不能证明改回原值无需再写。
    const unconfirmed = new Set(Object.keys(fields))
    const listeners = new Set<() => void>()
    let state = { draft: null as Novel | null, dirty: false, saving: false, error: '', saved: false }

    function publish(error = '', saved = false) {
      const dirty = Object.keys(fields).length > 0
      state = { draft: base && { ...base, ...fields }, dirty, saving: !!flight, error, saved }
      if (dirty || flight) pending.set(id, book)
      else if (pending.get(id) === book) pending.delete(id)
      for (const notify of listeners) notify()
    }
    function persist() {
      try {
        if (Object.keys(fields).length) storage().setItem(key, JSON.stringify(fields))
        else storage().removeItem(key)
      } catch {
        /* pending 仍持有本书草稿 */
      }
    }

    const book = {
      getSnapshot: () => state,
      subscribe(notify: () => void) {
        listeners.add(notify)
        return () => {
          listeners.delete(notify)
        }
      },
      getRevision: () => revision,
      load(n: Novel, atRevision: number) {
        if (n.id !== id || atRevision !== revision) return
        base = n
        publish(state.error, state.saved)
      },
      patch(p: Patch) {
        if (!base) return
        fields = { ...fields }
        for (const k of keys) {
          if (!Object.prototype.hasOwnProperty.call(p, k)) continue
          // 请求途中即使改回原值也算新输入：在途写入可能改变服务端基线。
          if (!unconfirmed.has(k) && JSON.stringify(p[k]) === JSON.stringify(base[k])) delete fields[k]
          else Object.assign(fields, { [k]: p[k] })
        }
        persist()
        publish()
      },
      save(write: Write): Promise<boolean> {
        if (flight) return flight
        if (!state.dirty || !base) return Promise.resolve(!!base)
        // 同一本书跨挂载共用一条队列；离开后回执也只更新本书。
        flight = Promise.resolve().then(async () => {
          let error = ''
          try {
            while (Object.keys(fields).length) {
              const captured = fields
              for (const k of Object.keys(captured)) unconfirmed.add(k)
              const result = await write(id, { ...captured, id })
              if (result.id !== id) throw new Error('保存回执与当前作品不符')
              revision++
              base = result
              fields = { ...fields }
              for (const k of keys) {
                if (k in captured && fields[k] === captured[k]) delete fields[k]
              }
              if (fields.removedOids && captured.removedOids) {
                fields.removedOids = fields.removedOids.filter(oid => !captured.removedOids!.includes(oid))
                if (!fields.removedOids.length) delete fields.removedOids
              }
              for (const k of Object.keys(captured)) unconfirmed.delete(k)
              persist()
              publish()
            }
            return true
          } catch (e) {
            error = e instanceof Error ? e.message : String(e)
            return false
          } finally {
            flight = null
            publish(error, !error)
          }
        })
        publish()
        return flight
      }
    }
    return book
  }
  return (id: string) => pending.get(id) ?? create(id)
}

export const workspaceDraft = createWorkspaceDrafts()
