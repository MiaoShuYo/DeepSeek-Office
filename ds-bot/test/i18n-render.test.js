import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire, registerHooks } from 'node:module'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { rateBuckets, ratePeriodAt } from '../src/host/usage-rates.js'
import { RANGES, summarizeCosts } from '../src/client/usage-data.js'
import { fakeContext } from './fake-ctx.js'
import { installLocale, t } from '../src/client/i18n.js'

const require = createRequire(`${process.env.DSH_HARNESS}/package.json`)
const { JSDOM } = require('jsdom')
const reactSource = `
const elementTag = Symbol.for('dsh-i18n-render.element')
export const Fragment = Symbol.for('dsh-i18n-render.fragment')
export const createElement = (type, props, ...children) => ({ $$typeof: elementTag, type, props: { ...(props ?? {}), children: children.length === 1 ? children[0] : children } })
export const createContext = value => ({ _value: value, Provider: Symbol.for('dsh-i18n-render.provider') })
export const useContext = context => context._value
export const useState = initial => {
  const context = globalThis.__dshI18nRenderContext
  const index = context.cursor++
  if (!(index in context.instance.slots)) {
    const overrides = globalThis.__dshI18nInitialState?.[context.path]
    context.instance.slots[index] = overrides && index in overrides ? overrides[index] : (typeof initial === 'function' ? initial() : initial)
  }
  const set = update => {
    const previous = context.instance.slots[index]
    context.instance.slots[index] = typeof update === 'function' ? update(previous) : update
  }
  return [context.instance.slots[index], set]
}
export const useEffect = (effect, dependencies) => {
  const context = globalThis.__dshI18nRenderContext
  const index = context.cursor++
  if (!context.pendingEffects) return
  const previous = context.instance.slots[index]
  const changed = !previous || !Array.isArray(dependencies) || dependencies.length !== previous.dependencies?.length || dependencies.some((value, at) => !Object.is(value, previous.dependencies[at]))
  if (changed) context.pendingEffects.push(() => {
    previous?.cleanup?.()
    const cleanup = effect()
    context.instance.slots[index] = { dependencies, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
  })
}
export const useLayoutEffect = useEffect
export const useCallback = callback => { globalThis.__dshI18nRenderContext.cursor++; return callback }
export const useMemo = factory => { globalThis.__dshI18nRenderContext.cursor++; return factory() }
export const useRef = initial => {
  const context = globalThis.__dshI18nRenderContext
  const index = context.cursor++
  if (!(index in context.instance.slots)) context.instance.slots[index] = { current: initial }
  return context.instance.slots[index]
}
export const useSyncExternalStore = (_subscribe, getSnapshot) => { globalThis.__dshI18nRenderContext.cursor++; return getSnapshot() }
export const startTransition = run => run()
`
const reactUrl = `data:text/javascript,${encodeURIComponent(reactSource)}`
const reactDomUrl = `data:text/javascript,${encodeURIComponent('export const createPortal = node => node')}`
const officeStubUrl = `data:text/javascript,${encodeURIComponent("export const novelScope = () => ({ Provider: Symbol.for('dsh-i18n-render.provider') }); export const NovelConversation = () => null; export const NOVEL_CSS = ''; export const AnimePortrait = () => null")}`
const phoneStubUrl = `data:text/javascript,${encodeURIComponent('export const PhoneChat = () => null; export const PhoneBrowser = () => null')}`
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react') return { url: reactUrl, shortCircuit: true }
    if (specifier === 'react-dom') return { url: reactDomUrl, shortCircuit: true }
    if (context.parentURL?.endsWith('/src/client/office/conversation.js') && ['./novel.js', './novel-portrait.js'].includes(specifier)) return { url: officeStubUrl, shortCircuit: true }
    if (context.parentURL?.endsWith('/src/client/office/phone.js') && ['./phone-chat.js', './phone-browser.js'].includes(specifier)) return { url: phoneStubUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const [{ TaskBoard }, { UsagePage }, { MeetingPrompt, OfficeChatPanel }, { OfficeOverlay }, { OfficeMap, OfficeRoomDirectory }, { officeRoomDisplayName }] = await Promise.all([
  import('../src/client/task-board.js'),
  import('../src/client/usage-page.js'),
  import('../src/client/office/conversation.js'),
  import('../src/client/office/index.js'),
  import('../src/client/office/map.js'),
  import('../src/client/office/display-text.js'),
])

const elementTag = Symbol.for('dsh-i18n-render.element')
const fragmentTag = Symbol.for('dsh-i18n-render.fragment')
const instances = new Map()
globalThis.__dshI18nInitialState = Object.create(null)

function renderNode(node, path, document) {
  if (node === null || node === undefined || node === false || node === true) return document.createTextNode('')
  if (Array.isArray(node)) {
    const fragment = document.createDocumentFragment()
    node.forEach((child, index) => fragment.append(renderNode(child, `${path}.${index}`, document)))
    return fragment
  }
  if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node))
  if (node.$$typeof !== elementTag) throw new TypeError('The fixture renderer received a non-element object')
  const { type, props } = node
  if (type === fragmentTag) return renderNode(props.children, `${path}.fragment`, document)
  if (typeof type === 'function') {
    const key = props.key ?? path
    const componentPath = `${path}:${type.name}:${key}`
    const instance = instances.get(componentPath) ?? { slots: [] }
    instances.set(componentPath, instance)
    const previous = globalThis.__dshI18nRenderContext
    globalThis.__dshI18nRenderContext = { cursor: 0, instance, path: componentPath, pendingEffects: globalThis.__dshI18nPendingEffects }
    let child
    try { child = type(props) } finally { globalThis.__dshI18nRenderContext = previous }
    return renderNode(child, `${componentPath}.out`, document)
  }
  if (typeof type !== 'string') return document.createTextNode('')
  const element = document.createElement(type)
  const handlers = Object.create(null)
  for (const [rawName, value] of Object.entries(props)) {
    if (rawName === 'children' || rawName === 'key' || value === null || value === undefined || rawName === 'ref') continue
    if (/^on[A-Z]/.test(rawName)) { handlers[rawName] = value; continue }
    const name = rawName === 'className' ? 'class' : rawName === 'htmlFor' ? 'for' : rawName
    if (rawName === 'style' && value && typeof value === 'object') {
      for (const [property, styleValue] of Object.entries(value)) element.style.setProperty(property, String(styleValue))
    } else if (typeof value === 'boolean') {
      if (value) element.setAttribute(name, name.startsWith('aria-') ? 'true' : '')
    } else if (typeof value === 'string' || typeof value === 'number') element.setAttribute(name, String(value))
  }
  element.__handlers = handlers
  const children = Array.isArray(props.children) ? props.children : [props.children]
  children.forEach((child, index) => element.append(renderNode(child, `${path}.${index}`, document)))
  return element
}

