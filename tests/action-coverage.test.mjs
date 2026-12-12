// 动作覆盖与自愈回环。
//
// 两个需求：
//  1. 「漏改一处即静默失败」的正面防线 —— 注册表里声明的每种动作，都必须被
//     applyChatActions 真正处理。以前往 types.ts 加动作却忘了在巨型 if 里加分支，
//     表现只是模型收到一句「动作暂未实现」，作者完全看不出来。
//  2. 参考 coding agent 的「工具结果回喂」：动作被拒时把拒因回喂一次让模型自修。
//     这里用本地假中转站，让模型第一次给坏动作、第二次给好动作，验证回环真的生效。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-action-coverage-'))
process.env.NOVEL_DATA_DIR = tmpData

const { startServer, stopServer, applyChatActions, undoChatAction } = await import('../server/app.mjs')
const { TOOLS, TEXT_KIND } = await import('../server/agent/tools.mjs')
const { chatMessages, extractChatActions } = await import('../server/ai.mjs')
const { snapshotChapters } = await import('../server/store.mjs')

/** 按 text 形态给一个能走进实现分支的样本（只求走到分支，不追求语义正确） */
const SAMPLE = {
  [TEXT_KIND.text]: '示例内容',
  [TEXT_KIND.json]:
    '{"name":"测试","role":"配角","title":"示例","summary":"示例","goal":"示例","start":1,"replacement":"示例","plotline":"主线"}',
  [TEXT_KIND.number]: '30',
  [TEXT_KIND.enum]: 'first',
  [TEXT_KIND.name]: '测试',
  [TEXT_KIND.none]: ''
}

const baseNovel = () => ({
  id: 'cov',
  title: '覆盖测试',
  genre: '测试',
  authorStyleId: '',
  templateId: '',
  skillIds: [],
  characters: [{ id: 'c1', name: '测试', role: '配角', personality: '', appearance: '', background: '', notes: '' }],
  plotlines: [
    { id: 'p1', name: '主线', type: '主线', goal: '', description: '', status: 'active', beats: [], characters: [] }
  ],
  outline: [{ index: 1, title: '第一章', summary: '摘要', customPrompt: '', oid: 'o1' }],
  chapters: [
    { index: 1, title: '第一章', content: '第一段。\n\n第二段。\n\n第三段。', words: 13, status: 'done', oid: 'o1' }
  ],
  modelId: '',
  chapterCount: 12,
  targetWords: 2000,
  pov: 'third',
  linkContext: true,
  mobileReading: false
})

// 已下线的 execute 动作：提示词禁止输出，后端也必须拒绝（防模型不守规矩触发整书连写）
const RETIRED_ACTIONS = ['generateMaster', 'generateOutline', 'rewriteOutline', 'writeChapter', 'generateAll']

test('动作覆盖：注册表里的每种动作都能走到 applyChatActions 的实现分支', () => {
  const misses = []
  for (const tool of TOOLS) {
    if (RETIRED_ACTIONS.includes(tool.name)) continue
    const applied = applyChatActions(baseNovel(), [{ type: tool.name, chapter: 1, text: SAMPLE[tool.kind] }], {
      spawnJob: () => ({ id: 'job-x' }),
      models: [],
      allowDangerous: true
    })
    assert.equal(applied.length, 1, `${tool.name} 未产出结果`)
    if (/暂未实现/.test(applied[0].reason || '')) misses.push(tool.name)
  }
  assert.deepEqual(misses, [], `以下动作在 applyChatActions 里没有实现分支，会被静默拒绝：${misses.join(', ')}`)
})

test('已下线动作一律拒绝，且不会触发任何后台任务', () => {
  let spawned = 0
  for (const name of RETIRED_ACTIONS) {
    const applied = applyChatActions(baseNovel(), [{ type: name, chapter: 1, text: '' }], {
      spawnJob: () => {
        spawned++
        return { id: 'job-x' }
      },
      models: [],
      allowDangerous: true
    })
    assert.equal(applied.length, 1, `${name} 应产出结果`)
    assert.equal(applied[0].status, 'rejected', `${name} 已下线，必须被拒`)
    assert.match(applied[0].reason || '', /已下线/)
  }
  assert.equal(spawned, 0, '已下线动作不应 spawn 任何任务')
})

