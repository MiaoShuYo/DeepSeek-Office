import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/header.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  loader: { '.png': 'dataurl', '.glb': 'dataurl' },
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, URL, URLSearchParams, setTimeout, clearTimeout,
  require: (name) => {
    const platform = {
      react: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }), useState: initial => [initial, () => {}], useEffect: () => {}, useRef: current => ({ current }), useLayoutEffect: () => {}, useMemo: make => make(), useCallback: fn => fn, Fragment: 'fragment' },
      'react-dom': { createPortal: node => node },
      '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
    }
    if (!(name in platform)) throw new Error(`no platform module ${name}`)
    return platform[name]
  },
})
const { HeaderPill } = module.exports

const roster = { byId: { a: { id: 'a', name: 'Chief', sessionId: 'a' } }, roomsById: {}, bots: [], exchangeTurns: {}, questions: {} }
const hook = value => select => select(value)
const header = actions => HeaderPill({
  sessionId: 'a',
  useRoster: hook(roster),
  useSessions: hook({ byId: {} }),
  useSessionStatus: hook(new Map()),
  useSession: hook({}),
  useActivity: hook({}),
  useMemoryNews: hook({}),
  useTurnClock: hook({}),
  useUi: hook({}),
  useLive: hook({}),
  actions,
})
const sideButton = (node) => {
  if (node === null || typeof node !== 'object') return null
  if (node.props?.['data-bt-right-sidebar'] !== undefined) return node
  for (const child of node.children ?? []) {
    const found = sideButton(child)
    if (found) return found
  }
  return null
}

// 公开#172: the Bot header replaces DSH's session header, and with it the corner seat
// where DSH puts the button that opens its right sidebar; only the shortcut was left.
test('the Bot header has the right sidebar toggle that DSH keeps in the header it replaces', () => {
  let toggled = 0
  const button = sideButton(header({ hasRightSidebar: () => true, toggleRightSidebar: () => { toggled += 1 } }))
  assert.ok(button)
  assert.equal(button.props['aria-label'], 'Show or hide the right sidebar')
  button.props.onClick()
  assert.equal(toggled, 1)
})

test('without DSH\'s right sidebar the Bot header shows no toggle', () => {
  assert.equal(sideButton(header({ hasRightSidebar: () => false, toggleRightSidebar: () => {} })), null)
})

const buttonByLabel = (node, label) => {
  if (node === null || typeof node !== 'object') return null
  if (node.props?.['aria-label'] === label) return node
  for (const child of node.children ?? []) {
    const found = buttonByLabel(child, label)
    if (found) return found
  }
  return null
}

test('the group header opens the shared task board for its current room', () => {
  const room = { id: 'group-room-1', name: 'Build team', members: [] }
  roster.roomsById.a = room
  try {
    const opened = []
    const tree = header({ openTaskBoard: id => opened.push(id), openOffice: id => opened.push(`office:${id}`), hasRightSidebar: () => false })
    const board = buttonByLabel(tree, 'Task board')
    assert.ok(board)
    assert.equal(board.props.title, 'Task board')
    board.props.onClick()
    assert.deepEqual(opened, ['group-room-1'])
    const office = buttonByLabel(tree, 'Visit office')
    assert.ok(office)
    office.props.onClick()
    assert.deepEqual(opened, ['group-room-1', 'office:group-room-1'])
  } finally {
    delete roster.roomsById.a
  }
})

test('a direct chat header has no task board button', () => {
  delete roster.roomsById.a
  const tree = header({ hasRightSidebar: () => false })
  assert.equal(buttonByLabel(tree, 'Task board'), null)
})

test('header room buttons restore hit testing and opt out of Electron drag regions', () => {
  const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.match(css, /\.bt-head>\.bt-icon-btn\{pointer-events:auto;-webkit-app-region:no-drag\}/)
})