function fakeLocale(start = 'zh') {
  let active = start
  const dictionaries = new Map()
  return {
    register: (ns, locale, dictionary) => { dictionaries.set(`${ns}:${locale}`, dictionary); return () => dictionaries.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = (active === 'zh' ? dictionaries.get(`${ns}:zh`)?.[key] : undefined) ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active, locales: [{ id: 'zh' }, { id: 'en' }], revision: 0 }),
    setActive: locale => { active = locale },
  }
}

function render(component, props, path, dom) {
  globalThis.__dshI18nPendingEffects = globalThis.__dshI18nEffectsEnabled ? [] : undefined
  const root = renderNode({ $$typeof: elementTag, type: component, props }, path, dom.window.document)
  dom.window.document.body.replaceChildren(root)
  for (const run of globalThis.__dshI18nPendingEffects ?? []) run()
  globalThis.__dshI18nPendingEffects = undefined
  return dom.window.document.body
}

test('renders translated task board and usage empty state, then follows an English switch', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.localStorage = dom.window.localStorage
  const locale = fakeLocale()
  const off = installLocale(locale)
  try {
    const roster = { bots: [{ id: 'bot-1', name: 'Chief' }], rooms: [] }
    const boardKey = `deepseek-office:task-board:${encodeURIComponent('bot-1')}`
    localStorage.setItem(boardKey, JSON.stringify([{ id: 'task-1', title: 'Build API', stage: 'Input list', labels: ['internal'] }]))
    const boardProps = { roster, sessions: [], onClose() {}, onOpenSession() {} }
    let body = render(TaskBoard, boardProps, 'board', dom)
    const dialog = body.querySelector('[role="dialog"][aria-label]')
    assert.equal(dialog.getAttribute('aria-label'), t('Task board'))
    assert.ok(body.textContent.includes(t('Input list')))
    assert.equal(body.querySelectorAll('.bt-task-column').length, 7)
    assert.equal(body.querySelector('[data-stage="Awaiting acceptance"]'), null, 'the personal board keeps its original columns')
    assert.ok(body.textContent.includes('Build API'))
    const personalCard = body.querySelector('.bt-task-card')
    assert.equal(personalCard.hasAttribute('draggable'), true)
    assert.equal(typeof personalCard.__handlers.onDragStart, 'function')
    assert.equal(typeof body.querySelector('[data-stage="Analysis"]')?.__handlers.onDrop, 'function')
    const personalMove = body.querySelector('select[aria-label]')
    assert.equal(personalMove.getAttribute('aria-label'), t('Move {title} to', { title: 'Build API' }))
    personalMove.__handlers.onChange({ target: { value: 'Analysis' } })
    body = render(TaskBoard, boardProps, 'board', dom)
    assert.ok(body.querySelector('[data-stage="Analysis"] .bt-task-card'), 'personal card movement remains available')

    body.querySelector('.bt-task-add').__handlers.onClick()
    body = render(TaskBoard, boardProps, 'board', dom)
    assert.ok(body.textContent.includes(t('New task')))
    assert.equal(body.querySelector('input[placeholder]')?.getAttribute('placeholder'), t('Name'))
    assert.ok([...body.querySelectorAll('input')].some(input => input.placeholder === t('Comma separated')))

    body = render(MeetingPrompt, { onClose() {}, onStart() {} }, 'meeting', dom)
    assert.equal(body.querySelector('[role="dialog"]')?.getAttribute('aria-label'), t('Start a meeting?'))
    assert.ok(body.textContent.includes(t('Take the head seat and invite your team. Messages go to this group’s existing conversation.')))
    assert.ok(body.textContent.includes(t('Start meeting')))

    const floor = { id: 'room-1', name: 'Team Atlas', members: [{ bot: { id: 'bot-1', name: 'Chief' } }] }
    body = render(OfficeChatPanel, { board: true, floor, actions: {}, onClose() {} }, 'office-board', dom)
    const officeDialog = body.querySelector('.of-group-board')
    assert.equal(officeDialog?.getAttribute('aria-label'), t('Group display'))
    assert.ok(body.textContent.includes(t('Close display')))
    assert.equal(officeDialog?.style.getPropertyValue('--bt-placeholder'), JSON.stringify(t('Message {name}', { name: floor.name })))

    const view = { now: '2026-12-09 12', rows: [], owners: [], models: [], kinds: [], groups: [], rates: [], costRows: [], scanning: false }
    globalThis.__dshI18nInitialState['usage:UsagePage:usage'] = [view]
    body = render(UsagePage, { roster: { byId: {}, roomsById: {} }, actions: {} }, 'usage', dom)
    assert.ok(body.textContent.includes(t('No usage yet.')))
    assert.ok(body.textContent.includes(t('Token usage shows up here after a model is called.')))

    const officeRoster = { bots: [], rooms: [{ id: 'fixture-group-1', name: 'Atlas Group', members: [], notice: 'Synthetic group notice', createdAt: 1 }] }
    const officeActions = { closeOffice() {}, openOffice() {}, openNewChat() {}, watchOfficeSpeech() { return () => {} }, watchOfficeSession() { return () => {} } }
    const officeProps = {
      useRoster: select => select(officeRoster),
      useUi: select => select({ office: { roomId: null }, officeRoomId: null, unread: {} }),
      useWork: select => select({}), useSessions: select => select([]),
      actions: officeActions, SessionProvider: () => null, renderSlot() {},
    }
    const lobbyPath = 'office-lobby-fixture:OfficeOverlay:office-lobby-fixture.out:OfficeWorkspace:office-workspace'
    globalThis.__dshI18nInitialState[lobbyPath] = [undefined, undefined, undefined, 'floors']
    body = render(OfficeOverlay, officeProps, 'office-lobby-fixture', dom)
    assert.ok(body.textContent.includes('接待处与休息区'))
    assert.equal(body.querySelector('.of-scene[role="application"]')?.getAttribute('aria-label'), t('Isometric office. Click to walk, use WASD or arrows, Shift to run, and E to interact. Scroll to zoom.'))
    assert.ok(body.textContent.includes('楼层'))
    assert.ok(body.textContent.includes('1 间办公室 · 0 人工作中'))
    assert.equal(body.querySelector('.of-hud-heading .of-hud-icon[aria-label]')?.getAttribute('aria-label'), '收起地图')
    assert.equal(body.querySelector('.of-hud-heading .of-hud-icon[title="返回聊天"]')?.getAttribute('aria-label'), '返回聊天')
    assert.equal(body.querySelector('.of-phone-launcher')?.getAttribute('title'), '拿出手机（P）')
    assert.equal(body.querySelector('.of-phone-launcher')?.getAttribute('aria-label'), '拿出手机')
    assert.equal(body.querySelector('.of-game-nav button[title="办公室选项"]')?.getAttribute('aria-label'), '办公室选项')
    assert.ok(body.textContent.includes('更多 ···'))
    assert.deepEqual([...body.querySelectorAll('.of-camera-tools button')].map(button => button.title), ['缩小', '放大', '旋转视角', '总览', '跟随你的角色'])
    const officeLabels = [...body.querySelectorAll('[title],[aria-label]')].flatMap(element => [element.title, element.getAttribute('aria-label')]).filter(Boolean)
    for (const englishLabel of ['Reception & lounge', 'Collapse map', 'Back to chat', 'Zoom out', 'Zoom in', 'Rotate view', 'Overview', 'Follow your character', 'Take out phone', 'Take out phone (P)', 'Phone', 'Office options']) {
      assert.ok(!officeLabels.includes(englishLabel), `office label should follow the selected language: ${englishLabel}`)
    }
    for (const englishText of ['1 offices · 0 working', 'Your team is upstairs', 'Take the lift to your group’s office.', 'Choose a floor']) {
      assert.ok(!body.textContent.includes(englishText), `office text should be translated: ${englishText}`)
    }
    assert.ok(body.textContent.includes('Atlas Group'), 'group names stay as user content')
    assert.ok(body.textContent.includes('Synthetic group notice'), 'group notices stay as user content')
    const clockText = body.querySelector('.of-game-clock')?.textContent ?? ''
    assert.match(clockText, /周[一二三四五六日] \d{2}:\d{2}/)

    body = render(OfficeOverlay, officeProps, 'office-lobby-welcome-fixture', dom)
    assert.ok(body.textContent.includes('你的团队在楼上'))
    assert.ok(body.textContent.includes('乘电梯前往群聊办公室。'))
    assert.ok(body.textContent.includes('选择楼层'))

    const hud = body.querySelector('.of-hud')
    assert.ok(hud.querySelector(':scope > .of-hud-heading > .of-location-card'))
    assert.ok(hud.querySelector(':scope > .of-hud-heading > .of-hud-toggle'))
    for (const section of ['.of-hud-meta', '.of-hud-map', '.of-phone-launcher', '.of-game-nav']) {
      assert.ok(hud.querySelector(':scope > ' + section), section + ' must be a separate row outside the flex header')
    }

    const optionsPath = 'office-options-fixture:OfficeOverlay:office-options-fixture.out:OfficeWorkspace:office-workspace'
    globalThis.__dshI18nInitialState[optionsPath] = [undefined, undefined, undefined, 'options']
    body = render(OfficeOverlay, officeProps, 'office-options-fixture', dom)
    assert.ok(body.textContent.includes('轻动画'))
    assert.ok(body.textContent.includes('帮助与快捷键'))

    const upstairsPath = 'office-upstairs-fixture:OfficeOverlay:office-upstairs-fixture.out:OfficeWorkspace:office-workspace'
    globalThis.__dshI18nInitialState[upstairsPath] = [undefined, undefined, undefined, 'floors']
    const upstairsProps = {
      ...officeProps,
      useUi: select => select({ office: { roomId: 'fixture-group-1' }, officeRoomId: 'fixture-group-1', unread: {} }),
    }
    body = render(OfficeOverlay, upstairsProps, 'office-upstairs-fixture', dom)
    assert.equal(body.querySelector('.of-location-copy h1')?.textContent, 'Atlas Group')
    assert.ok(body.querySelector('.of-hud > .of-hud-map'))
    assert.ok(body.querySelector('.of-hud > .of-game-nav'))
    assert.ok(body.textContent.includes('接待处与休息区'))
    assert.ok(body.textContent.includes('新建群聊，添一间办公室'))
    assert.ok(body.textContent.includes('0 位成员 · 0 人工作中'))
    assert.ok(body.textContent.includes('Synthetic group notice'))
    assert.equal(officeRoomDisplayName({ id: 'work-1', name: 'Welcome studio' }), '迎宾工作室')
    assert.equal(officeRoomDisplayName({ id: 'facility-cafe', name: 'Coffee studio' }), '咖啡工作室')
    assert.equal(officeRoomDisplayName({ id: 'fixture-group-1', name: 'Atlas Group' }), 'Atlas Group')

    const mapWorld = { width: 800, height: 480, rooms: [{ id: 'work-1', kind: 'work', name: 'Welcome studio', x: 20, y: 30, width: 160, height: 120 }], walls: [], doors: [] }
    const mapSnapshot = { world: mapWorld, actors: [], camera: { visibleWorld: { left: 0, top: 0, right: 800, bottom: 480 } }, player: null }
    globalThis.__dshI18nInitialState['office-map-fixture:OfficeMap:office-map-fixture'] = [mapSnapshot]
    body = render(OfficeMap, { sceneApi: { current: {} }, onRoomChange() {}, onCameraModeChange() {}, onRooms() {} }, 'office-map-fixture', dom)
    assert.equal(body.querySelector('svg[aria-label]')?.getAttribute('aria-label'), t('Interactive floor map. Click or drag to inspect. Arrow keys pan; Home follows your character.'))
    globalThis.__dshI18nInitialState['office-room-directory-fixture:OfficeRoomDirectory:office-room-directory-fixture'] = [mapWorld]
    body = render(OfficeRoomDirectory, { sceneApi: { current: {} }, currentRoom: '迎宾工作室', onClose() {} }, 'office-room-directory-fixture', dom)
    assert.ok(body.textContent.includes('迎宾工作室'), 'the stable room id maps legacy generated room names only in display')
    assert.ok(!body.textContent.includes('Welcome studio'))
    assert.equal(body.querySelector('.of-map-room[aria-current="location"]')?.textContent, '迎宾工作室')

    locale.setActive('en')
    body = render(TaskBoard, boardProps, 'board', dom)
    assert.equal(body.querySelector('[role="dialog"][aria-label]')?.getAttribute('aria-label'), 'Task board')
    assert.ok(body.textContent.includes('Input list'))
    assert.equal(body.querySelector('input[placeholder]')?.getAttribute('placeholder'), 'Name')
    body = render(OfficeOverlay, upstairsProps, 'office-upstairs-fixture', dom)
    assert.equal(body.querySelector('.of-location-copy h1')?.textContent, 'Atlas Group')
    assert.equal(body.querySelector('.of-hud-heading .of-hud-icon')?.getAttribute('aria-label'), 'Collapse map')
    assert.ok(body.textContent.includes('New group, new office'))
    assert.equal(officeRoomDisplayName({ id: 'work-1', name: 'Welcome studio' }), 'Welcome studio')
  } finally {
    off()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.localStorage
    delete globalThis.__dshI18nInitialState
  }
})

