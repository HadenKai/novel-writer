import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import ts from 'typescript'
import vm from 'node:vm'

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'writer-guard-'))
process.env.NOVEL_DATA_DIR = data
const { startServer, stopServer, applyChatActions } = await import('../server/app.mjs')
const { readJson, readJsonAsync, updateJson, writeJson, saveChat, readChatStore, createChatSession, chatFile } =
  await import('../server/store.mjs')
const { extractChatActions } = await import('../server/ai.mjs')

test('指定模型失效或名称不唯一时拒绝请求，未指定才使用默认设置', async () => {
  const { selectModel } = await import('../server/models.mjs')
  const models = [
    { id: 'a', name: '重名' },
    { id: 'b', name: '重名', isDefault: true },
    { id: 'c', name: '唯一' }
  ]
  assert.equal(selectModel(models, 'a').id, 'a')
  assert.equal(selectModel(models, '唯一').id, 'c')
  assert.equal(selectModel(models, '重名'), null)
  assert.equal(selectModel(models, '已删除'), null)
  assert.equal(selectModel(models, '').id, 'b')
})

test('候选缓存核对作品和章节归属，不保留推理、提示词和重复正文', () => {
  const code = ts.transpileModule(
    fs.readFileSync(new URL('../src/lib/hooks/useChapterPreview.ts', import.meta.url), 'utf8'),
    {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }
  ).outputText
  const context = { exports: {}, require: () => ({}) }
  vm.runInNewContext(code, context)
  const { matchesPreview, previewSnapshot } = context.exports
  const proposal = { oid: 'first', index: 1, title: '标题', content: '候选', original: '原稿' }
  const sample = previewSnapshot({
    id: 'req',
    novelId: 'abc',
    chapterIndex: 1,
    chapterOid: 'first',
    status: 'done',
    proposals: [proposal],
    stream: '候选',
    reasoning: '内部推理',
    extraPrompt: '一段提示'
  })
  assert.equal(sample.stream, '')
  assert.equal(sample.reasoning, '')
  assert.equal(sample.extraPrompt, undefined)
  assert.ok(matchesPreview(sample, 'abc', 2, 'first'))
  assert.ok(!matchesPreview(sample, 'other', 1, 'first'))
  assert.ok(!matchesPreview(sample, 'abc', 1, 'other'))
  assert.ok(!matchesPreview({ ...sample, proposals: [{ ...proposal, oid: 'other' }] }, 'abc', 1, 'first'))
  assert.ok(!matchesPreview({ ...sample, type: 'chat' }, 'abc', 1, 'first'))
  assert.ok(!matchesPreview({ ...sample, previewOnly: false }, 'abc', 1, 'first'))
  assert.ok(!matchesPreview({ ...sample, proposals: [null] }, 'abc', 1, 'first'))
})

test('读缓存不共享可变对象，事务放弃与异常不会留下未提交内容', async () => {
  const file = path.join(data, 'cache.json')
  writeJson(file, { c: [{ v: 1 }] })
  readJson(file).c[0].v = 42
  const other = await readJsonAsync(file)
  assert.equal(other.c[0].v, 1)
  other.c[0].v = 44
  await updateJson(file, draft => {
    draft.c.pop()
    return null
  })
  await assert.rejects(
    updateJson(file, draft => {
      draft.c.pop()
      throw new Error('abort')
    })
  )
  assert.deepEqual(readJson(file), { c: [{ v: 1 }] })
})

test('不接受带尾巴、截断或多块动作，允许完整的 JSON 尾块', () => {
  const block = '{"actions":[{"type":"deleteNovel"}]}'
  for (const s of [block.slice(0, -1), block + ' 更多内容', block + '\n' + block, '```json\n' + block]) {
    const result = extractChatActions(s, { strict: true })
    assert.deepEqual(result.actions, [])
    assert.ok(result.malformed)
  }
  assert.equal(extractChatActions('已处理。\n```json\n' + block + '\n```', { strict: true }).actions.length, 1)
})

