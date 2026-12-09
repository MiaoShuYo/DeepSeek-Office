import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { test } from 'node:test'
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
export const useEffect = () => { globalThis.__dshI18nRenderContext.cursor++ }
export const useLayoutEffect = useEffect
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
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react') return { url: reactUrl, shortCircuit: true }
    if (specifier === 'react-dom') return { url: reactDomUrl, shortCircuit: true }
    if (context.parentURL?.endsWith('/src/client/office/conversation.js') && ['./novel.js', './novel-portrait.js'].includes(specifier)) return { url: officeStubUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const [{ TaskBoard }, { UsagePage }, { MeetingPrompt, OfficeChatPanel }] = await Promise.all([
  import('../src/client/task-board.js'),
  import('../src/client/usage-page.js'),
  import('../src/client/office/conversation.js'),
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
    globalThis.__dshI18nRenderContext = { cursor: 0, instance, path: componentPath }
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
  const root = renderNode({ $$typeof: elementTag, type: component, props }, path, dom.window.document)
  dom.window.document.body.replaceChildren(root)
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
    assert.ok(body.textContent.includes('Build API'))
    assert.equal(body.querySelector('select[aria-label]')?.getAttribute('aria-label'), t('Move {title} to', { title: 'Build API' }))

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

    locale.setActive('en')
    body = render(TaskBoard, boardProps, 'board', dom)
    assert.equal(body.querySelector('[role="dialog"][aria-label]')?.getAttribute('aria-label'), 'Task board')
    assert.ok(body.textContent.includes('Input list'))
    assert.equal(body.querySelector('input[placeholder]')?.getAttribute('placeholder'), 'Name')
  } finally {
    off()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.localStorage
    delete globalThis.__dshI18nInitialState
  }
})
