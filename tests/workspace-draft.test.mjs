import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// Load the real frontend store without a browser, server, or real browser storage.
const source = readFileSync(new URL('../src/lib/workspaceDraft.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
})
const { createWorkspaceDrafts, removeWorkspaceOutlineRow } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64')
)

function harness() {
  const data = new Map()
  const storage = () => ({
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key)
  })
  return { open: createWorkspaceDrafts(storage), storage, data }
}
const baseline = id => ({ id, title: id, synopsis: '', outline: [], chapters: [{ content: 'never cache me' }] })
const tick = () => new Promise(resolve => setImmediate(resolve))

test('a lost reply cannot turn an explicit revert into a clean draft', async () => {
  for (const reload of [false, true]) {
    const { open, storage, data } = harness()
    let book = open('A')
    const original = baseline('A')
    book.load(original, 0)
    book.patch({ title: 'submitted' })
    let server = original
    assert.equal(
      await book.save(async (_id, patch) => {
        server = { ...server, ...patch }
        throw new Error('reply lost')
      }),
      false
    )
    if (reload) {
      book = createWorkspaceDrafts(storage)('A')
      // A stale read is not evidence the failed PUT never committed.
      book.load(original, 0)
    }
    book.patch({ title: original.title })
    assert.deepEqual(JSON.parse(data.get('workspace-draft:A')), { title: 'A' })
    assert.equal(await book.save(async (_id, patch) => (server = { ...server, ...patch })), true)
    assert.equal(server.title, 'A')
    assert.equal(data.size, 0)
  }
})

test('leaving A during a failed save retains its draft, not B’s; retry sends only edited fields', async () => {
  const { open, storage, data } = harness()
  const a = open('A')
  a.load(baseline('A'), 0)
  a.patch({ synopsis: 'unsaved A' })
  let reject
  const leaving = a.save(
    () =>
      new Promise((_, no) => {
        reject = no
      })
  )
  const b = open('B')
  b.load(baseline('B'), 0)
  b.patch({ title: 'unsaved B' })
  await tick()
  reject(new Error('offline'))
  assert.equal(await leaving, false)
  assert.equal(open('A').getSnapshot().error, 'offline')
  assert.equal(b.getSnapshot().error, '')
  assert.equal(b.getSnapshot().draft.synopsis, '')
  // Fresh window state simulates reloading the tab after the failed navigation save.
  const reopened = createWorkspaceDrafts(storage)('A')
  reopened.load({ ...baseline('A'), title: 'new server title' }, 0)
  assert.equal(reopened.getSnapshot().draft.synopsis, 'unsaved A')
  assert.equal(reopened.getSnapshot().draft.title, 'new server title')
  assert.equal(
    await reopened.save(async (id, patch) => {
      assert.equal(id, 'A')
      assert.deepEqual(patch, { id: 'A', synopsis: 'unsaved A' })
      return { ...baseline(id), ...patch }
    }),
    true
  )
  assert.equal(data.has('workspace-draft:A'), false)
  assert.deepEqual(JSON.parse(data.get('workspace-draft:B')), { title: 'unsaved B' })
})

test('returning to A joins the pending save; old acknowledgements cannot clear newer input', async () => {
  const { open, data } = harness()
  const a = open('A')
  a.load(baseline('A'), 0)
  a.patch({ title: 'first' })
  const requests = []
  const write = (id, patch) => new Promise(resolve => requests.push({ id, patch, resolve }))
  const saving = a.save(write)
  await tick()
  const returned = open('A')
  const loadRevision = returned.getRevision()
  returned.patch({ title: 'A', synopsis: 'last keystroke' })
  assert.equal(returned.save(write), saving)
  requests[0].resolve({ ...baseline('A'), title: 'first' })
  await tick()
  returned.load({ ...baseline('A'), title: 'stale GET' }, loadRevision)
  assert.equal(returned.getSnapshot().draft.title, 'A')
  assert.equal(returned.getSnapshot().draft.synopsis, 'last keystroke')
  assert.deepEqual(requests[1].patch, { id: 'A', title: 'A', synopsis: 'last keystroke' })
  assert.ok(data.has('workspace-draft:A'))
  requests[1].resolve({ ...baseline('A'), synopsis: 'last keystroke' })
  assert.equal(await saving, true)
  returned.load(baseline('A'), loadRevision)
  assert.equal(returned.getSnapshot().draft.synopsis, 'last keystroke')
  assert.equal(returned.getSnapshot().dirty, false)
  assert.equal(data.size, 0)
})

test('outline deletion follows the confirmed row after a save renumbers chapters', async () => {
  const book = harness().open('A')
  const rows = ids => ids.map((oid, i) => ({ oid, index: i + 1 }))
  book.load({ ...baseline('A'), outline: rows(['keep', 'target']) }, 0)
  const confirmed = book.getSnapshot().draft.outline[1].oid
  book.patch({ title: 'edit' })
  assert.equal(
    await book.save(async () => ({
      ...baseline('A'),
      title: 'edit',
      outline: rows(['new', 'keep', 'target'])
    })),
    true
  )
  book.patch(removeWorkspaceOutlineRow(book.getSnapshot().draft, confirmed))
  assert.deepEqual(book.getSnapshot().draft.outline, rows(['new', 'keep']))
  assert.deepEqual(book.getSnapshot().draft.removedOids, ['target'])
  assert.deepEqual(removeWorkspaceOutlineRow(book.getSnapshot().draft, confirmed), {})
})

test('blocked session storage still allows same-window retry without leaking into another book', async () => {
  const open = createWorkspaceDrafts(() => {
    throw new Error('storage blocked')
  })
  const a = open('A')
  a.load(baseline('A'), 0)
  a.patch({ synopsis: 'local' })
  assert.equal(
    await a.save(async () => {
      throw new Error('offline')
    }),
    false
  )
  const b = open('B')
  b.load(baseline('B'), 0)
  assert.equal(b.getSnapshot().dirty, false)
  const returned = open('A')
  assert.equal(returned.getSnapshot().draft.synopsis, 'local')
  assert.equal(
    await returned.save(async (id, patch) => {
      assert.deepEqual(patch, { id: 'A', synopsis: 'local' })
      return { ...baseline(id), ...patch }
    }),
    true
  )
})

test('outline saves acknowledge only submitted deletions; wrong-book replies keep pending edits', async () => {
  const { open } = harness()
  const a = open('A')
  a.load({ ...baseline('A'), outline: [{ oid: '1' }, { oid: '2' }] }, 0)
  a.patch({ outline: [{ oid: '2' }], removedOids: ['1'] })
  const requests = []
  const saving = a.save((id, patch) => new Promise(resolve => requests.push({ id, patch, resolve })))
  await tick()
  a.patch({ outline: [], removedOids: ['1', '2'] })
  requests[0].resolve({ ...baseline('A'), outline: [{ oid: '2' }] })
  await tick()
  assert.deepEqual(requests[1].patch, { id: 'A', outline: [], removedOids: ['2'] })
  requests[1].resolve(baseline('B'))
  assert.equal(await saving, false)
  assert.equal(a.getSnapshot().draft.id, 'A')
  assert.deepEqual(a.getSnapshot().draft.removedOids, ['2'])
  assert.equal(a.getSnapshot().dirty, true)
})