test('deleteParagraph 接受承诺的纯文本格式："2" / "2,3" / 非连续 "1,3,5"', () => {
  const five = () => {
    const n = baseNovel()
    n.chapters[0].content = '第一段。\n\n第二段。\n\n第三段。\n\n第四段。\n\n第五段。'
    return n
  }
  const single = applyChatActions(five(), [{ type: 'deleteParagraph', chapter: 1, text: '2' }], { models: [] })
  assert.equal(single[0].status, 'applied', `纯数字应被接受：${single[0].reason || ''}`)

  const n2 = five()
  const range = applyChatActions(n2, [{ type: 'deleteParagraph', chapter: 1, text: '2,3' }], { models: [] })
  assert.equal(range[0].status, 'applied', `逗号连续段号应被接受：${range[0].reason || ''}`)
  assert.equal(n2.chapters[0].content, '第一段。\n\n第四段。\n\n第五段。')

  const n3 = five()
  const scattered = applyChatActions(n3, [{ type: 'deleteParagraph', chapter: 1, text: '1,3,5' }], { models: [] })
  assert.equal(scattered[0].status, 'applied', `非连续段号应被接受：${scattered[0].reason || ''}`)
  assert.equal(n3.chapters[0].content, '第二段。\n\n第四段。')
  assert.equal(undoChatAction(n3, scattered[0]).ok, true)
  assert.equal(n3.chapters[0].content, '第一段。\n\n第二段。\n\n第三段。\n\n第四段。\n\n第五段。')
})

test('扁平字段输出不再被误拒：removeCharacter 顶层 name 经 extractChatActions 保留', () => {
  const { actions } = extractChatActions('```json\n{"actions":[{"type":"removeCharacter","name":"测试"}]}\n```')
  const novel = baseNovel()
  const applied = applyChatActions(novel, actions, { models: [] })
  assert.equal(applied[0].status, 'applied', `扁平 name 应被保留并生效：${applied[0].reason || ''}`)
  assert.equal(novel.characters.length, 0)
})

test('追加类动作语义：写复数字段、提示词可读、撤销恢复原值', () => {
  const novel = baseNovel()
  novel.elements = '已有元素'
  novel.extraRequirements = '已有要求'
  const applied = applyChatActions(
    novel,
    [
      { type: 'element', text: '新增剧情元素' },
      { type: 'extraRequirement', text: '新增额外要求' }
    ],
    { models: [] }
  )
  assert.deepEqual(
    applied.map(a => a.status),
    ['applied', 'applied']
  )
  // 落库到真实字段：此前 bug 写单数幻影字段，所有提示词读复数，追加静默无效
  assert.equal(novel.elements, '已有元素\n新增剧情元素')
  assert.equal(novel.extraRequirements, '已有要求\n新增额外要求')
  assert.equal(novel.element, undefined, '不应产生单数幻影字段')
  assert.equal(novel.extraRequirement, undefined)
  const prompt = JSON.stringify(chatMessages(novel, []))
  assert.match(prompt, /新增剧情元素/)
  assert.match(prompt, /新增额外要求/)
  // 撤销恢复原值，而不是把从幻影字段读出的空串盖回真实字段
  assert.equal(undoChatAction(novel, applied[0]).ok, true)
  assert.equal(undoChatAction(novel, applied[1]).ok, true)
  assert.equal(novel.elements, '已有元素')
  assert.equal(novel.extraRequirements, '已有要求')
})

test('追加类动作：空内容被拒并给出原因', () => {
  const applied = applyChatActions(baseNovel(), [{ type: 'element', text: '' }], { models: [] })
  assert.equal(applied[0].status, 'rejected')
  assert.match(applied[0].reason, /为空/)
})

test('旧数据迁移：单数幻影字段合并回复数字段后清除', { timeout: 20000 }, async () => {
  const port = await startServer(0)
  const base = `http://127.0.0.1:${port}`
  try {
    const created = await (
      await fetch(base + '/api/novels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '迁移测试', genre: '测试' })
      })
    ).json()
    // 直接往盘上文件里塞旧版 bug 写出的幻影字段
    const file = path.join(tmpData, 'novels', `${created.id}.json`)
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.elements = '正常元素'
    raw.element = '误写的元素'
    raw.extraRequirement = '误写的要求'
    fs.writeFileSync(file, JSON.stringify(raw))
    const got = await (await fetch(`${base}/api/novels/${created.id}`)).json()
    assert.match(got.elements, /正常元素/)
    assert.match(got.elements, /误写的元素/)
    assert.match(got.extraRequirements, /误写的要求/)
    assert.equal(got.element, undefined)
    assert.equal(got.extraRequirement, undefined)
  } finally {
    await stopServer()
  }
})