test('the shared group board refreshes Agent changes while idle and pauses polling during edits', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.localStorage = dom.window.localStorage
  const locale = fakeLocale()
  const off = installLocale(locale)
  const originalFetch = globalThis.fetch
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const timers = []
  const requests = []
  let serverCard = { id: 'server-task', title: 'Review setup instructions', stage: 'Analysis', labels: [], automation: { workStatus: 'claimed' } }
  globalThis.__dshI18nEffectsEnabled = true
  globalThis.setInterval = (callback, delay) => {
    const timer = { callback, delay, cleared: false }
    timers.push(timer)
    return timer
  }
  globalThis.clearInterval = timer => { if (timer) timer.cleared = true }
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body)
    requests.push(request)
    return { ok: true, json: async () => ({ ok: true, value: [structuredClone(serverCard)] }) }
  }
  try {
    const props = { roomId: 'synthetic-room-a', roster: { bots: [], rooms: [{ id: 'synthetic-room-a', name: 'Mock team' }] }, sessions: [], onClose() {}, onOpenSession() {} }
    let body = render(TaskBoard, props, 'automatic-group-board', dom)
    assert.ok(body.textContent.includes(t('Loading group task board…')))
    await new Promise(resolve => setImmediate(resolve))
    body = render(TaskBoard, props, 'automatic-group-board', dom)
    assert.ok(body.textContent.includes('Review setup instructions'))
    const groupCard = body.querySelector('.bt-task-card')
    assert.equal(groupCard.getAttribute('draggable'), null, 'group cards cannot be dragged')
    assert.equal(groupCard.__handlers.onDragStart, undefined)
    assert.equal(body.querySelector('[data-stage="Backlog"]')?.__handlers.onDrop, undefined, 'group columns do not accept drops')
    assert.equal(body.querySelector('[data-stage="Backlog"]')?.__handlers.onDragOver, undefined)
    assert.equal(body.querySelector('.bt-task-card-actions button'), null, 'group card edit controls are absent')
    assert.equal(body.querySelector('.bt-task-card-actions select[aria-label]'), null, 'group manual stage selector is absent')
    assert.equal(timers.length, 1)
    assert.equal(timers[0].delay, 2000)
    assert.equal(requests[0].endpoint, 'task-board-list')
    assert.equal(requests[0].payload.roomId, 'synthetic-room-a')

    serverCard = { ...serverCard, title: 'Agent updated progress', stage: 'In progress', automation: { workStatus: 'in_progress', evidence: 'Successful DSH tool call: read' } }
    await timers[0].callback()
    body = render(TaskBoard, props, 'automatic-group-board', dom)
    assert.ok(body.textContent.includes('Agent updated progress'))
    assert.ok(body.textContent.includes('Successful DSH tool call: read'))

    body.querySelector('.bt-task-add').__handlers.onClick()
    body = render(TaskBoard, props, 'automatic-group-board', dom)
    assert.equal(timers[0].cleared, true, 'polling stops while an editor is open')
    const title = body.querySelector('.bt-task-editor input')
    title.__handlers.onChange({ target: { value: 'New group task' } })
    body = render(TaskBoard, props, 'automatic-group-board', dom)
    body.querySelector('.bt-task-editor').__handlers.onSubmit({ preventDefault() {} })
    await new Promise(resolve => setImmediate(resolve))
    const createRequest = requests.find(request => request.endpoint === 'task-board-create')
    assert.equal(createRequest.payload.roomId, 'synthetic-room-a')
    assert.equal(createRequest.payload.card.title, 'New group task')
    assert.equal('id' in createRequest.payload.card, false, 'group creation uses its create route without an edit id')
    assert.ok(requests.every(request => request.endpoint !== 'task-board-update'), 'group UI never sends manual card updates')
    assert.ok(requests.every(request => request.payload.roomId === 'synthetic-room-a'))
  } finally {
    for (const timer of timers) globalThis.clearInterval(timer)
    globalThis.__dshI18nEffectsEnabled = false
    globalThis.fetch = originalFetch
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    off()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.localStorage
  }
})

