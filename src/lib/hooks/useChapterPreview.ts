import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, NotFoundError } from '../api'
import { acceptedJob } from './useJob'
import type { Chapter, GenJob } from '../../types'

// 只保留候选和核对原稿必需的信息。推理、提示词和完整任务不进入长期缓存。
export function previewSnapshot(job: GenJob) {
  const {
    id,
    novelId,
    chapterIndex,
    chapterOid,
    previewRequestId,
    kind,
    startedAt,
    endedAt,
    stream,
    status,
    error,
    truncated,
    proposals,
    cachedTokens
  } = job
  return {
    id,
    novelId,
    chapterIndex,
    chapterOid,
    previewRequestId,
    kind,
    startedAt,
    endedAt,
    status,
    error,
    truncated,
    proposals,
    cachedTokens,
    stream: proposals?.length ? '' : stream,
    type: 'chapter' as const,
    previewOnly: true,
    batch: false,
    reasoning: ''
  }
}

export function matchesPreview(job: GenJob | null, novelId: string, index: number, oid?: string): job is GenJob {
  if (
    !job ||
    job.novelId !== novelId ||
    job.previewOnly !== true ||
    job.batch ||
    job.type !== 'chapter' ||
    typeof job.id !== 'string' ||
    !/^[a-z0-9_-]{1,64}$/i.test(job.id) ||
    typeof job.stream !== 'string' ||
    !['done', 'running', 'error', 'stopped'].includes(job.status) ||
    (job.error != null && typeof job.error !== 'string') ||
    (job.cachedTokens != null && !Number.isSafeInteger(job.cachedTokens))
  )
    return false
  if (
    job.proposals != null &&
    (!Array.isArray(job.proposals) ||
      !job.proposals.every(
        p =>
          p &&
          typeof p.content === 'string' &&
          typeof p.original === 'string' &&
          typeof p.title === 'string' &&
          (p.oid ? p.oid === oid : p.index === index)
      ))
  )
    return false
  const owner = job.chapterOid || job.proposals?.[0]?.oid
  return owner ? owner === oid : job.chapterIndex === index
}

function removeIfCurrent(key: string, value: string) {
  if (localStorage.getItem(key) === value) localStorage.removeItem(key)
}

const cacheFailed = '无法更新候选稿缓存。离开前请先复制需要的内容。'