test('不允许同名覆盖或更换人物 ID；拒绝跨范围和重复段号清空', () => {
  const book = {
    characters: [{ id: 'x', name: '甲', notes: '旧', portrait: 'photo' }],
    plotlines: [{ name: '旧线', beats: [{ title: '原节点' }] }],
    chapters: [{ index: 1, content: '甲\n乙' }]
  }
  const result = applyChatActions(book, [
    { type: 'addCharacter', text: '{"name":"甲"}' },
    { type: 'addPlotline', text: '{"name":"旧线"}' },
    { type: 'updateCharacter', text: '{"id":"y","name":"甲","portrait":"other","notes":"新"}' },
    { type: 'deleteParagraph', chapter: 1, text: '{"list":[1,1,2]}' },
    { type: 'deleteParagraph', chapter: 1, text: '{"start":4294967297}' },
    { type: 'chapterContent', chapter: -1, text: '新章' },
    { type: 'constructor', text: 'test' }
  ])
  assert.deepEqual(
    result.map(x => x.status),
    ['rejected', 'rejected', 'applied', 'rejected', 'rejected', 'rejected', 'rejected']
  )
  assert.deepEqual(book.characters, [{ id: 'x', name: '甲', notes: '新', portrait: 'photo' }])
  assert.equal(book.plotlines[0].beats.length, 1)
  assert.equal(book.chapters[0].content, '甲\n乙')
})

test('已删除的会话及过时的进度不能重新写入', async () => {
  const id = 'guard'
  const session = await createChatSession(id)
  await saveChat(id, [{ role: 'user', content: '新消息' }], session.id)
  await assert.rejects(saveChat(id, [], session.id, { checkpoint: 'old' }))
  await assert.rejects(saveChat(id, [], session.id, { expected: [] }))
  assert.equal(readChatStore(id).sessions[0].messages[0].content, '新消息')
  writeJson(chatFile(id), { sessions: [] })
  await assert.rejects(saveChat(id, [{ role: 'assistant', content: '迟到' }], session.id))
  assert.equal(readChatStore(id).sessions.length, 0)
})

