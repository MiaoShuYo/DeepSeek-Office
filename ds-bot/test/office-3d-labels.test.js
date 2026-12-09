import assert from 'node:assert/strict'
import * as THREE from 'three'
import { test } from 'node:test'
import { DICTIONARY, installLocale } from '../src/client/i18n.js'
import { buildArchitecture, batchArchitecture } from '../src/client/office/architecture-3d.js'
import { createModelKit } from '../src/client/office/model-kit.js'
import { createOfficeWorld } from '../src/shared/office/world.js'

class FixtureCanvas {
  width = 0
  height = 0
  constructor(context) { this.context = context }
  getContext() { return this.context }
  toDataURL() { return 'data:image/png;base64,fixture' }
}

function canvasFactory(draws) {
  const context = new Proxy({
    fillText(value, x, y, maxWidth) { draws.push({ value, x, y, maxWidth, font: this.font }) },
  }, {
    get(target, key) { return key in target ? target[key] : () => {} },
    set(target, key, value) { target[key] = value; return true },
  })
  return new FixtureCanvas(context)
}

test('3D office signs and room titles draw in Chinese and refresh after batching and language switches', () => {
  const previousDocument = globalThis.document
  const previousCanvas = globalThis.HTMLCanvasElement
  const previousLocale = { active: 'en' }
  const drawings = []
  globalThis.document = { createElement(name) { assert.equal(name, 'canvas'); return canvasFactory(drawings) } }
  globalThis.HTMLCanvasElement = FixtureCanvas
  const locale = {
    register(_namespace, language, dictionary) { this.dictionary = language === 'zh' ? dictionary : null; return () => {} },
    bind() { return (key, params) => {
      const value = previousLocale.active === 'zh' ? this.dictionary?.[key] ?? key : key
      return params ? value.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match) : value
    } },
    getLocale() { return { active: previousLocale.active } },
  }
  const uninstallLocale = installLocale(locale)
  const kit = createModelKit()
  let architecture, releaseBatch
  try {
    previousLocale.active = 'zh'
    const world = createOfficeWorld(0, true, '3d-labels-fixture')
    world.furniture.push(
      { id: 'fixture-board', roomId: 'fixture', kind: 'meeting-board', x: 540, y: 80, width: 120, height: 24, direction: 'down' },
      { id: 'fixture-arcade', roomId: 'fixture', kind: 'arcade', x: 690, y: 80, width: 40, height: 35 },
    )
    world.rooms.push({ id: 'custom-room', kind: 'work', name: 'Atlas Group', x: 620, y: 700, width: 240, height: 260 })
    architecture = buildArchitecture(kit, new THREE.Scene(), world, {})

    const values = drawings.map(draw => draw.value)
    for (const value of ['接待处', '群组对话', '游玩', '露台花园', '迎宾工作室', 'Atlas Group']) {
      assert.ok(values.includes(value), `the rendered model should draw ${value}`)
    }
    for (const value of ['RECEPTION', 'GROUP CONVERSATION', 'PLAY', 'Terrace garden', 'Welcome studio', 'Screening room']) {
      assert.ok(!values.includes(value), `the Chinese model should not draw the English system label ${value}`)
    }
    assert.ok(drawings.filter(draw => /[\u3400-\u9fff]/.test(draw.value)).every(draw => draw.maxWidth === 484))
    assert.ok(drawings.filter(draw => /[\u3400-\u9fff]/.test(draw.value)).every(draw => draw.font.includes('Microsoft YaHei') && draw.font.includes('Noto Sans CJK SC')))

    releaseBatch = batchArchitecture(architecture.root)
    previousLocale.active = 'en'
    architecture.updateLocale()
    const englishValues = drawings.slice(values.length).map(draw => draw.value)
    for (const value of ['RECEPTION', 'GROUP CONVERSATION', 'PLAY', 'Terrace garden', 'Welcome studio', 'Atlas Group']) {
      assert.ok(englishValues.includes(value), `the English model should restore ${value}`)
    }
    assert.ok(drawings.at(-1).font.includes('Segoe UI'))

    const englishCount = drawings.length
    previousLocale.active = 'zh'
    architecture.updateLocale()
    const restoredValues = drawings.slice(englishCount).map(draw => draw.value)
    for (const value of ['接待处', '群组对话', '游玩', '露台花园', '迎宾工作室', 'Atlas Group']) {
      assert.ok(restoredValues.includes(value), `the Chinese model should restore ${value}`)
    }
  } finally {
    if (releaseBatch) releaseBatch()
    architecture?.dispose()
    kit.dispose()
    uninstallLocale()
    globalThis.document = previousDocument
    if (previousCanvas === undefined) delete globalThis.HTMLCanvasElement
    else globalThis.HTMLCanvasElement = previousCanvas
  }
  assert.ok(DICTIONARY.zh['RECEPTION'])
})
