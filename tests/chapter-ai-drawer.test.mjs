import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import postcss from 'postcss'

// Exercise the component's own keyboard and focus logic with in-memory controls.
const read = name => readFileSync(new URL('../src/pages/' + name, import.meta.url), 'utf8')
const ast = ts.createSourceFile(
  'ChapterEditor.tsx',
  read('ChapterEditor.tsx'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
)
const component = ast.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'ChapterDocument')
const shortcut = ast.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'drawerShortcut')
const focusEffect = component.body.statements.find(
  s =>
    ts.isExpressionStatement(s) &&
    ts.isCallExpression(s.expression) &&
    s.expression.expression.getText(ast) === 'useLayoutEffect' &&
    s.getText(ast).includes('drawerRef')
).expression.arguments[0]
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const key = new Function(compile(shortcut.getText(ast)) + '\nreturn drawerShortcut')()

test('Ctrl/Cmd+J toggles once per press; Escape only dismisses an open drawer', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const event = { key: 'J', [modifier]: true }
    assert.equal(key(event, false), 'open')
    assert.equal(key(event, true), 'close')
    assert.equal(key({ ...event, repeat: true }, true), 'handled')
  }
  assert.equal(key({ key: 'Escape' }, true), 'close')
  assert.equal(key({ key: 'Escape' }, false), undefined)
})

test('drawer shortcuts leave IME, handled keys, other modifiers and save alone', () => {
  for (const event of [{ key: 'Escape' }, { key: 'j', ctrlKey: true }]) {
    for (const guard of [
      { isComposing: true },
      { keyCode: 229 },
      { defaultPrevented: true },
      { altKey: true },
      { shiftKey: true }
    ]) {
      assert.equal(key({ ...event, ...guard }, true), undefined)
    }
  }
  assert.equal(key({ key: 'j' }, false), undefined)
  assert.equal(key({ key: 's', ctrlKey: true }, true), undefined)
})

test('closed drawer is inert; open and dismiss move focus without scrolling', () => {
  const focused = []
  const control = () => ({
    isConnected: true,
    focus(options) {
      assert.equal(options.preventScroll, true)
      focused.push(this)
    }
  })
  const drawer = control(),
    trigger = control(),
    editor = control()
  const origin = { current: null }
  const run = new Function(
    'drawerRef',
    'triggerRef',
    'returnFocusRef',
    'document',
    'aiOpen',
    compile('(' + focusEffect.getText(ast) + ')()')
  )
  const sync = open => run({ current: drawer }, { current: trigger }, origin, { body: {} }, open)
  sync(false)
  assert.equal(drawer.inert, true)
  assert.deepEqual(focused, [])
  for (const connected of [true, false]) {
    origin.current = editor
    sync(true)
    assert.equal(drawer.inert, false)
    assert.equal(focused.at(-1), drawer)
    editor.isConnected = connected
    sync(false)
    assert.equal(drawer.inert, true)
    assert.equal(focused.at(-1), connected ? editor : trigger)
    assert.equal(origin.current, null)
  }
})

test('reduced motion removes both the drawer transition and the stage pulse', () => {
  const css = postcss.parse(read('chapter-ai-drawer.css'))
  const reduced = css.nodes.find(node => node.type === 'atrule' && node.params === '(prefers-reduced-motion: reduce)')
  const disables = (selector, property) =>
    reduced.nodes.some(
      rule =>
        rule.selectors?.includes(selector) && rule.nodes.some(decl => decl.prop === property && decl.value === 'none')
    )
  for (const prop of ['transition', 'transform', 'animation']) {
    assert.ok(disables('.editor-document .editor-ai[data-open]', prop), prop)
  }
  assert.ok(disables('.editor-document .editor-ai-stage::before', 'animation'))
})
