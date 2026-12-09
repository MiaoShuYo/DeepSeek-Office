import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { DICTIONARY, dateLocale, hostText, installLocale, language, t } from '../src/client/i18n.js'

function fakeLocale(start = 'en') {
  let active = start
  const dicts = new Map()
  return {
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = (active === 'zh' ? dicts.get(`${ns}:zh`)?.[key] : undefined) ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active, locales: [{ id: 'zh' }, { id: 'en' }], revision: 0 }),
    setActive: locale => { active = locale },
  }
}

test('every literal the client translates has a Chinese entry', () => {
  const dir = new URL('../src/client/', import.meta.url)
  const root = fileURLToPath(dir)
  const missing = []
  const files = []
  const walk = folder => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'assets') walk(path)
      } else if (entry.isFile() && entry.name.endsWith('.js')) files.push(path)
    }
  }
  walk(root)
  for (const path of files) {
    const text = readFileSync(path, 'utf8')
    for (const match of text.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
      const key = match[2].replace(/\\'/g, "'").replace(/\\"/g, '"')
      if (!Object.hasOwn(DICTIONARY.zh, key)) missing.push(`${relative(root, path)}: ${key}`)
    }
  }
  assert.deepEqual(missing, [])
})

test('the plugin follows the active DSH locale and falls back to English', () => {
  assert.equal(language(), 'en')
  assert.equal(dateLocale(), 'en-US')
  assert.equal(t('Task board'), 'Task board')
  const locale = fakeLocale('zh')
  const off = installLocale(locale)
  try {
    assert.equal(language(), 'zh')
    assert.equal(dateLocale(), 'zh-CN')
    assert.equal(t('Task board'), '任务看板')
    assert.equal(t('Move {title} to', { title: 'Build API' }), '将 Build API 移动到')
    assert.equal(t('Something new'), 'Something new')
    assert.equal(hostText('A Bot named Writer already exists'), '已经有叫 Writer 的 Bot 了')
    locale.setActive('en')
    assert.equal(language(), 'en')
    assert.equal(dateLocale(), 'en-US')
    assert.equal(t('Task board'), 'Task board')
    assert.equal(t('Move {title} to', { title: 'Build API' }), 'Move Build API to')
    assert.equal(hostText('A Bot named Writer already exists'), 'A Bot named Writer already exists')
    locale.setActive('zh')
    assert.equal(t('Task board'), '任务看板')
  } finally {
    off()
  }
  assert.equal(language(), 'en')
  assert.equal(t('Task board'), 'Task board')
})

test('the earlier and newer interface paths both have Chinese copy', () => {
  for (const key of [
    'New chat', 'Create group chat', 'Visit office', 'Start a meeting?', 'Settings', 'Usage',
    'Configure estimate rates', 'Currency code', 'Task board', 'Input list', 'Move {title} to',
    'Analysis', 'Backlog', 'In progress', 'Testing', 'Ready to release', 'Done',
    'Add task', 'Name', 'Comma separated', 'Your local time shapes the office light',
    'Meeting conversation', 'Group display', 'Conversation destination',
    'Rooms on this floor', 'Floor map', 'Arrow: you · Green: teammate · Amber: waiting · Outline: camera',
  ]) assert.ok(Object.hasOwn(DICTIONARY.zh, key), `missing Chinese copy for ${key}`)
})

test('Chinese translations preserve every interpolation placeholder', () => {
  const placeholders = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
  for (const [key, value] of Object.entries(DICTIONARY.zh)) {
    assert.deepEqual(placeholders(value), placeholders(key), `placeholder mismatch in ${key}`)
  }
})

test('missing locale service retains English as the safe default', () => {
  assert.equal(language(), 'en')
  assert.equal(t('Message {name}', { name: 'Chief' }), 'Message Chief')
  assert.equal(hostText('Something new'), 'Something new')
})
