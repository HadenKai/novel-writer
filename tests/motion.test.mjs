import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../src/lib/motion.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
})

function deferred() {
  let resolve, reject
  const promise = new Promise((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

// A fresh module per case; the test, not a timer, controls when the browser runs the update.
function harness({ reduced = false, cores = 8, supported = true } = {}) {
  const listeners = new Set()
  const media = {
    matches: reduced,
    addEventListener: (_, fn) => listeners.add(fn),
    removeEventListener: (_, fn) => listeners.delete(fn)
  }
  const transitions = []
  const document = supported
    ? {
        startViewTransition(run) {
          const ready = deferred()
          const finished = deferred()
          const t = { run, ready, finished, skips: 0 }
          transitions.push(t)
          return { ready: ready.promise, finished: finished.promise, skipTransition: () => t.skips++ }
        }
      }
    : {}
  const api = {}
  const commits = []
  let flushing = false
  runInNewContext(outputText, {
    exports: api,
    document,
    navigator: { hardwareConcurrency: cores },
    window: { matchMedia: () => media },
    performance: { now: () => 0 },
    require(name) {
      assert.equal(name, 'react-dom')
      return {
        flushSync(fn) {
          flushing = true
          try {
            fn()
          } finally {
            flushing = false
          }
        }
      }
    }
  })
  return {
    document,
    transitions,
    commits,
    listeners,
    go: page => api.withViewTransition(() => commits.push([page, flushing])),
    reduce() {
      media.matches = true
      for (const fn of listeners) fn(media)
    }
  }
}

test('rapid A/B/C before capture: no second capture and late A cannot overwrite C', async () => {
  const h = harness()
  h.go('A')
  const [a] = h.transitions
  h.go('B')
  h.go('C')
  a.run() // skipTransition still runs the pending update
  assert.deepEqual(h.commits, [
    ['B', false],
    ['C', false]
  ])
  assert.equal(h.transitions.length, 1)
  assert.equal(a.skips, 1)
  a.ready.reject(new Error('skipped'))
  a.finished.resolve()
  await a.finished.promise
  h.go('D')
  assert.equal(h.transitions.length, 2)
  h.transitions[1].run()
  assert.deepEqual(h.commits.at(-1), ['D', true])
})

test('click during playback keeps the first commit and applies the second once', () => {
  const h = harness()
  h.go('A')
  assert.deepEqual(h.commits, [])
  const [a] = h.transitions
  a.run()
  h.go('B')
  assert.deepEqual(h.commits, [
    ['A', true],
    ['B', false]
  ])
  assert.equal(a.skips, 1)
  assert.equal(h.transitions.length, 1)
})

test('reduced motion, lite hardware and missing API switch directly', () => {
  for (const options of [{ reduced: true }, { cores: 2 }, { supported: false }]) {
    const h = harness(options)
    h.go('A')
    assert.deepEqual(h.commits, [['A', false]])
    assert.equal(h.transitions.length, 0)
    assert.equal(h.listeners.size, 0)
  }
})

test('enabling reduced motion skips the visual effect, not the pending destination', async () => {
  const h = harness()
  h.go('A')
  const [a] = h.transitions
  h.reduce()
  assert.equal(a.skips, 1)
  a.run()
  a.ready.reject(new Error('skipped'))
  a.finished.resolve()
  await a.finished.promise
  assert.equal(h.listeners.size, 0)
  h.go('B')
  assert.equal(h.transitions.length, 1)
  assert.deepEqual(h.commits, [
    ['A', true],
    ['B', false]
  ])
})

test('new navigation under reduced motion invalidates the old queued update', () => {
  const h = harness()
  h.go('A')
  h.reduce()
  h.go('B')
  h.transitions[0].run()
  assert.deepEqual(h.commits, [['B', false]])
  assert.equal(h.transitions[0].skips, 1)
})

test('synchronous start failure falls back once and allows the next transition', () => {
  const h = harness()
  const start = h.document.startViewTransition
  h.document.startViewTransition = () => {
    throw new Error('cannot start')
  }
  h.go('A')
  h.document.startViewTransition = start
  h.go('B')
  h.transitions[0].run()
  assert.deepEqual(h.commits, [
    ['A', false],
    ['B', true]
  ])
})