test('删整章需要高风险授权，获授权才会删空并留历史快照', () => {
  const novel = baseNovel()
  const denied = applyChatActions(novel, [{ type: 'deleteParagraph', chapter: 1, text: '{"start":1,"count":0}' }])
  assert.equal(denied[0].status, 'rejected')
  assert.match(novel.chapters[0].content, /第一段/)
  const applied = applyChatActions(novel, [{ type: 'deleteParagraph', chapter: 1, text: '{"start":1,"count":0}' }], {
    allowDangerous: true,
    models: []
  })
  assert.equal(applied[0].status, 'applied')
  assert.equal(novel.chapters[0].content, '')
  const file = path.join(tmpData, 'history', 'cov.json')
  assert.ok(fs.existsSync(file), '整章删空应留历史快照')
  const list = JSON.parse(fs.readFileSync(file, 'utf8'))
  const entry = list.find(h => /删空第1章前/.test(h.label))
  assert.ok(entry, '快照标签应标明删空')
  const restored = snapshotChapters(novel, entry.snapshot)
  assert.match(restored[0].content, /第一段/)
})

test('删除部分段落不触发历史快照（动作快照已够撤销）', () => {
  const novel = baseNovel()
  novel.id = 'cov-partial'
  const applied = applyChatActions(novel, [{ type: 'deleteParagraph', chapter: 1, text: '{"start":2,"count":1}' }], {
    models: []
  })
  assert.equal(applied[0].status, 'applied')
  assert.match(novel.chapters[0].content, /第一段/)
  assert.equal(fs.existsSync(path.join(tmpData, 'history', 'cov-partial.json')), false)
})

// 每次新建临时书和模型。模型请求只发给当前 loopback relay，书稿、会话均从盘上复核。
async function runActionChat(rounds, { prepare, allowDangerous = false, useWeb = false } = {}) {
  const received = []
  let childRequests = 0
  const relay = http.createServer((req, res) => {
    if (!req.url.includes('/chat/completions')) {
      res.writeHead(404).end('no')
      return
    }
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      const isChild = JSON.parse(raw).model === 'child'
      if (isChild) childRequests++
      else received.push(raw)
      const actions = rounds[received.length - 1] || []
      const content = isChild ? '灵感任务完成。' : `好的。\n\n\`\`\`json\n${JSON.stringify({ actions })}\n\`\`\``
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(r => relay.listen(0, '127.0.0.1', r))
  const relayBase = `http://127.0.0.1:${relay.address().port}`

  const port = await startServer(0)
  const base = `http://127.0.0.1:${port}`
  const post = (url, body) =>
    fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

  try {
    const model = await (
      await post('/api/models', {
        name: '回环模拟',
        baseUrl: `${relayBase}/v1`,
        apiKey: 'sk-test',
        model: 'm',
        isDefault: false
      })
    ).json()

    const child = await (
      await post('/api/models', {
        name: '后台任务模拟',
        baseUrl: `${relayBase}/v1`,
        apiKey: 'sk-test',
        model: 'child'
      })
    ).json()
    const novel = await (await post('/api/novels', { title: '回环测试书', genre: '测试', modelId: child.id })).json()
    // 正文必须走导入接口写入：PUT /api/novels/:id 刻意不接受 chapters（章节有专用接口）
    const imported = await (
      await post(`/api/novels/${novel.id}/import`, {
        text: '第一章 开端\n第一段。\n\n第二段。\n\n第三段。',
        replace: true
      })
    ).json()
    assert.ok(imported.chapters >= 1, '导入应至少生成一章正文')
    const file = path.join(tmpData, 'novels', `${novel.id}.json`)
    prepare?.(file)

    const chat = await (
      await post('/api/chat', {
        novelId: novel.id,
        message: '请执行本轮委托的编辑',
        modelId: model.id,
        applyActions: true,
        useWeb,
        allowDangerous
      })
    ).json()
    assert.ok(chat.jobId)

    let job = null
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 100))
      job = await (await fetch(`${base}/api/jobs/${chat.jobId}`)).json()
      if (job.status !== 'running') break
    }
    assert.equal(job.status, 'done', `对话任务应正常结束，实际：${job.status} ${job.error || ''}`)

    for (const started of job.actions.filter(a => a.status === 'started')) {
      for (let i = 0; i < 60; i++) {
        const childJob = await (await fetch(`${base}/api/jobs/${started.jobId}`)).json()
        if (childJob.status === 'done') break
        assert.equal(childJob.status, 'running', childJob.error)
        await new Promise(r => setTimeout(r, 50))
      }
    }
    const recycled = !fs.existsSync(file)
    const archive = path.join(tmpData, 'recycle', novel.id)
    const sessionFile = recycled
      ? path.join(archive, `${novel.id}.chat.json`)
      : path.join(tmpData, 'chats', `${novel.id}.json`)
    const stored = JSON.parse(fs.readFileSync(sessionFile, 'utf8'))
    const last = stored.sessions.find(s => s.id === chat.sessionId).messages.at(-1)
    assert.deepEqual(last.actions, job.actions, '会话与任务应展示相同的逐项回执')
    const after = await (await fetch(`${base}/api/novels/${novel.id}`)).json()
    const diskFile = recycled ? path.join(archive, `${novel.id}.json`) : file
    const disk = JSON.parse(fs.readFileSync(diskFile, 'utf8'))
    const contents = book => book.chapters.map(c => [c.index, c.content])
    if (!recycled) assert.deepEqual(contents(after), contents(disk), '读取缓存不能显示写盘失败的改稿')
    return { received, job, last, disk, childRequests, recycled }
  } finally {
    relay.close()
    await stopServer()
  }
}

