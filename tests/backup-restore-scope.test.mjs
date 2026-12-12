import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('整包恢复先校验作品归属和素材，再写盘', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-restore-scope-'))
  const previous = process.env.NOVEL_DATA_DIR
  process.env.NOVEL_DATA_DIR = root
  t.after(() => {
    if (previous === undefined) delete process.env.NOVEL_DATA_DIR
    else process.env.NOVEL_DATA_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { startServer, stopServer } = await import('../server/app.mjs')
  const store = await import('../server/store.mjs')
  const port = await startServer(0)
  const restore = async body => {
    const res = await fetch(`http://127.0.0.1:${port}/api/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: res.status, data: await res.json() }
  }
  const item = { id: 'note', title: '原素材', content: '正文', kind: 'draft', tags: [], createdAt: 1, updatedAt: 2 }
  const hash = 'a'.repeat(32)
  const novel = id => ({ id, title: '原书', outline: [], chapters: [] })
  const blob = id => path.join(store.historyBlobDir(id), hash + '.txt')
  const seed = {
    novels: [novel('book'), novel('local')],
    histories: { book: [{ id: 'original' }], local: [{ id: 'local-original' }] },
    historyBlobs: { book: { [hash]: '原文' }, local: { [hash]: '别的书' } },
    chats: { book: [{ role: 'user', content: '旧版消息' }], local: { sessions: [] } },
    dailyStats: { '2026-01-01': { book: 3, local: 2, deleted: 7 } },
    shelf: { items: [item] }
  }
  const changed = {
    novels: [{ ...novel('book'), title: '新书名' }],
    histories: { book: [] },
    historyBlobs: { book: { [hash]: '改写正文' } },
    chats: { book: { sessions: [] } },
    dailyStats: { '2026-01-01': { book: 99 } },
    shelf: { items: [] }
  }
  const files = ['book', 'local'].flatMap(id => [
    store.novelFile(id),
    store.historyFile(id),
    store.chatFile(id),
    blob(id)
  ])
  files.push(store.SHELF_FILE, store.SHELF_FILE + '.bak', store.STATS_FILE)
  const snapshot = paths => paths.map(file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null))
  try {
    assert.equal((await restore(seed)).status, 200)
    assert.deepEqual(JSON.parse(fs.readFileSync(store.STATS_FILE)), seed.dailyStats, '保留已删除作品的历史字数')
    assert.equal(JSON.parse(fs.readFileSync(store.chatFile('book'))).sessions[0].messages[0].content, '旧版消息')
    assert.equal(fs.readFileSync(blob('local'), 'utf8'), '别的书')
    assert.deepEqual(JSON.parse(fs.readFileSync(store.SHELF_FILE)), seed.shelf)
    fs.writeFileSync(store.SHELF_FILE + '.bak', '{"items":[]}')
    const guard = path.join(store.BACKUP_DIR, 'pre_restore.json')
    const protectedFiles = [...files, guard, guard + '.bak']
    const before = snapshot(protectedFiles)
    const rejects = async (patch, field) => {
      const result = await restore({ ...changed, ...patch })
      assert.equal(result.status, 400, JSON.stringify(result.data))
      assert.ok(result.data.error.includes(field), result.data.error)
      assert.deepEqual(snapshot(protectedFiles), before, '预检失败不能触及作品、附属记录或恢复前快照')
    }
    await t.test('本机已有但不在包内的作品也不能被附属记录引用', async () => {
      for (const key of ['histories', 'historyBlobs', 'chats']) {
        await rejects({ [key]: { ...changed[key], local: seed[key].book } }, key)
      }
    })
    await t.test('损坏的 shelf 不能被解释成清空素材', async () => {
      for (const shelf of [
        null,
        [],
        {},
        { items: {} },
        { items: [null] },
        { items: [item, item] },
        { items: [{ ...item, kind: 'invalid' }] },
        { items: [{ ...item, tags: 'oops' }] }
      ]) {
        await rejects({ shelf }, 'shelf')
      }
    })
    await t.test('重复 ID 不能掩盖前一份坏作品', async () => {
      await rejects({ novels: [{ ...novel('book'), chapters: [null] }, novel('book')] }, 'chapters')
    })
    await t.test('后续写入失败时，正文、附属记录和素材备份都回滚', async () => {
      const open = fs.openSync
      try {
        fs.openSync = (file, ...args) => {
          if (String(file).startsWith(store.STATS_FILE + '.') && args[0] === 'wx')
            throw new Error('模拟统计文件写入失败')
          return open(file, ...args)
        }
        const result = await restore(changed)
        assert.equal(result.status, 500)
        assert.match(result.data.error, /已回滚/)
      } finally {
        fs.openSync = open
      }
      assert.deepEqual(snapshot(files), before.slice(0, files.length))
    })
    await t.test('老备份省略 shelf 时保留；显式空列表才清空', async () => {
      assert.equal((await restore({ novels: changed.novels })).status, 200)
      assert.deepEqual(JSON.parse(fs.readFileSync(store.SHELF_FILE)), seed.shelf)
      assert.equal((await restore(changed)).status, 200)
      assert.deepEqual(JSON.parse(fs.readFileSync(store.SHELF_FILE)), { items: [] })
    })
  } finally {
    await stopServer()
  }
})