test('group review UI renders safe evidence, pauses polling, and sends return, retry and approval actions', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.localStorage = dom.window.localStorage
  const locale = fakeLocale()
  const off = installLocale(locale)
  const originalFetch = globalThis.fetch
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const timers = []
  const requests = []
  const note = 'Add a regression test for invalid input.'
  let serverCard = {
    id: 'review-task', title: 'Build a safe feature', description: '', owner: 'Chief', labels: [], due: '', stage: 'Awaiting acceptance',
    automation: { workStatus: 'needs-acceptance', evidence: 'The feature is implemented.', delivery: {
      version: 4, files: ['src/feature.js'], tests: ['targeted test passed'], artifacts: ['https://example.test/build.zip', 'javascript:alert(1)'],
    } },
  }
  globalThis.__dshI18nEffectsEnabled = true
  globalThis.setInterval = (callback, delay) => { const timer = { callback, delay, cleared: false }; timers.push(timer); return timer }
  globalThis.clearInterval = timer => { if (timer) timer.cleared = true }
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body)
    requests.push(request)
    if (request.endpoint === 'task-board-review' && request.payload.review.decision === 'return') {
      serverCard = { ...serverCard, stage: 'In progress', automation: { ...serverCard.automation, workStatus: 'returned', review: { decision: 'return', note, dispatchStatus: 'failed', dispatchError: 'Agent is unavailable.' } } }
    } else if (request.endpoint === 'task-board-review' && request.payload.review.decision === 'approve') {
      serverCard = { ...serverCard, stage: 'Done', automation: { ...serverCard.automation, workStatus: 'done', review: { decision: 'approve', dispatchStatus: 'not-required' } } }
    } else if (request.endpoint === 'task-board-review-retry') {
      serverCard = { ...serverCard, automation: { ...serverCard.automation, review: { ...serverCard.automation.review, dispatchStatus: 'queued', dispatchError: undefined } } }
    }
    const value = request.endpoint === 'task-board-list' ? [structuredClone(serverCard)] : structuredClone(serverCard)
    return { ok: true, json: async () => ({ ok: true, value }) }
  }
  try {
    const props = { roomId: 'synthetic-room-review', roster: { bots: [], rooms: [{ id: 'synthetic-room-review', name: 'Mock team' }] }, sessions: [], onClose() {}, onOpenSession() {} }
    let body = render(TaskBoard, props, 'review-board', dom)
    await new Promise(resolve => setImmediate(resolve))
    body = render(TaskBoard, props, 'review-board', dom)
    assert.equal(body.querySelectorAll('.bt-task-column').length, 8)
    assert.ok(body.textContent.includes(t('Awaiting acceptance')))
    assert.equal(body.querySelector('.bt-task-card-actions'), null)
    assert.equal(body.querySelector('.bt-task-card[draggable="true"]'), null)
    assert.ok(body.textContent.includes('src/feature.js'))
    assert.ok(body.textContent.includes('targeted test passed'))
    assert.equal(body.querySelectorAll('a[href^="https:"]').length, 1)
    assert.equal(body.querySelector('a[href^="https:"]').getAttribute('rel'), 'noopener noreferrer')
    assert.equal(body.querySelector('a[href^="javascript:"]'), null)
    assert.ok(body.textContent.includes('javascript:alert(1)'), 'unsafe artifact values remain inert text')
    assert.equal(timers.length, 1)

    const returnButton = [...body.querySelectorAll('button')].find(button => button.textContent === t('Return for changes'))
    returnButton.__handlers.onClick()
    body = render(TaskBoard, props, 'review-board', dom)
    assert.equal(timers[0].cleared, true, 'polling pauses while the reviewer writes feedback')
    const textarea = body.querySelector('textarea[name="note"]')
    assert.equal(textarea.minLength, 8)
    textarea.value = note
    body.querySelector('.bt-task-editor').__handlers.onSubmit({ preventDefault() {}, currentTarget: body.querySelector('.bt-task-editor') })
    await new Promise(resolve => setImmediate(resolve))
    body = render(TaskBoard, props, 'review-board', dom)
    const returnRequest = requests.find(request => request.endpoint === 'task-board-review')
    assert.equal(returnRequest.payload.roomId, 'synthetic-room-review')
    assert.deepEqual(returnRequest.payload.review, { id: 'review-task', version: 4, decision: 'return', note })
    assert.ok(body.textContent.includes(t('Handoff failed')))
    assert.ok(body.textContent.includes('Agent is unavailable.'))
    assert.ok([...body.querySelectorAll('button')].some(button => button.textContent === t('Retry Agent handoff')))

    const retryButton = [...body.querySelectorAll('button')].find(button => button.textContent === t('Retry Agent handoff'))
    retryButton.__handlers.onClick()
    await new Promise(resolve => setImmediate(resolve))
    body = render(TaskBoard, props, 'review-board', dom)
    assert.ok(requests.some(request => request.endpoint === 'task-board-review-retry' && request.payload.review.id === 'review-task'))

    serverCard = { ...serverCard, stage: 'Awaiting acceptance', automation: { workStatus: 'needs-acceptance', delivery: { version: 5, files: ['src/feature.js'], tests: ['test passed'], artifacts: [] } } }
    await timers.at(-1).callback()
    body = render(TaskBoard, props, 'review-board', dom)
    const approveButton = [...body.querySelectorAll('button')].find(button => button.textContent === t('Approve'))
    approveButton.__handlers.onClick()
    await new Promise(resolve => setImmediate(resolve))
    body = render(TaskBoard, props, 'review-board', dom)
    assert.ok(requests.some(request => request.endpoint === 'task-board-review' && request.payload.review.version === 5 && request.payload.review.decision === 'approve'))
    assert.ok(body.textContent.includes(t('Human approved')))
  } finally {
    for (const timer of timers) globalThis.clearInterval(timer)
    globalThis.__dshI18nEffectsEnabled = false
    globalThis.fetch = originalFetch
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    off()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.localStorage
  }
})