const append = { type: 'appendChapter', chapter: 1, text: '只追加一次。' }
const badInsert = { type: 'insertParagraph', chapter: 1, start: 1, replacement: '' }
const fixedInsert = { type: 'insertParagraph', chapter: 1, text: { start: 1, replacement: '修正后插入的段落。' } }

test('自愈只修原拒项，忽略重复追加、后台任务、越权目标及多余修正', async () => {
  const task = { type: 'inspire' }
  const { received, disk, job, childRequests } = await runActionChat([
    [append, { ...append, text: '同章第二次合法追加。' }, task, badInsert],
    [
      append,
      task,
      { type: 'title', text: '未委托书名' },
      { ...fixedInsert, chapter: 2 },
      { ...badInsert, start: 2, replacement: '越段' },
      fixedInsert,
      fixedInsert
    ]
  ])
  assert.equal(received.length, 2)
  assert.match(received[1], /系统回执/)
  assert.match(received[1], /插入内容为空/)
  assert.match(received[1], /JSON/)
  assert.equal(childRequests, 1)
  assert.equal(disk.title, '回环测试书')
  assert.deepEqual(
    disk.chapters.map(c => c.content),
    ['修正后插入的段落。\n\n第一段。\n\n第二段。\n\n第三段。\n\n只追加一次。\n\n同章第二次合法追加。']
  )
  assert.deepEqual(
    job.actions.map(a => a.status),
    ['applied', 'applied', 'started', 'rejected', 'applied']
  )
})

test('同章追加成功与被拒并存，重发不能消费原拒项的修正名额', async () => {
  const { disk, job } = await runActionChat([
    [append, { ...append, text: '' }],
    [
      { ...append, chapterIndex: 1, title: '无关字段' },
      { ...append, text: '补上空追加。' },
      { ...append, text: '多余的修正。' }
    ]
  ])
  assert.equal(disk.chapters[0].content, '第一段。\n\n第二段。\n\n第三段。\n\n只追加一次。\n\n补上空追加。')
  assert.deepEqual(
    job.actions.map(a => a.status),
    ['applied', 'rejected', 'applied']
  )
})

test('检索重写按对象替换旧稿，同名角色与同章追加不双写，独立对象照常保留', async () => {
  const character = (name, notes) => ({ type: 'addCharacter', text: { name, notes } })
  const { received, disk, job } = await runActionChat(
    [
      [
        { type: 'fetchPage', text: 'http://127.0.0.1:9/page' },
        character('甲', '旧资料'),
        character('乙', '独立资料'),
        { type: 'title', text: '旧书名' },
        append,
        { ...append, text: '旧的第二条' },
        { ...append, chapter: 2 }
      ],
      [
        { type: 'title', text: '新书名' },
        { type: 'addCharacter', name: '甲', notes: '新资料' },
        { ...append, text: '修订追加。' }
      ]
    ],
    { useWeb: true }
  )
  assert.equal(received.length, 2)
  assert.match(received[1], /联网检索结果/)
  assert.deepEqual(Object.fromEntries(disk.characters.map(c => [c.name, c.notes])), { 甲: '新资料', 乙: '独立资料' })
  assert.equal(disk.title, '新书名')
  assert.deepEqual(
    disk.chapters.map(c => c.content),
    ['第一段。\n\n第二段。\n\n第三段。\n\n修订追加。', append.text]
  )
  assert.equal(job.actions.length, 5)
  assert.ok(job.actions.every(a => a.status === 'applied'))
})

