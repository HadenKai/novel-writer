// 写作 Agent + 本地模型端到端：
//  - 本地连接允许空密钥，请求里不能出现 Authorization 头
//  - 四阶段链路（构思 → 起草 → 自检 → 修订）确实被走到，且最终采用修订稿
// 不访问公网：本地起一个假的 OpenAI 兼容服务，按 system 提示词分辨当前阶段。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { chapterReviewMessages, chapterFixMessages } from '../server/agent/writer.mjs'

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-writer-agent-'))

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

const DRAFT = `雨停的时候，码头的灯还亮着。林砚把伞收起来，抖了抖水，沿着湿滑的石阶往下走。
老周蹲在船头补网，见他来了，只抬了一下眼皮。"这么晚？"老周问。林砚没答，把那只铁皮盒子放在船板上。
盒子是从父亲留下的柜子最底层翻出来的，锁早锈死了，他是用螺丝刀撬开的。里面只有一张发黄的照片和半张船票。
"你爸当年就是坐这条船走的。"老周的手指在照片上点了点，"船上还有一个人，没人知道他叫什么。"
林砚盯着照片上那个模糊的侧影，忽然觉得后颈发凉。这个人站的位置，和他父亲之间隔着半步，像是被谁刻意裁掉了一段距离。
远处传来一声汽笛，很长，压过了浪。老周站起身，把网往舱里一塞："别查了。有些事，问到底就是给自己找麻烦。"
林砚把照片翻过来，背面有一行褪色的钢笔字：'九月十七，别等我。'
他抬头看向黑沉沉的海面，那艘船早就没有了，可汽笛声又响了一次。`

const REVISED = `雨停的时候，码头的灯还亮着。林砚收起伞，抖了抖水，顺着湿滑的石阶往下走。
老周蹲在船头补网，见他来了，只抬了一下眼皮。"这么晚？"老周问。林砚没答话，把那只铁皮盒子搁在船板上。
盒子是从父亲留下的柜子最底层翻出来的，锁早锈死了，他用螺丝刀撬开。里面只有一张发黄的照片和半张船票。
"你爸当年就是坐这条船走的。"老周的手指在照片上点了点，"船上还有一个人，没人知道他叫什么。"
林砚盯着照片上那个模糊的侧影，后颈忽然一凉。那人站的位置离他父亲只有半步，像是被人刻意裁掉了一段距离。
远处传来一声汽笛，很长，压过浪头。老周站起身，把网往舱里一塞："别查了。有些事，问到底就是给自己找麻烦。"
林砚把照片翻过来。背面有一行褪色的钢笔字：九月十七，别等我。
他抬头看向黑沉沉的海面。船早没了，可汽笛声又响了一次。`

const LENGTH_ISSUE = { type: '篇幅', severity: 'high', fix: '压缩到目标篇幅' }
const CAST_MARK = '只用左手打结'
const TAIL_MARK = '前章末尾独有的铜扣'

for (const [stage, build] of [
  ['审稿', chapterReviewMessages],
  ['修订', (novel, idx, draft, opts) => chapterFixMessages(novel, idx, draft, [LENGTH_ISSUE], opts)]
]) {
  test(`${stage}保留整稿与有界证据，关闭关联时不读取前章`, () => {
    const novel = {
      protagonist: { name: '主角', role: '角'.repeat(100), personality: CAST_MARK + '设'.repeat(100) },
      characters: Array.from({ length: 15 }, (_, i) => ({ name: `配角${i}号` })),
      chapters: [{ index: 1, content: '不可带入的章首' + '甲'.repeat(700) + TAIL_MARK }],
      outline: [{ index: 2, title: '大纲', summary: '纲'.repeat(12000) }]
    }
    const draft = '始' + '乙'.repeat(700) + '中间证据' + '丙'.repeat(700) + '终'
    const messages = build(novel, 2, draft, { limit: 4000, linkContext: true })
    const prompt = messages[1].content
    assert.ok(messages[0].content.length + prompt.length <= 4000)
    for (const material of [draft, CAST_MARK, TAIL_MARK]) assert.ok(prompt.includes(material))
    assert.doesNotMatch(prompt, /不可带入的章首|配角11号|角{25}|设{81}/)
    assert.throws(() => build(novel, 2, draft, { limit: draft.length }), /上下文预算不足/)

    Object.defineProperty(novel, 'chapters', { get: () => assert.fail('关闭关联时不应读取章节') })
    const unlinked = build(novel, 2, draft, { limit: 4000, linkContext: false })[1].content
    assert.ok(unlinked.includes(CAST_MARK))
    assert.ok(!unlinked.includes(TAIL_MARK))
    assert.match(unlinked, /关联前文已关闭/)
  })
}

