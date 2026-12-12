import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-recycle-'))
const previous = process.env.NOVEL_DATA_DIR
process.env.NOVEL_DATA_DIR = root
const store = await import('../server/store.mjs')
after(() => {
  if (previous === undefined) delete process.env.NOVEL_DATA_DIR
  else process.env.NOVEL_DATA_DIR = previous
  fs.rmSync(root, { recursive: true, force: true })
})

const read = file => fs.readFileSync(file, 'utf8')
const seed = id => JSON.stringify({ id, title: '原稿', chapters: [{ content: '唯一正文' }] })

test('主件损坏时保留原始文件及有效备份；恢复后正文可直接解析', () => {
  const id = 'valid-backup'
  const file = store.novelFile(id)
  const dir = store.recycleDir(id)
  const archive = path.join(dir, id + '.json')
  fs.writeFileSync(file, '{')
  fs.writeFileSync(file + '.bak', seed(id))
  assert.equal(store.recycleNovel(id).title, '原稿')
  assert.equal(read(archive), '{')
  assert.equal(read(archive + '.bak'), seed(id))
  assert.ok(!fs.existsSync(file + '.bak'))
  store.restoreRecycle(id)
  assert.equal(read(file), seed(id))
  assert.equal(read(file + '.bak'), seed(id))
  assert.ok(!fs.existsSync(dir))
})

test('无有效正文时不移动、不发布、不清理备份', () => {
  const id = 'both-corrupt'
  const file = store.novelFile(id)
  fs.writeFileSync(file, '{')
  fs.writeFileSync(file + '.bak', '[')
  assert.throws(() => store.recycleNovel(id))
  assert.equal(store.purgeRecycle(id), false)
  assert.equal(read(file), '{')
  assert.equal(read(file + '.bak'), '[')
  assert.ok(!fs.existsSync(store.recycleDir(id)))
})

test('附属文件搬移失败会回滚正文和备份，可再次回收', t => {
  const id = 'move-failure'
  const file = store.novelFile(id)
  const history = store.historyFile(id)
  fs.writeFileSync(file, seed(id))
  fs.writeFileSync(file + '.bak', '{}')
  fs.writeFileSync(history, '[]')
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (src === history) throw new Error('history locked')
    return rename(src, dst)
  })
  assert.throws(() => store.recycleNovel(id), /history locked/)
  fault.mock.restore()
  assert.equal(read(file), seed(id))
  assert.equal(read(file + '.bak'), '{}')
  assert.equal(read(history), '[]')
  assert.ok(!fs.existsSync(store.recycleDir(id)))
  store.recycleNovel(id)
  store.restoreRecycle(id)
  assert.equal(read(history), '[]')
})

test('第二个文件复制中途失败不会发布半份恢复；原件保留可重试', t => {
  const id = 'copy-failure'
  const file = store.novelFile(id)
  const chat = store.chatFile(id)
  fs.writeFileSync(file, seed(id))
  fs.writeFileSync(chat, '[]')
  store.recycleNovel(id)
  const copy = fs.cpSync
  const fault = t.mock.method(fs, 'cpSync', (src, dst, options) => {
    if (src.endsWith('.chat.json')) {
      fs.writeFileSync(dst, '[')
      throw new Error('copy interrupted')
    }
    copy(src, dst, options)
  })
  assert.throws(() => store.restoreRecycle(id), /copy interrupted/)
  fault.mock.restore()
  assert.ok(!fs.existsSync(file))
  assert.ok(!fs.existsSync(chat))
  assert.equal(read(path.join(store.recycleDir(id), id + '.chat.json')), '[]')
  assert.ok(store.recycleList().some(item => item.id === id))
  store.restoreRecycle(id)
  assert.equal(read(file), seed(id))
  assert.equal(read(chat), '[]')
})

test('仅有备份时也可恢复；最后提交失败不留下冲突，仍可重试', t => {
  const id = 'backup-only'
  const file = store.novelFile(id)
  const dir = store.recycleDir(id)
  fs.writeFileSync(file + '.bak', seed(id))
  store.recycleNovel(id)
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (src === dir) throw new Error('archive locked')
    return rename(src, dst)
  })
  assert.throws(() => store.restoreRecycle(id), /archive locked/)
  fault.mock.restore()
  assert.ok(!fs.existsSync(file))
  assert.ok(!fs.existsSync(file + '.bak'))
  assert.equal(read(path.join(dir, id + '.json.bak')), seed(id))
  assert.ok(store.recycleList().some(item => item.id === id))
  store.restoreRecycle(id)
  assert.equal(read(file), seed(id))
  assert.equal(read(file + '.bak'), seed(id))
})

test('同 ID 的新书和旧回收条目不会相互覆盖，清理旧条目不删新备份', () => {
  const id = 'same-id'
  const file = store.novelFile(id)
  fs.writeFileSync(file, seed(id))
  store.recycleNovel(id)
  fs.writeFileSync(file, '{"title":"新书"}')
  fs.writeFileSync(file + '.bak', '{"title":"新书旧版"}')
  assert.throws(() => store.recycleNovel(id))
  assert.throws(() => store.restoreRecycle(id))
  assert.equal(read(path.join(store.recycleDir(id), id + '.json')), seed(id))
  assert.equal(store.purgeRecycle(id), true)
  assert.equal(read(file), '{"title":"新书"}')
  assert.equal(read(file + '.bak'), '{"title":"新书旧版"}')
})