test('the real Usage rate form saves through the host route and prices a tagged group call', async (context) => {
  const realNow = Date.now
  const fixedNow = Date.parse('2026-12-14T02:15:00Z')
  Date.now = () => fixedNow
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-rate-form-'))
  let ctx
  context.after(async () => {
    Date.now = realNow
    if (ctx) await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['b1'], revision: 1,
    bots: { b1: { id: 'b1', sessionId: 's-b1', name: 'Chief', instructions: '', createdAt: 1 } },
    rooms: { r1: { id: 'r1', name: 'Fixture Group', named: true, members: ['b1'], admin: 'b1', mode: 'everyone', notice: '', sessions: { b1: 's-g1' }, log: [], createdAt: 2 } },
    agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, whaleStored: true,
  }))
  ctx = fakeContext()
  let route
  ctx.connection.fetch.register = options => { route = options; return () => {} }
  ctx.sessionController = { list: async () => ({ items: [] }), projections: async () => null, page: async () => ({ records: [], hasMore: false }) }
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  assert.ok(route)
  const fixtureView = {
    now: '2026-12-14 02', rows: [['2026-12-14 02', 0, 0, 0, 1, 0, 0, 0, 1]],
    owners: [{ key: 'b1', id: 'b1', kind: 'bot', name: 'Chief' }], kinds: ['chat'], groups: [],
    models: [{ key: 'deepseek/v4-flash', provider: 'deepseek', model: 'v4-flash', name: 'v4-flash', providerName: 'deepseek' }],
    rates: [], costRows: [], scanning: false,
  }
  globalThis.__dshI18nInitialState = Object.create(null)
  const pagePath = 'usage-rate-form-fixture:UsagePage:usage-rate-form-fixture'
  globalThis.__dshI18nInitialState[pagePath] = [fixtureView]
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.localStorage = dom.window.localStorage
  const locale = fakeLocale('en')
  const off = installLocale(locale)
  context.after(() => {
    off()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.localStorage
    delete globalThis.__dshI18nInitialState
  })
  const requests = []
  const actions = {
    usage: async () => fixtureView,
    usageRateSet: payload => {
      const request = call('usage-rate-set', payload)
      requests.push(request)
      return request.then(result => {
        if (!result.ok) throw new Error(result.error?.message ?? 'usage-rate-set failed')
        return result.value
      })
    },
  }
  const props = { roster: { byId: {}, roomsById: {} }, actions }
  let body = render(UsagePage, props, 'usage-rate-form-fixture', dom)
  const label = name => [...body.querySelectorAll('.bt-us-rate-form label')].find(item => item.textContent.startsWith(t(name)))
  assert.ok(body.querySelector('.bt-us-rate-form'), body.textContent.slice(0, 300))
  const mode = label('Rate mode').querySelector('select')
  mode.__handlers.onChange({ target: { value: 'scheduled' } })
  body = render(UsagePage, props, 'usage-rate-form-fixture', dom)
  const preset = [...body.querySelectorAll('button')].find(button => button.textContent === t('Fill DeepSeek API schedule (UTC)'))
  assert.ok(preset)
  preset.__handlers.onClick()
  body = render(UsagePage, props, 'usage-rate-form-fixture', dom)
  assert.equal(label('Rate mode').querySelector('select').getAttribute('value'), 'scheduled', 'the schedule shortcut must not toggle the selected mode')
  assert.equal(label('Billing time zone (IANA)').querySelector('input').getAttribute('value'), 'UTC')
  assert.equal(label('Weekly peak windows').querySelector('textarea').getAttribute('value').split('\n').length, 10)
  assert.equal(label('Peak input per 1M').querySelector('input').getAttribute('value'), '', 'the schedule shortcut must not fill prices')
  const fill = (name, value) => {
    const control = label(name).querySelector('input,textarea')
    assert.ok(control, name)
    control.__handlers.onChange({ target: { value } })
    body = render(UsagePage, props, 'usage-rate-form-fixture', dom)
  }
  fill('Currency code', 'USD')
  for (const [name, value] of [
    ['Off-peak input per 1M', '1'], ['Off-peak cache read per 1M', '2'], ['Off-peak cache write per 1M', '3'], ['Off-peak output per 1M', '4'],
    ['Peak input per 1M', '10'], ['Peak cache read per 1M', '20'], ['Peak cache write per 1M', '30'], ['Peak output per 1M', '40'],
  ]) fill(name, value)
  const form = body.querySelector('.bt-us-rate-form')
  form.__handlers.onSubmit({ preventDefault() {} })
  const saved = await requests.at(-1)
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  const rate = saved.value.find(item => item.provider === 'deepseek' && item.model === 'v4-flash')
  assert.equal(rate.mode, 'scheduled')
  assert.equal(rate.billingTimezone, 'UTC')
  assert.equal(rate.peakWindows.length, 10)
  assert.deepEqual(rate.offPeakDates, [])

  const messages = {}
  rt.tagUsage(messages, { sessionId: 's-g1', kind: 'turn' })
  const meter = ctx.listeners.get('llm/stream').at(-1)
  async function* modelStream() {
    yield { type: 'usage', usage: { inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 5 } }
  }
  const passedChunks = []
  for await (const chunk of meter({ messages, purpose: 'turn', provider: 'deepseek', model: 'v4-flash' }, () => modelStream())) passedChunks.push(chunk)
  assert.equal(passedChunks.length, 1)
  const result = await call('usage', { timeZone: 'UTC' })
  assert.equal(result.ok, true)
  const view = result.value
  const cost = view.costRows.find(row => view.models[row.model].provider === 'deepseek' && view.models[row.model].model === 'v4-flash')
  assert.ok(cost)
  assert.equal(cost.timeBasis, 'stream-start')
  assert.equal(cost.ratePeriod, ratePeriodAt(rate, fixedNow))
  const buckets = rateBuckets(rate, cost.ratePeriod)
  const expected = (10 * Number(buckets.input) + 2 * Number(buckets.cacheRead) + 3 * Number(buckets.cacheWrite) + 5 * Number(buckets.output)) / 1_000_000
  assert.equal(cost.amount, expected)
  assert.equal(view.groups[cost.group].id, 'r1')
  const byGroup = summarizeCosts(view, RANGES.find(range => range.id === '7d'), 'group')
  assert.equal(byGroup.find(entity => entity.key === 'r1')?.estimatedByCurrency.get('USD'), expected)
})