test('检索重写保留同章位置明确的独立单段改稿', async () => {
  const edit = (start, replacement) => ({ type: 'editParagraph', chapter: 1, start, replacement })
  const { disk, job } = await runActionChat(
    [
      [{ type: 'fetchPage', text: 'http://127.0.0.1:9/page' }, edit(1, '旧稿。'), edit(2, '独立改稿。')],
      [{ type: 'editParagraph', chapter: 1, text: { start: 1, count: 1, replacement: '新稿。' } }]
    ],
    { useWeb: true }
  )
  assert.equal(disk.chapters[0].content, '新稿。\n\n独立改稿。\n\n第三段。')
  assert.equal(job.actions.length, 2)
})

test('同类纠错绑定角色名及段落范围，不能换角色或把单段改写扩大到章末', async () => {
  const update = { type: 'updateCharacter', name: '甲', notes: '原委托' }
  const edit = { type: 'editParagraph', chapter: 1, start: 1, count: 0, replacement: '' }
  const { disk } = await runActionChat([
    [update, ...['甲', '乙'].map(name => ({ type: 'addCharacter', name, notes: '原设定' })), edit],
    [
      { ...update, name: '乙' },
      update,
      { ...edit, text: { start: 1, count: 0, replacement: '越界整章' } },
      { ...edit, text: { start: 1, count: 1, replacement: '只改第一段。' } }
    ]
  ])
  assert.deepEqual(Object.fromEntries(disk.characters.map(c => [c.name, c.notes])), { 甲: '原委托', 乙: '原设定' })
  assert.equal(disk.chapters[0].content, '只改第一段。\n\n第二段。\n\n第三段。')
})

test('素材库单项写盘失败，后续成功的追加不会夹带失败项', async t => {
  const shelfFile = path.join(tmpData, 'shelf.json')
  const material = title => ({ type: 'addMaterial', text: { title, content: title } })
  const { job, received } = await runActionChat([[material('失败项'), material('成功项')]], {
    prepare() {
      fs.writeFileSync(shelfFile, JSON.stringify({ items: [] }))
      const rename = fs.renameSync
      let injected = false
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (!injected && to === shelfFile) {
          injected = true
          throw new Error('模拟素材写入失败')
        }
        return rename(from, to)
      })
    }
  })
  assert.equal(received.length, 1)
  assert.deepEqual(
    job.actions.map(a => a.status),
    ['failed', 'applied']
  )
  assert.deepEqual(
    JSON.parse(fs.readFileSync(shelfFile, 'utf8')).items.map(m => m.title),
    ['成功项']
  )
})

test('回收成功或失败的回执写回实际会话位置', async () => {
  const rounds = [[{ type: 'deleteNovel' }]]
  const done = await runActionChat(rounds, { allowDangerous: true })
  assert.equal(done.recycled, true)
  assert.equal(done.last.actions[0].status, 'applied')
  const failed = await runActionChat(rounds, {
    allowDangerous: true,
    prepare(file) {
      fs.writeFileSync(path.join(tmpData, 'recycle', path.basename(file, '.json')), '占住回收目录')
    }
  })
  assert.equal(failed.recycled, false)
  assert.equal(failed.last.actions[0].status, 'failed')
  assert.match(failed.last.actions[0].reason, /回收未完成/)
})

for (const onRepair of [false, true]) {
  test(`${onRepair ? '修正' : '首'}轮写盘失败仅撤回书稿成功回执`, async t => {
    const material = { type: 'addMaterial', text: { title: `独立素材-${onRepair}`, content: '已经存入' } }
    const task = { type: 'inspire' }
    const rounds = onRepair
      ? [
          [material, task, badInsert],
          [material, task, fixedInsert]
        ]
      : [[material, task, append]]
    const { job, disk, received, childRequests } = await runActionChat(rounds, {
      prepare(file) {
        const rename = fs.promises.rename
        t.mock.method(fs.promises, 'rename', (from, to) => {
          if (to === file) throw new Error('模拟书稿原子写失败')
          return rename(from, to)
        })
      }
    })
    assert.equal(received.length, rounds.length)
    assert.equal(childRequests, 1)
    assert.equal(disk.chapters[0].content, '第一段。\n\n第二段。\n\n第三段。')
    assert.deepEqual(
      job.actions.map(a => a.status),
      onRepair ? ['applied', 'started', 'rejected', 'failed'] : ['applied', 'started', 'failed']
    )
    assert.match(job.actions.at(-1).reason, /书稿未保存/)
    assert.equal(job.actions.at(-1).before, '')
    const shelf = JSON.parse(fs.readFileSync(path.join(tmpData, 'shelf.json'), 'utf8'))
    assert.equal(shelf.items.filter(m => m.title === material.text.title).length, 1)
  })
}

