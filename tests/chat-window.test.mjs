import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chatWindowBudget, streamChat } from '../server/ai-transport.mjs'

async function relay(t, respond) {
  const bodies = []
  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/search?')) return res.end(JSON.stringify({ results: [] }))
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    bodies.push(body)
    const response = respond(body, bodies.length)
    if (response.status) {
      res.writeHead(response.status).end(JSON.stringify({ error: { message: response.message } }))
    } else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`)
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, bodies }
}

const completion = (delta, finish_reason = 'stop') => ({ choices: [{ delta, finish_reason }] })
const thinking = completion({ reasoning_content: '推理' }, 'length')
const messages = [{ role: 'user', content: '测试' }]
async function consume(...args) {
  for await (const _part of streamChat(...args)) {
    // 读完整个流，直到模型回复或达到重试上限。
  }
}

const examples = [
  [{ contextTokens: 2048 }, 740, 512, 682],
  [{ contextTokens: 4096 }, 1650, 1024, 1365],
  [{ contextTokens: 16384 }, 7111, 4096, 5461],
  [{ local: true }, 1650, 1024, 1365],
  [{}, undefined, 16384, 32768]
]

test('管家按上下文总窗口分配文本和输出，缺省仅按本地连接回落', () => {
  for (const [conn, limit, maxTokens, outputCeiling] of examples) {
    assert.deepEqual(chatWindowBudget(conn), { limit, maxTokens, outputCeiling })
    if (limit !== undefined) assert.ok(Math.ceil(limit * 1.5) + 256 + outputCeiling <= (conn.contextTokens || 4096))
  }
})

for (const provider of ['openai', 'gemini']) {
  test(`${provider} 只返回思考时扩容到窗口预留上限，随后停止`, async t => {
    const { baseUrl, bodies } = await relay(t, () =>
      provider === 'gemini' ? { candidates: [{ content: { parts: [{ text: '推理', thought: true }] } }] } : thinking
    )
    const conn = { provider, baseUrl, apiKey: 'test', model: 'm', contextTokens: 2048 }
    await assert.rejects(consume(conn, { messages, maxTokens: 512 }), /只输出了思考/)
    assert.deepEqual(
      bodies.map(b => (provider === 'gemini' ? b.generationConfig.maxOutputTokens : b.max_tokens)),
      [512, 682]
    )
  })
}

test('400 降级按实际发送值缩小，仍显式携带上限，后续推理不能反弹', async t => {
  const { bodies, baseUrl } = await relay(t, (_body, n) =>
    n === 1 ? { status: 400, message: 'max_tokens exceeds limit' } : thinking
  )
  await assert.rejects(
    consume({ baseUrl, model: 'm', contextTokens: 2048, messages, maxTokens: 16384 }),
    /只输出了思考/
  )
  assert.deepEqual(
    bodies.map(b => b.max_tokens),
    [682, 341]
  )
})

test('管家三轮实际 HTTP 请求体共用模型配置的输入和输出预算', async t => {
  const actions = items => '正在处理。\n```json\n' + JSON.stringify({ actions: items }) + '\n```'
  const replies = [
    actions([{ type: 'webSearch', text: '时间线' }]),
    actions([{ type: 'targetWords', text: '待定' }]),
    actions([{ type: 'targetWords', text: '1500' }])
  ]
  let respond = (_body, n) => replies[n - 1] || '完成'
  const { baseUrl, bodies } = await relay(t, (body, n) => completion({ content: respond(body, n) }))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-chat-window-'))
  process.env.NOVEL_DATA_DIR = dir
  process.env.NOVEL_SEARCH_PROVIDER = 'searxng'
  process.env.SEARXNG_URL = baseUrl
  const { startServer, stopServer } = await import('../server/app.mjs')
  const base = `http://127.0.0.1:${await startServer(0)}`
  t.after(async () => {
    await stopServer()
    await fs.rm(dir, { recursive: true, force: true })
  })
  async function post(url, body) {
    const res = await fetch(base + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
    const data = await res.json()
    assert.ok(res.ok, data.error)
    return data
  }
  const novel = await post('/api/novels', { title: '窗口测试', genre: '测试' })
  for (const [conn, limit, maxTokens] of examples) {
    const model = await post('/api/models', { ...conn, baseUrl, model: 'm', name: '窗口测试', apiKey: 'test' })
    const start = bodies.length
    const message = start === 0 ? '查时间线，然后调整每章目标字数。' : '时间线。'.repeat(2000)
    const { jobId, sessionId } = await post('/api/chat', {
      novelId: novel.id,
      modelId: model.id,
      message,
      useKb: false,
      useWeb: start === 0,
      applyActions: start === 0
    })
    let job
    const until = Date.now() + 10000
    do {
      job = await (await fetch(`${base}/api/jobs/${jobId}`)).json()
      if (job.status !== 'running') break
      await delay(25)
    } while (Date.now() < until)
    assert.equal(job.status, 'done', job.error)
    const rounds = bodies.slice(start)
    const session = (await (await fetch(`${base}/api/novels/${novel.id}/chat/${sessionId}`)).json()).session
    assert.equal(session.messages.at(-2).content, message, '压缩仅作用于发往模型的消息')
    assert.deepEqual(session.messages.at(-1).contextUsage, job.contextUsage)
    assert.equal(
      job.contextUsage.textChars,
      rounds.at(-1).messages.reduce((sum, m) => sum + m.content.length, 0)
    )
    assert.equal(rounds.length, start === 0 ? 3 : 1)
    if (start === 0) assert.ok(job.actions.some(a => a.type === 'targetWords' && a.status === 'applied'))
    for (const { messages, max_tokens } of rounds) {
      assert.equal(max_tokens, maxTokens)
      const chars = messages.reduce((n, m) => n + m.content.length, 0)
      if (limit !== undefined) assert.ok(chars <= limit, `${chars} 个文本单位超出总预算 ${limit}`)
    }
  }

  const model = await post('/api/models', { name: '小窗口', model: 'm', baseUrl, local: true, contextTokens: 4096 })
  const run = async (book, message) => {
    const { jobId, sessionId } = await post('/api/chat', {
      novelId: book.id,
      modelId: model.id,
      applyActions: true,
      useWeb: true,
      allowDangerous: true,
      useKb: false,
      message
    })
    for (let i = 0; i < 200; i++) {
      const job = await (await fetch(`${base}/api/jobs/${jobId}`)).json()
      if (job.status !== 'running') {
        assert.equal(job.status, 'done', job.error)
        const session = (await (await fetch(`${base}/api/novels/${book.id}/chat/${sessionId}`)).json()).session
        assert.equal(session.messages.at(-2).content, message)
        return { job, last: session.messages.at(-1), book: await (await fetch(`${base}/api/novels/${book.id}`)).json() }
      }
      await delay(20)
    }
    assert.fail('管家任务未完成')
  }
  await t.test('委托中段的限制被节选时，即使模型仍输出动作，书名与回执都保持只读', async () => {
    const book = await post('/api/novels', { title: '原书名' })
    const restriction = '本轮只讨论标题，绝不能写入书名。'
    const message =
      '请看看《灯下旧信》。\n' +
      '前段材料。'.repeat(1000) +
      '\n' +
      restriction +
      '\n' +
      '末段材料。'.repeat(1000) +
      '\n给我意见。'
    respond = () =>
      actions([{ type: 'title', text: '灯下旧信' }, { type: 'webSearch', text: '灯' }, { type: 'clearChapters' }])
    const start = bodies.length
    const paused = await run(book, message)
    assert.equal(bodies.length - start, 1)
    assert.ok(bodies.at(-1).messages.at(-1).content.includes(restriction))
    assert.match(bodies.at(-1).messages[0].content, /只讨论/)
    assert.equal(paused.book.title, book.title)
    assert.deepEqual(paused.job.actions, [])
    assert.deepEqual(paused.last.actions, [])
    assert.equal(paused.last.contextUsage.actionsPaused, true)
    assert.match(paused.last.content, /自动操作已暂停/)
    assert.doesNotMatch(paused.last.content, /```/)
    assert.ok(!paused.last.needsPersist)
    respond = () => actions([{ type: 'title', text: '灯下旧信' }])
    const ok = await run(book, '现在将书名改为《灯下旧信》。')
    assert.equal(ok.book.title, '灯下旧信')
    assert.equal(ok.job.actions[0].status, 'applied')
  })

  const boundedRequest = '核对资料后改书名、简介和每章目标字数。' + '正文材料。'.repeat(174)
  await t.test('检索回喂才放不下委托时，首轮暂存动作和第二轮改名均暂停', async () => {
    const book = await post('/api/novels', { title: '检索原名' })
    const start = bodies.length
    respond = (_body, n) =>
      n === start + 1
        ? '材料。'.repeat(200) +
          actions([
            { type: 'webSearch', text: '资料' },
            { type: 'synopsis', text: '首轮暂存稿' }
          ])
        : actions([{ type: 'title', text: '模型备选名' }])
    const r = await run(book, boundedRequest)
    assert.equal(bodies.length - start, 2)
    assert.ok(bodies[start].messages.at(-1).content.includes(boundedRequest))
    assert.equal(r.book.title, book.title)
    assert.ok(!r.book.synopsis)
    assert.ok(r.last.contextUsage.actionsPaused)
    assert.deepEqual(r.job.actions, [])
  })
  await t.test('纠错回喂会节选委托时保留首轮真实回执，停止额外修正调用', async () => {
    const book = await post('/api/novels', { title: '纠错原名' })
    const start = bodies.length
    respond = () =>
      '初稿。'.repeat(200) +
      actions([
        { type: 'title', text: '首轮已改' },
        { type: 'targetWords', text: '待定' }
      ])
    const r = await run(book, boundedRequest)
    assert.equal(bodies.length - start, 1)
    assert.equal(r.book.title, '首轮已改')
    assert.deepEqual(
      r.job.actions.map(a => a.status),
      ['applied', 'rejected']
    )
    assert.match(r.last.content, /自动修正已暂停/)
  })
})