// 单独记下在途请求。回执尚未到达或提交被拒时，上一份候选仍在原处。
export function useChapterPreview(
  draftKey: string,
  novelId: string | undefined,
  chapter: Chapter | null,
  job: GenJob | null,
  setJob: (j: GenJob | null) => void
) {
  const key = draftKey && 'ai-preview:' + draftKey
  const pendingKey = key + ':pending'
  const index = chapter?.index
  const oid = chapter?.oid
  const [warning, setWarning] = useState('')
  const [recoveryError, setRecoveryError] = useState('')
  const [recovering, setRecovering] = useState(false)
  const [probe, setProbe] = useState({ requestId: '', error: '' })
  const active = useRef('')
  const lastWrite = useRef(0)
  const latest = useRef(job)
  latest.current = job

  const startPreview = async (kind: GenJob['kind'], run: (requestId: string) => Promise<{ jobId: string }>) => {
    if (!novelId || !index || !key) return
    setWarning('')
    const requestId = crypto.randomUUID()
    try {
      localStorage.setItem(pendingKey, requestId)
    } catch {
      setWarning(cacheFailed)
    }
    try {
      const { jobId } = await run(requestId)
      setJob(
        acceptedJob(jobId, novelId, {
          type: 'chapter',
          chapterIndex: index,
          chapterOid: oid,
          kind,
          previewOnly: true,
          previewRequestId: requestId
        })
      )
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500 || e.status === 409) {
        // 409 也可能是针对旧书稿的拒绝。先核对回执，未找到时仍显示原错误。
        setProbe({ requestId, error: e instanceof ApiError ? e.message : '未查到本次候选稿的回执，未自动重新生成。' })
        return
      } else {
        try {
          removeIfCurrent(pendingKey, requestId)
        } catch {
          setWarning(cacheFailed)
        }
      }
      throw e
    }
  }

  useEffect(() => {
    if (!key || !novelId || !index) return
    let cancelled = false
    const recover = async () => {
      setRecoveryError('')
      setRecovering(true)
      let saved: GenJob | null = null
      let pending = probe.requestId
      try {
        pending ||= localStorage.getItem(pendingKey) || ''
        const raw = JSON.parse(localStorage.getItem(key) || 'null')
        if (matchesPreview(raw, novelId, index, oid)) saved = raw
      } catch {
        setWarning(cacheFailed)
      }
      try {
        if (/^[a-z0-9_-]{1,64}$/i.test(pending)) {
          try {
            const live = await api.getPreviewReceipt(novelId, pending)
            if (cancelled) return
            if (live.previewRequestId !== pending || !matchesPreview(live, novelId, index, oid)) {
              setWarning('任务与当前章节不符，未载入候选稿。')
              return
            }
            setJob(live)
            return
          } catch (e) {
            if (cancelled) return
            if (!(e instanceof NotFoundError)) throw e
            try {
              removeIfCurrent(pendingKey, pending)
            } catch {
              setWarning(cacheFailed)
            }
            setWarning(probe.error || '未找到上次提交的候选稿任务，未重新生成。')
          }
        }
        if (!saved || latest.current) return
        if (saved.status === 'running') {
          try {
            const live = await api.getJob(saved.id)
            if (live.id !== saved.id || !matchesPreview(live, novelId, index, oid)) {
              setWarning('任务与当前章节不符，未载入候选稿。')
              return
            }
            saved = live
          } catch (e) {
            if (!(e instanceof NotFoundError)) throw e
            saved = { ...saved, status: 'error', proposals: [], error: '原任务已过期，保留上次缓存的片段供复制。' }
          }
        }
        if (!cancelled && !latest.current) setJob(saved)
      } catch {
        if (!cancelled) setRecoveryError('暂时无法接回候选稿。缓存已保留，请重新连接。')
      } finally {
        if (!cancelled) setRecovering(false)
      }
    }
    void recover()
    return () => {
      cancelled = true
    }
  }, [key, pendingKey, novelId, index, oid, setJob, probe])

  const flush = useCallback(
    (value: GenJob | null) => {
      if (!key || !novelId || !index) return
      try {
        if (!value) {
          if (active.current) {
            const prev = JSON.parse(localStorage.getItem(key) || 'null')
            if (prev?.id === active.current) localStorage.removeItem(key)
            active.current = ''
          }
          return
        }
        if (!matchesPreview(value, novelId, index, oid)) return
        const snapshot = JSON.stringify(previewSnapshot(value))
        localStorage.setItem(key, snapshot)
        if (value.previewRequestId) removeIfCurrent(pendingKey, value.previewRequestId)
        active.current = value.id
        lastWrite.current = Date.now()
        setWarning(prev => (prev === cacheFailed ? '' : prev))
      } catch {
        setWarning(cacheFailed)
      }
    },
    [key, pendingKey, novelId, index, oid]
  )

  // 首次、结束和离开立即写入。流式更新有尾次写入，模型停顿期间也不漏最后一段。
  useEffect(() => {
    const delay = job?.status === 'running' && active.current === job.id ? lastWrite.current + 1500 - Date.now() : 0
    if (delay <= 0) return flush(job)
    const timer = setTimeout(() => flush(job), delay)
    return () => clearTimeout(timer)
  }, [job, flush])
  useEffect(() => {
    const leave = () => {
      if (latest.current?.status === 'running') flush(latest.current)
    }
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, [flush])

  return { warning, recoveryError, recovering, retry: () => setProbe({ ...probe }), startPreview }
}