test('停笔：半截回复剥离动作块后落库，聊天记录不留裸 JSON', { timeout: 40000 }, async () => {
  // 假中转站：流式吐出正文 + 一段完整的 ```json 动作块，随后挂住连接（回合未结束），
  // 模拟推理模型刚写完动作块、用户就点了停止
  let hits = 0
  const relay = http.createServer((req, res) => {
    if (!req.url.includes('/chat/completions')) {
      res.writeHead(404).end('no')
      return
    }
    req.resume()
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      hits++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const parts = [
        '可以，先把方向定清楚。\n\n',
        '我建议先搜一下同类题材。\n\n',
        '```json\n{"actions":[{"type":"webSearch","text":"明朝 历史小说"}]}\n```'
      ]
      let i = 0
      const timer = setInterval(() => {
        if (i >= parts.length) {
          clearInterval(timer)
          return
        }
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: parts[i++] } }] }) + '\n\n')
      }, 100)
      res.on('close', () => clearInterval(timer))
    })
  })
  await new Promise(r => relay.listen(0, '127.0.0.1', r))
  const relayBase = `http://127.0.0.1:${relay.address().port}`

  const port = await startServer(0)
  const base = `http://127.0.0.1:${port}`
  const post = (url, body) =>
    fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const sleep = ms => new Promise(r => setTimeout(r, ms))

  try {
    const model = await (
      await post('/api/models', {
        name: '停笔模拟',
        baseUrl: `${relayBase}/v1`,
        apiKey: 'sk-test',
        model: 'm',
        isDefault: false
      })
    ).json()
    const novel = await (await post('/api/novels', { title: '停笔测试书', genre: '测试' })).json()
    const chat = await (
      await post('/api/chat', { novelId: novel.id, message: '搜一下同类题材', modelId: model.id })
    ).json()
    assert.ok(chat.jobId && chat.sessionId)

    // 等流把动作块也吐出来，再点停止（此时回合尚未结束，动作没有执行过）
    let job = null
    for (let i = 0; i < 100; i++) {
      await sleep(100)
      job = await (await fetch(`${base}/api/jobs/${chat.jobId}`)).json()
      if ((job.stream || '').includes('```json')) break
    }
    assert.match(
      job.stream || '',
      /```json/,
      `假模型应已输出动作块（status=${job.status} err=${job.error || ''} hits=${hits} len=${(job.stream || '').length}）`
    )
    await post(`/api/jobs/${chat.jobId}/stop`, {})
    for (let i = 0; i < 100; i++) {
      await sleep(100)
      job = await (await fetch(`${base}/api/jobs/${chat.jobId}`)).json()
      if (job.status !== 'running') break
    }
    assert.equal(job.status, 'stopped')

    const session = await (await fetch(`${base}/api/novels/${novel.id}/chat/${chat.sessionId}`)).json()
    const last = (session.session?.messages || []).filter(m => m.role === 'assistant').slice(-1)[0]
    assert.ok(last, '停止后应保存已生成的部分')
    assert.match(last.content, /先把方向定清楚/)
    assert.ok(!last.content.includes('```'), '停止后的消息不应保存裸 JSON 动作块')
    assert.ok(!last.content.includes('webSearch'), '动作块内容不应残留')
    assert.equal((last.actions || []).length, 0, '未完成回合的动作不应被应用')
  } finally {
    relay.close()
    await stopServer()
  }
})

