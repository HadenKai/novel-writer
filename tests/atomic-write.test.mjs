import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('同一毫秒并发保存时，各次写入使用独立临时文件', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-atomic-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  process.env.NOVEL_DATA_DIR = dir
  const { writeJsonAsync } = await import('../server/store.mjs')
  const file = path.join(dir, 'draft.json')
  t.mock.method(Date, 'now', () => 123456789)
  const drafts = ['甲'.repeat(10000), '乙', '丙'.repeat(500)]
  const results = await Promise.allSettled(drafts.map(draft => writeJsonAsync(file, draft)))
  for (const result of results) assert.equal(result.status, 'fulfilled', result.reason?.message)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')), drafts[2])
  assert.equal(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')), drafts[1])
})
