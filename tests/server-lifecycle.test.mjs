import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'

test('并发启动共用监听；停服等写入再解锁，重启不复用旧维护定时器', { timeout: 15000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-lifecycle-'))
  process.env.NOVEL_DATA_DIR = root
  const { startServer, stopServer } = await import('../server/app.mjs')
  const { withFile } = await import('../server/store.mjs')
  const lock = path.join(root, '.instance.lock')
  let finish
  try {
    const ports = await Promise.all([startServer(0), startServer(0)])
    assert.equal(ports[0], ports[1])
    const writing = withFile(
      path.join(root, 'pending.json'),
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    let stopped = false
    const stopping = stopServer().then(() => {
      stopped = true
    })
    await delay(150)
    assert.equal(stopped, false)
    assert.equal(fs.existsSync(lock), true)
    const restarting = startServer(0)
    finish()
    await writing
    await stopping
    await restarting
    assert.equal(fs.existsSync(lock), true)
    await stopServer()
    assert.equal(fs.existsSync(lock), false)
    await delay(3200)
    const backups = path.join(root, 'backups')
    assert.deepEqual(fs.existsSync(backups) ? fs.readdirSync(backups) : [], [])
  } finally {
    finish?.()
    await stopServer()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