test('停笔于自愈轮：已应用动作的快照必须随消息落库（否则无从撤销）', { timeout: 40000 }, async () => {
  // 第 1 回合：一个能落库的动作（改主角）+ 一个必被拒的动作（空 replacement）→ 触发自愈轮；
  // 第 2 回合（自愈）挂住连接，模拟作者在自愈期间点停止
  const received = []
  const relay = http.createServer((req, res) => {
    if (!req.url.includes('/chat/completions')) {
      res.writeHead(404).end('no')
      return
    }
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      received.push(raw)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (received.length === 1) {
        const actions = [
          { type: 'protagonist', text: JSON.stringify({ name: '新主角', role: '主角' }) },
          { type: 'insertParagraph', chapter: 1, text: '{"start":1,"replacement":""}' }
        ]
        const content = `先把主角定下来。\n\n\`\`\`json\n${JSON.stringify({ actions })}\n\`\`\``
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        const timer = setInterval(() => {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '修正中……' } }] }) + '\n\n')
        }, 150)
        res.on('close', () => clearInterval(timer))
      }
    })
  })
  await new Promise(r => relay.listen(0, '127.0.0.1', r))
  const relayBase = `http://127.0.0.1:${relay.address().port}`

  const port = await startServer(0)
  const base = `http://127.0.0.1:${port}`
  const post = (url, body) =>
    fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const sleep = ms => new Promise(r => setTimeout(r, ms))

  try {
    const model = await (
      await post('/api/models', {
        name: '自愈停笔模拟',
        baseUrl: `${relayBase}/v1`,
        apiKey: 'sk-test',
        model: 'm',
        isDefault: false
      })
    ).json()
    const novel = await (await post('/api/novels', { title: '自愈停笔书', genre: '测试' })).json()
    await post(`/api/novels/${novel.id}/import`, { text: '第一章 开端\n第一段。\n\n第二段。', replace: true })
    const chat = await (
      await post('/api/chat', {
        novelId: novel.id,
        message: '改主角并插段',
        modelId: model.id,
        applyActions: true
      })
    ).json()
    assert.ok(chat.jobId && chat.sessionId)

    // 等自愈轮真的发起（第 2 次请求到达假中转站），再停笔
    for (let i = 0; i < 200 && received.length < 2; i++) await sleep(50)
    assert.ok(received.length >= 2, '应已进入自愈轮')
    await post(`/api/jobs/${chat.jobId}/stop`, {})
    let job = null
    for (let i = 0; i < 100; i++) {
      await sleep(100)
      job = await (await fetch(`${base}/api/jobs/${chat.jobId}`)).json()
      if (job.status !== 'running') break
    }
    assert.equal(job.status, 'stopped')

    // 主角真的被改过 → 消息里必须带快照，前端才有撤销入口
    const after = await (await fetch(`${base}/api/novels/${novel.id}`)).json()
    assert.equal(after.protagonist?.name, '新主角')
    const session = await (await fetch(`${base}/api/novels/${novel.id}/chat/${chat.sessionId}`)).json()
    const last = (session.session?.messages || []).filter(m => m.role === 'assistant').slice(-1)[0]
    assert.ok(last, '停笔后应保存消息')
    assert.match(last.content, /先把主角定下来/)
    assert.ok(!last.content.includes('```'), '动作围栏不应残留')
    assert.equal((last.actions || []).length, 2, '已应用 + 被拒动作都应进快照')
    assert.ok(
      last.actions.some(a => a.type === 'protagonist' && a.status === 'applied'),
      '改主角的快照必须可撤销'
    )
  } finally {
    relay.close()
    await stopServer()
  }
})