test('相同请求并发写入两个会话，只落盘一次', async () => {
  const book = 'receipt'
  const a = await createChatSession(book)
  const b = await createChatSession(book)
  const requestId = 'one'
  const res = await Promise.allSettled(
    [a, b].map(s => saveChat(book, [{ role: 'user', content: '测试', requestId }], s.id, { requestId }))
  )
  assert.equal(res.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(res.find(r => r.status === 'rejected').reason.status, 409)
  assert.equal(readChatStore(book).sessions.flatMap(s => s.messages).length, 1)
})

test('草稿和队列重启恢复、作用域隔离、删除回收、存储失败提示、旧高风险权限失效', () => {
  const code = ts.transpileModule(fs.readFileSync(new URL('../src/lib/chatDraft.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const storage = () => ({
    getItem(k) {
      return this[k] ?? null
    },
    setItem(k, v) {
      this[k] = v
    },
    removeItem(k) {
      delete this[k]
    }
  })
  const localStorage = storage()
  const reopen = () => {
    const context = { exports: {}, localStorage, sessionStorage: storage() }
    vm.runInNewContext(code, context)
    return context.exports
  }
  localStorage.setItem('chatAgentFlags', '{"butler":true,"allowDangerous":true}')
  const d = reopen()
  assert.equal(d.getAgentFlags().allowDangerous, false)
  d.setAgentFlags({ butler: true, allowDangerous: true })
  assert.equal(reopen().getAgentFlags().allowDangerous, false)
  d.setChatDraft('a', { input: '甲', queued: [{ id: '1', text: '等候' }] }, 's')
  d.setChatDraft('a', { input: '另一个会话' }, 't')
  d.setChatDraft('b', { input: '乙' }, 's')
  const next = reopen()
  assert.equal(next.getChatDraft('a', 's').queued[0].text, '等候')
  assert.equal(next.getChatDraft('a', 't').input, '另一个会话')
  next.setChatDraft('a', { pendingRequestId: 'sent-1' }, 't')
  const resumed = reopen()
  assert.equal(resumed.getChatDraft('a', 't').pendingRequestId, 'sent-1')
  resumed.setChatDraft('a', { input: '另一条草稿' }, 't')
  resumed.reconcileChatDraft('a', 't', new Set(['sent-1']))
  assert.equal(reopen().getChatDraft('a', 't').input, '另一条草稿')
  resumed.setChatDraft(
    'a',
    {
      pendingRequestId: 'sent-2',
      selChapter: 1,
      selParas: [2],
      queued: [
        { id: 'a1', text: '已发' },
        { id: 'a2', text: '仍在排队' }
      ]
    },
    't'
  )
  resumed.reconcileChatDraft('a', 't', new Set(['sent-2', 'a1']))
  const latest = reopen().getChatDraft('a', 't')
  assert.equal(latest.input, '')
  assert.equal(latest.selChapter, 0)
  assert.equal(latest.queued.length, 1)
  assert.equal(latest.queued[0].text, '仍在排队')
  next.forgetChatDraft('a', 's')
  assert.equal(reopen().getChatDraft('a', 's').input, '')
  next.forgetBookDrafts('a')
  assert.equal(reopen().getChatDraft('a', 't').input, '')
  assert.equal(reopen().getChatDraft('b', 's').input, '乙')
  localStorage.setItem = () => {
    throw new Error('quota')
  }
  assert.equal(next.setChatDraft('b', { input: '内存' }, 's'), false)
  assert.equal(next.getChatDraft('b', 's').input, '内存')
})

test('管家真实 HTTP 链路：权限、重复提交、进度、缓存用量、并发与撤销', { timeout: 45000 }, async t => {
  const base = 'http://127.0.0.1:' + (await startServer(0))
  const call = async (url, body, method = body ? 'POST' : 'GET') => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    return { status: res.status, ...(await res.json()) }
  }
  let count = 0
  let scenario
  const relay = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      count++
      const { actions, finish = 'stop', cached = 0, hold } = scenario
      const send = obj => res.write('data: ' + JSON.stringify(obj) + '\n\n')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      send({ choices: [{ delta: { content: '正在整理。' } }] })
      const done = () => {
        send({
          choices: [
            { delta: { content: '\n```json\n' + JSON.stringify({ actions }) + '\n```' }, finish_reason: finish }
          ]
        })
        send({ choices: [], usage: { prompt_tokens_details: { cached_tokens: cached } } })
        res.end(finish ? 'data: [DONE]\n\n' : '')
      }
      if (hold) hold(done)
      else done()
    })
  })
  await new Promise(r => relay.listen(0, '127.0.0.1', r))
  t.after(async () => {
    relay.closeAllConnections()
    relay.close()
    await stopServer()
  })
  const model = await call('/api/models', {
    model: 'guard',
    name: '测试',
    apiKey: 'test',
    baseUrl: 'http://127.0.0.1:' + relay.address().port + '/v1'
  })
  const book = await call('/api/novels', { title: '原书', genre: '测试', modelId: model.id })
  const url = '/api/novels/' + book.id
  await call(url + '/import', { text: '第一章 标题\n初始正文。\n\n结尾。', replace: true })
  assert.equal(
    (
      await call('/api/chat', {
        novelId: book.id,
        message: '测试',
        attachments: [{ kind: 'image', file: 'missing.png' }]
      })
    ).status,
    400
  )
  assert.equal((await call(url + '/chat')).sessions.length, 0)
  const sessionId = (await call(url + '/chat', {})).session.id
  const send = (options = {}) =>
    call('/api/chat', { novelId: book.id, sessionId, message: '请修改', applyActions: true, ...options })
  const wait = async id => {
    for (let i = 0; i < 120; i++) {
      const job = await call('/api/jobs/' + id)
      if (job.status !== 'running') return job
      await new Promise(r => setTimeout(r, 30))
    }
    assert.fail('timeout')
  }
  const run = async (actions, opts = {}, extra = {}) => {
    scenario = { actions, ...extra }
    const start = await send(opts)
    assert.equal(start.status, 202, start.error)
    return wait(start.jobId)
  }
  const change = { type: 'title', text: '新版' }
  const del = { type: 'deleteNovel' }
  const chapter = { type: 'chapterContent', chapter: 1, text: 'AI 内容。' }
  assert.equal((await send({ sessionId: 'missing' })).status, 404)
  assert.equal((await send({ attachments: [{ kind: 'image', file: 'missing.png' }] })).status, 400)
  assert.equal(
    (await call('/api/generate/chapter', { novelId: book.id, chapterIndex: 1, kind: 'unknown' })).status,
    400
  )
  const expectedChapter = (await call(url)).chapters[0]
  const preview = {
    novelId: book.id,
    chapterIndex: 1,
    previewOnly: true,
    previewRequestId: 'one-preview',
    expectedChapter
  }
  const generate = opts => call('/api/generate/chapter', { ...preview, ...opts })
  assert.equal((await send({ modelId: 'unknown' })).status, 400)
  assert.equal((await generate({ modelId: 'unknown' })).status, 400)
  assert.equal((await generate({ previewOnly: 'false' })).status, 400)
  assert.equal((await generate({ previewOnly: false })).status, 400)
  for (const patch of [{ oid: 'wrong' }, { title: '变动' }, { content: '原文已修改' }]) {
    assert.equal((await generate({ expectedChapter: { ...expectedChapter, ...patch } })).status, 409)
  }
  assert.equal(count, 0)
  scenario = { actions: [] }
  const accepted = await generate()
  assert.equal(accepted.status, 202)
  assert.equal((await wait(accepted.jobId)).status, 'done')
  assert.equal((await call(url + '/preview-receipts/one-preview')).id, accepted.jobId)
  assert.equal((await call('/api/novels/another/preview-receipts/one-preview')).status, 404)
  assert.equal((await generate()).status, 409)
  assert.equal(count, 1)
  assert.deepEqual((await call(url)).chapters[0], expectedChapter)
  assert.equal((await run([change], { applyActions: 'false' })).actions.length, 0)
  assert.equal((await run([del], { allowDangerous: 'true' })).actions[0].status, 'rejected')
  assert.equal((await run([del, change], { allowDangerous: true })).actions[0].status, 'failed')
  assert.equal((await run([change], {}, { finish: 'length' })).actions.length, 0)
  assert.equal((await run([change], {}, { finish: null })).status, 'error')
  for (const options of [{}, { useWeb: 'true' }]) {
    const n = count
    const noNetwork = await run([{ type: 'webSearch', text: '测试' }, change], options)
    assert.equal(noNetwork.actions.length, 0)
    assert.equal(count, n + 1)
  }
  const prior = count
  const blocked = await run([{ type: 'webSearch', text: '测试' }, change], { useWeb: false })
  assert.equal(blocked.actions.length, 0)
  assert.equal(count, prior + 1)
  assert.equal((await call(url)).title, '原书')
  const result = await run([change], { requestId: 'q1' }, { cached: 128 })
  assert.equal(result.contextUsage.cachedTokens, 128)
  assert.equal((await send({ requestId: 'q1' })).status, 409)
  assert.equal((await send({ requestId: 'bad!' })).status, 400)
  assert.deepEqual(await call(url + '/chat-receipts/q1'), { status: 200, sessionId, jobId: result.id })
  assert.equal((await call('/api/novels/another/chat-receipts/q1')).status, 404)
  assert.equal((await call(url + '/chat-receipts/missing')).status, 404)
  const actionId = result.actions[0].actionId
  assert.ok(actionId)
  const undo = actionId => call(url + '/chat/undo', { actionId, sessionId, action: { type: 'title', before: '伪造' } })
  assert.equal((await undo('fake')).status, 404)
  assert.equal((await undo(actionId)).status, 200)
  assert.equal((await call(url)).title, '原书')
  assert.equal((await undo(actionId)).status, 409)
  const saved = (await call(url + '/chat/' + sessionId)).session.messages.at(-1)
  assert.ok(saved.actions[0].undoneAt)
  assert.equal(saved.contextUsage.cachedTokens, 128)
  const edited = await run([chapter])
  assert.equal(edited.contextUsage.cachedTokens, 0)
  const oldId = edited.actions[0].actionId
  const { promise, resolve } = Promise.withResolvers()
  scenario = { actions: [chapter], hold: resolve }
  const inflight = await send({ requestId: 'live' })
  assert.deepEqual(await call(url + '/chat-receipts/live'), { status: 200, sessionId, jobId: inflight.jobId })
  const finish = await promise
  assert.equal((await call(url + '/chat/' + sessionId, undefined, 'DELETE')).status, 409)
  assert.equal((await call(url + '/chat', undefined, 'DELETE')).status, 409)
  assert.equal((await call(url, undefined, 'DELETE')).status, 409)
  assert.equal(readChatStore(book.id).sessions[0].messages.at(-1).checkpoint, inflight.jobId)
  assert.equal((await call(url + '/chat/' + sessionId)).session.messages.at(-1).role, 'user')
  await call(url + '/chapters/1', { content: '作者刚写的内容。' }, 'PUT')
  finish()
  const stale = await wait(inflight.jobId)
  assert.equal(stale.actions[0].status, 'failed')
  assert.equal((await undo(oldId)).status, 409)
  assert.equal((await call(url + '/chat/persist', { chapter: 1, text: '旧请求', expectedContent: '旧稿' })).status, 409)
  assert.equal((await call(url)).chapters[0].content, '作者刚写的内容。')
  const before = (await call(url)).chapters[0]
  const replacement = await run([chapter])
  assert.equal((await undo(replacement.actions[0].actionId)).status, 200)
  assert.deepEqual((await call(url)).chapters[0], before)
})
