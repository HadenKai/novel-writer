import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { test } from 'node:test'

// 只替换 Electron 和后端；执行真实入口，观察 loadURL 和已注册的 IPC 处理器。
let startup, window, loadedUrl
const handlers = new Map()
export const ipcMain = { handle: (name, fn) => handlers.set(name, fn) }
export const app = Object.assign(new EventEmitter(), {
  requestSingleInstanceLock: () => true,
  getPath: tmpdir,
  whenReady: () => ({ then: fn => (startup = Promise.resolve().then(fn)) })
})
export class BrowserWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} })
  loadURL(url) {
    window = this
    loadedUrl = url
  }
  isMaximized() {
    return true
  }
}
export const session = {
  defaultSession: Object.assign(new EventEmitter(), {
    webRequest: { onBeforeSendHeaders() {}, onHeadersReceived() {} },
    setPermissionRequestHandler() {}
  })
}
export const shell = {}
export const dialog = {}
export const screen = {}
export const startServer = async () => 3789

const api = 'http://127.0.0.1:3789'
const localhost = 'http://localhost:5173'
const ipv4 = 'http://127.0.0.1:5173'
for (const [name, start, expected] of [
  ['localhost', localhost + '/book?q=1#draft', localhost],
  ['127.0.0.1', ipv4 + '/book?q=1#draft', ipv4],
  ['HTTPS', 'https://LOCALHOST:5173/book', 'https://localhost:5173'],
  ['生产启动', undefined, api],
  ['拒绝非开发端口', 'http://localhost:5174/book', api]
]) {
  test(name, async t => {
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === 'electron' || specifier === '../server/app.mjs') {
          return { url: import.meta.url, shortCircuit: true }
        }
        return next(specifier, context)
      }
    })
    t.after(() => hooks.deregister())
    if (start === undefined) delete process.env.ELECTRON_START_URL
    else process.env.ELECTRON_START_URL = start
    loadedUrl = undefined
    handlers.clear()
    await import(`../electron/main.mjs?case=${encodeURIComponent(name)}`)
    await startup
    assert.equal(loadedUrl, expected === api ? api : start)
    const check = (url, sender = window.webContents) =>
      handlers.get('win:isMaximized')({ sender, senderFrame: { url } })
    assert.equal(check(expected + '/another?x=1#y'), true)
    assert.equal(check(expected + '/', {}), false)
    for (const other of [localhost, ipv4, 'https://localhost:5173', api, 'http://localhost:5174']) {
      if (other !== expected) assert.equal(check(other + '/'), false, other)
    }
  })
}