test('修订仅对必改的篇幅意见使用目标字数', () => {
  const prompt = issues => chapterFixMessages({ targetWords: 500 }, 2, DRAFT, issues)[1].content
  assert.match(prompt([LENGTH_ISSUE]), /目标约 500 字/)
  assert.doesNotMatch(prompt([LENGTH_ISSUE]), /90%~110%/)
  assert.match(prompt([{ ...LENGTH_ISSUE, severity: 'low' }]), /原稿的 90%~110%/)
})

test('写作 Agent：本地模型零密钥接入 + 四阶段成稿', { timeout: 60000 }, async t => {
  const seen = { auth: [], systems: [], users: [] }
  let replies = {}
  const relay = http.createServer((req, res) => {
    if (!req.url.includes('/chat/completions')) return res.writeHead(404).end('no')
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      const payload = JSON.parse(raw)
      seen.auth.push(req.headers.authorization || '')
      const system = String(payload.messages?.find(m => m.role === 'system')?.content || '')
      seen.systems.push(system)
      seen.users.push(payload.messages.find(m => m.role === 'user')?.content)

      let content
      let finishReason = 'stop'
      if (system.includes('小说策划编辑')) {
        content = JSON.stringify({
          goal: '林砚从父亲遗物里发现线索',
          beats: [
            { label: '开场', event: '雨夜码头，林砚带着铁盒来找老周', purpose: '建立悬念' },
            { label: '发展', event: '盒中照片与船票揭示父亲并非独自离开', purpose: '推进主线' },
            { label: '收束', event: '老周劝他别再查，汽笛声再响', purpose: '留下钩子' }
          ],
          turningPoint: '照片背面写着「九月十七，别等我」',
          hook: '汽笛声在没有船的夜里又响了一次',
          callbacks: ['父亲留下的柜子'],
          avoid: ['不要解释照片上那个人是谁']
        })
      } else if (system.includes('审稿编辑')) {
        content = JSON.stringify({
          score: 78,
          summary: '氛围到位，但结尾解释偏多',
          issues: [
            {
              type: 'AI腔',
              severity: 'high',
              quote: '像是被谁刻意裁掉了一段距离',
              fix: '删掉比喻式解读，改成具体动作'
            },
            { type: '节奏', severity: 'low', quote: '他抬头看向黑沉沉的海面', fix: '收得更短' }
          ]
        })
        content = replies.review ?? content
        finishReason = replies.reviewFinish ?? 'stop'
      } else if (system.includes('改稿编辑')) {
        if (replies.pauseFix) return // 保持请求未完成，直到测试发出停笔
        content = replies.fixed ?? REVISED
        finishReason = replies.fixFinish ?? 'stop'
      } else {
        content = replies.draft ?? DRAFT
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: finishReason }] }) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  const relayPort = await listen(relay)
  process.env.NOVEL_DATA_DIR = tmpData

  const { startServer, stopServer } = await import('../server/app.mjs')
  const port = await startServer(0)
  const base = `http://127.0.0.1:${port}`
  const send = (method, url, body) =>
    fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const post = (url, body) => send('POST', url, body)

  try {
    // 本地模型：不带 apiKey，local=true
    const modelRes = await post('/api/models', {
      name: '本机 qwen',
      baseUrl: `http://127.0.0.1:${relayPort}/v1`,
      apiKey: '',
      model: 'qwen2.5:7b',
      local: true,
      contextTokens: 16384
    })
    assert.equal(modelRes.status, 201, '本地模型应允许空密钥')
    const model = await modelRes.json()
    assert.equal(model.local, true)

    const novel = await (await post('/api/novels', { title: '码头', genre: '悬疑' })).json()
    const book = `/api/novels/${novel.id}`
    const setup = await send('PUT', book, {
      id: novel.id,
      targetWords: 500,
      protagonist: { name: '林砚', personality: CAST_MARK }
    })
    assert.equal(setup.status, 200)
    await post(book + '/chapters', { title: '第 1 章' })
    await send('PUT', book + '/chapters/1', { content: '章首独有的纸船' + '水'.repeat(700) + TAIL_MARK })
    await post(book + '/chapters', { title: '第 2 章 铁盒' })

    async function run(mock = {}, options = {}) {
      replies = mock
      seen.systems.length = seen.users.length = 0
      const started = await post('/api/generate/chapter', {
        novelId: novel.id,
        chapterIndex: 2,
        modelId: model.id,
        agent: true,
        previewOnly: true,
        ...options
      })
      assert.equal(started.status, 202)
      const { jobId } = await started.json()
      for (let i = 0; i < 120; i++) {
        const job = await (await fetch(`${base}/api/jobs/${jobId}`)).json()
        if (job.status !== 'running') {
          assert.equal(job.status, mock.pauseFix ? 'stopped' : 'done', job.error)
          return job
        }
        if (mock.pauseFix && !job.stopRequested && seen.systems.at(-1)?.includes('改稿编辑')) {
          assert.equal((await post(`/api/jobs/${jobId}/stop`, {})).status, 200)
        }
        await new Promise(r => setTimeout(r, 50))
      }
      assert.fail('等待 mock 任务完成超时')
    }

    const job = await run({}, { extraPrompt: '本轮必须保留铁盒里的白纸船' })
    assert.ok(
      seen.users.every(text => text.includes('本轮必须保留铁盒里的白纸船')),
      '四阶段均须收到作者的临时写作要求'
    )
    assert.equal(job.stage, 'done')
    // 阶段顺序靠提示词确认：构思 → 起草 → 自检 → 修订（轮询太快时看不到中间态）
    assert.equal(seen.systems.length, 4, '四阶段应各调用一次模型')
    assert.match(seen.systems[0], /小说策划编辑/, '第一次调用应是构思')
    assert.doesNotMatch(seen.systems[1], /编辑/, '第二次调用应是起草')
    assert.match(seen.systems[2], /审稿编辑/, '第三次调用应是自检')
    assert.match(seen.systems[3], /改稿编辑/, '第四次调用应是修订')
    assert.equal(job.revised, true)
    assert.equal(job.brief?.beats?.length, 3, '方案应带 3 个节拍')
    // 报告保留原始意见，改稿请求只带必改项。
    assert.equal(job.review?.issues?.length, 2)
    for (const prompt of seen.users.slice(2)) {
      for (const evidence of [CAST_MARK, TAIL_MARK, DRAFT]) assert.ok(prompt.includes(evidence))
      assert.doesNotMatch(prompt, /章首独有的纸船/)
    }
    assert.match(seen.users[3], /删掉比喻式解读/)
    assert.doesNotMatch(seen.users[3], /收得更短/)

    // 本地模型绝不能带 Authorization，哪怕是空的 Bearer
    assert.deepEqual(seen.auth.filter(Boolean), [], '本地连接不应发送 Authorization 头')

    // previewOnly：正文没有被直接覆盖，候选稿进 proposal
    const proposal = job.proposals?.[0]
    assert.ok(proposal, '应产出候选稿')
    assert.equal(proposal.content, REVISED, '最终采用修订稿')
    assert.equal(proposal.original, '')

    const fresh = await (await fetch(`${base}/api/novels/${novel.id}`)).json()
    assert.equal(fresh.chapters[1].content, '', '预览模式不应写入正文')

    await t.test('任务关闭关联时，审稿和修订都只收到人物设定', async () => {
      const unlinked = await run({}, { linkContext: false })
      assert.equal(unlinked.revised, true)
      for (const prompt of seen.users.slice(2)) {
        assert.ok(prompt.includes(CAST_MARK))
        assert.ok(!prompt.includes(TAIL_MARK))
        assert.match(prompt, /关联前文已关闭/)
      }
    })

    const low = JSON.stringify({ issues: [{ type: '节奏', severity: 'low', fix: '可删一处重复' }] })
    const empty = JSON.stringify({ issues: [] })
    for (const [label, mock, options, calls, note, hasReport] of [
      ['空意见', { review: empty }, {}, 3, /未发现问题/, true],
      ['仅低优先级', { review: low }, {}, 3, /低优先级/, true],
      ['非 JSON', { review: '无法审阅' }, {}, 3, /自检未完成/, false],
      ['缺少意见数组', { review: '{"score":95}' }, {}, 3, /自检未完成/, false],
      ['损坏的意见', { review: '{"issues":[{}]}' }, {}, 3, /自检未完成/, false],
      ['截断的报告', { review: empty, reviewFinish: 'length' }, {}, 3, /审稿报告被截断/, false],
      ['原样返回', { fixed: DRAFT }, {}, 4, /与初稿相同/, true],
      ['截断的修订', { fixFinish: 'length' }, {}, 4, /修订稿被截断/, true],
      ['过短的修订', { fixed: '残稿' }, {}, 4, /修订稿明显过短/, true],
      ['只起草', {}, { agentDepth: 'draft' }, 2, /^$/, false]
    ]) {
      await t.test(label, async () => {
        const result = await run(mock, options)
        assert.equal(seen.systems.length, calls)
        assert.match(result.stageNote, note)
        assert.equal(Boolean(result.review), hasReport)
        assert.ok(!result.revised)
        assert.equal(result.proposals[0].content, DRAFT)
        assert.equal(result.stream, DRAFT)
      })
    }

    await t.test('按严重篇幅意见压缩到目标，可采用短于原稿六成的整稿', async () => {
      const result = await run({
        draft: DRAFT.repeat(4),
        review: JSON.stringify({ issues: [LENGTH_ISSUE] }),
        fixed: '改'.repeat(500)
      })
      assert.match(seen.users[3], /目标约 500 字/)
      assert.doesNotMatch(seen.users[3], /90%~110%/)
      assert.equal(result.revised, true)
      assert.equal(result.proposals[0].content, '改'.repeat(500))
    })

    await t.test('整稿可审但放不下修订意见时，仅跳过修订', async () => {
      const draft = '稿'.repeat(13100)
      const issues = [{ type: '节奏', severity: 'medium', fix: '调'.repeat(1200) }]
      const result = await run({ draft, review: JSON.stringify({ issues }) })
      assert.equal(seen.systems.length, 3)
      assert.deepEqual(result.review.issues, issues)
      assert.match(result.stageNote, /修订未完成，保留初稿.*上下文预算不足/)
      assert.ok(!result.revised)
      assert.equal(result.proposals[0].content, draft)
    })

    await t.test('修订中停笔终止任务', async () => {
      const result = await run({ pauseFix: true }, { previewOnly: false })
      assert.ok(result.stopRequested && !result.revised)
      assert.ok(!result.proposals?.length)
      const saved = await (await fetch(base + book)).json()
      assert.equal(saved.chapters[1].content, '')
    })

    await t.test('整稿超过上下文时跳过自检和修订，完整初稿落盘', async () => {
      const draft = DRAFT.repeat(60)
      const result = await run({ draft }, { previewOnly: false })
      assert.equal(seen.systems.length, 2)
      assert.match(result.stageNote, /保留初稿.*上下文预算不足/)
      assert.ok(!result.review && !result.revised)
      assert.equal(result.stream, draft)
      const saved = await (await fetch(base + book)).json()
      assert.equal(saved.chapters[1].content, draft)
    })
  } finally {
    await stopServer()
    relay.close()
  }
})