test('停笔于检索轮：保存的是作者最后看到的第二轮正文，而非首轮', { timeout: 40000 }, async () => {
  // 第 1 回合：正文 + fetchPage 动作（指向内网地址，离线即可得到「失败记录」，不触发真实外网）；
  // 第 2 回合（检索整理）慢速吐字并挂住，模拟作者在整理期间停笔
  let hits = 0
  const relay = http.createServer((req, res) => {
    if (!req.url.includes('/chat/completions')) {
      res.writeHead(404).end('no')
      return
    }
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      hits++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hits === 1) {
        const actions = [{ type: 'fetchPage', text: 'http://127.0.0.1:9/page' }]
        const content = `第一轮回答。\n\n\`\`\`json\n${JSON.stringify({ actions })}\n\`\`\``
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        const parts = ['第二轮：', '根据检索结果', '整理后的回答……']
        let i = 0
        const timer = setInterval(() => {
          if (i >= parts.length) {
            clearInterval(timer)
            return
          }
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: parts[i++] } }] }) + '\n\n')
        }, 120)
        res.on('close', () => clearInterval(timer))
      }
    })
  })
  await new Promise(r => relay.listen(0, '127.0.0.1', r))
  const relayBase = `http://127.0.0.1:${relay.address().port}`

  const port = await startServer(0)
  const base = `http://127.0.0.1:${port}`
  const post = (url, body) =>
    fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const sleep = ms => new Promise(r => setTimeout(r, ms))

  try {
    const model = await (
      await post('/api/models', {
        name: '检索停笔模拟',
        baseUrl: `${relayBase}/v1`,
        apiKey: 'sk-test',
        model: 'm',
        isDefault: false
      })
    ).json()
    const novel = await (await post('/api/novels', { title: '检索停笔书', genre: '测试' })).json()
    const chat = await (
      await post('/api/chat', {
        novelId: novel.id,
        message: '查一下资料再回答',
        useWeb: true,
        modelId: model.id,
        applyActions: true
      })
    ).json()
    assert.ok(chat.jobId && chat.sessionId)

    // 等第二轮正文开始流式展示（job.stream 已被重置为第二轮内容）再停笔
    let job = null
    for (let i = 0; i < 200; i++) {
      await sleep(100)
      job = await (await fetch(`${base}/api/jobs/${chat.jobId}`)).json()
      if ((job.stream || '').includes('第二轮')) break
    }
    assert.match(job.stream || '', /第二轮/, `应已进入检索整理轮（hits=${hits} status=${job.status}）`)
    await post(`/api/jobs/${chat.jobId}/stop`, {})
    for (let i = 0; i < 100; i++) {
      await sleep(100)
      job = await (await fetch(`${base}/api/jobs/${chat.jobId}`)).json()
      if (job.status !== 'running') break
    }
    assert.equal(job.status, 'stopped')

    const session = await (await fetch(`${base}/api/novels/${novel.id}/chat/${chat.sessionId}`)).json()
    const last = (session.session?.messages || []).filter(m => m.role === 'assistant').slice(-1)[0]
    assert.ok(last, '停笔后应保存消息')
    assert.match(last.content, /第二轮/, '应保存作者最后看到的检索轮正文')
    assert.ok(!last.content.includes('第一轮回答'), '不应回退保存首轮正文')
    assert.ok(!last.content.includes('```'), '动作围栏不应残留')
  } finally {
    relay.close()
    await stopServer()
  }
})

test('任务 SSE：增量分批推送正文，结束时下发终态', { timeout: 40000 }, async () => {
  // 假中转站：每 150ms 吐一段，共三段后正常收尾
  const relay = http.createServer((req, res) => {
    if (!req.url.includes('/chat/completions')) {
      res.writeHead(404).end('no')
      return
    }
    req.resume()
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const parts = ['第一段。\n\n', '第二段。\n\n', '第三段。']
      let i = 0
      const timer = setInterval(() => {
        if (i >= parts.length) {
          clearInterval(timer)
          res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n')
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: parts[i++] } }] }) + '\n\n')
      }, 150)
      res.on('close', () => clearInterval(timer))
    })
  })
  await new Promise(r => relay.listen(0, '127.0.0.1', r))
  const relayBase = `http://127.0.0.1:${relay.address().port}`

  const port = await startServer(0)
  const base = `http://127.0.0.1:${port}`
  const post = (url, body) =>
    fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

  try {
    const model = await (
      await post('/api/models', {
        name: 'SSE 模拟',
        baseUrl: `${relayBase}/v1`,
        apiKey: 'sk-test',
        model: 'm',
        isDefault: false
      })
    ).json()
    const novel = await (await post('/api/novels', { title: 'SSE 测试书', genre: '测试' })).json()
    const chat = await (await post('/api/chat', { novelId: novel.id, message: '测试流式', modelId: model.id })).json()
    assert.ok(chat.jobId)

    const res = await fetch(`${base}/api/jobs/${chat.jobId}/events`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const events = []
    const t0 = Date.now()
    let buf = ''
    while (Date.now() - t0 < 20000) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        events.push(JSON.parse(line.slice(5).trim()))
      }
      if (events.some(e => e.done)) break
    }
    await reader.cancel().catch(() => {})

    const meta = events.find(e => e.meta)
    assert.ok(meta, '连接应先下发任务元信息')
    assert.equal(meta.meta.status, 'running')
    assert.equal(meta.meta.stream, undefined, '元信息不应携带整段正文')
    const streams = events.filter(e => typeof e.stream === 'string')
    assert.ok(streams.length >= 2, `正文应分批推送（实际 ${streams.length} 批）`)
    const text = streams.map(e => e.stream).join('')
    assert.match(text, /第一段/)
    assert.match(text, /第三段/)
    const doneEvt = events.find(e => e.done)
    assert.ok(doneEvt, '应收到结束帧')
    assert.equal(doneEvt.job.status, 'done')
    assert.equal((doneEvt.job.stream || '').trim(), text.trim(), '结束帧正文应与增量拼接结果一致')
  } finally {
    relay.close()
    await stopServer()
  }
})
