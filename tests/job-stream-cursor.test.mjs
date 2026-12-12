import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

async function localServer(handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

async function* frames(url, signal) {
  const res = await fetch(url, { signal })
  assert.equal(res.status, 200)
  let buf = ''
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    buf += chunk
    let end
    while ((end = buf.indexOf('\n\n')) >= 0) {
      yield JSON.parse(buf.slice(5, end))
      buf = buf.slice(end + 2)
    }
  }
}

test('检索换轮后，实时 SSE、同长轮询与超长重连均恢复运行中的预览', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-stream-cursor-'))
  const first = '检索中\n```json\n{"actions":[{"type":"webSearch","text":"珠海"}]}\n```'
  const second = '新'.repeat(first.length)
  const suffix = '，来自第二轮。'
  const searchGate = Promise.withResolvers()
  const search = await localServer(async (_req, res) => {
    await searchGate.promise
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ results: [{ title: '来源', url: 'https://example.com/doc', content: '本地测试资料' }] }))
  })
  Object.assign(process.env, { NOVEL_SEARCH_PROVIDER: 'searxng', SEARXNG_URL: search.url, NOVEL_DATA_DIR: tmp })
  const requests = []
  let upstream
  const writeChunk = (res, content) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
  const relay = await localServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (requests.length === 1) {
      writeChunk(res, first)
      res.end('data: [DONE]\n\n')
    } else {
      upstream = res
      writeChunk(res, second)
    }
  })
  const { startServer, stopServer } = await import('../server/app.mjs')
  const base = `http://127.0.0.1:${await startServer(0)}`
  const ctrl = new AbortController()
  const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)])
  const post = async (route, body = {}) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    })
    assert.ok(res.ok)
    return res.json()
  }
  try {
    const model = await post('/api/models', {
      name: '游标测试',
      baseUrl: relay.url + '/v1',
      apiKey: 'test',
      model: 'm'
    })
    const novel = await post('/api/novels', { title: '临时测试书' })
    const chat = await post('/api/chat', {
      novelId: novel.id,
      modelId: model.id,
      message: '查珠海',
      useWeb: true,
      applyActions: true
    })
    const url = `${base}/api/jobs/${chat.jobId}`
    // 控制采样窗口，确保活动连接确实错过清空到再次增长的全过程。
    let pauseSample = false
    const realInterval = globalThis.setInterval
    const clock = t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) =>
      realInterval(
        ms === 100
          ? () => {
              if (!pauseSample) fn(...args)
            }
          : fn,
        ms,
        ...args
      )
    )
    const waitForStream = async expected => {
      while ((await (await fetch(url, { signal })).json()).stream !== expected) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    const live = frames(url + '/events', signal)
    const next = async (channel = live) => {
      const frame = await channel.next()
      assert.equal(frame.done, false)
      return frame.value
    }
    const oldRev = (await next()).meta.revision
    let frame
    do {
      frame = await next()
    } while (frame.meta)
    assert.equal(frame.stream, first)
    clock.mock.restore()
    pauseSample = true
    searchGate.resolve()
    await waitForStream(second)
    assert.equal(requests.length, 2)
    assert.match(requests[1].messages.at(-1).content, /example\.com\/doc/)

    // 兜底轮询只见过第一轮，服务端此刻已经等长，无法靠任何长度回退自愈。
    const poll = async query => (await fetch(`${url}?since=${first.length},0${query}`, { signal })).json()
    const replaced = await poll(`&rev=${oldRev}`)
    assert.equal(replaced.status, 'running')
    assert.equal(replaced.delta.reset, true)
    assert.equal(replaced.delta.stream, second)
    const rev = replaced.revision
    assert.notEqual(rev, oldRev)

    writeChunk(upstream, suffix)
    await waitForStream(second + suffix)
    pauseSample = false
    do {
      frame = await next()
    } while (frame.meta)
    assert.equal(frame.reset, true)
    assert.equal(frame.revision, rev)
    assert.equal((await next()).stream, second + suffix)
    assert.equal((await poll(`&rev=${rev}`)).delta.stream, suffix)
    assert.equal((await poll('')).delta.stream, suffix)

    // 这个连接的第一拍就已超过旧长度，必须在首个正文帧完整重放第二轮。
    const resumed = frames(`${url}/events?sl=${first.length}&rl=0&rev=${oldRev}`, signal)
    assert.equal((await next(resumed)).meta.status, 'running')
    assert.equal((await next(resumed)).reset, true)
    assert.equal((await next(resumed)).stream, second + suffix)
    await post(`/api/jobs/${chat.jobId}/stop`)
    do {
      frame = await next()
    } while (!frame.done)
    assert.equal(frame.job.status, 'stopped')
  } finally {
    searchGate.resolve()
    ctrl.abort()
    upstream?.end()
    for (const { server } of [search, relay]) {
      server.closeAllConnections()
      server.close()
    }
    await stopServer()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
