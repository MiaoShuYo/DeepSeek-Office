import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { foldCalls } from '../src/host/usage.js'
import { fakeContext } from './fake-ctx.js'

const header = (provider, model) => ({ type: 'request/header', data: { header: { config: { provider, model } }, reason: 'change' } })
const message = (turn, step, usage, time = 0) => ({ type: 'assistant/message', time, data: { turn, step, message: { role: 'assistant', content: [] }, stream: [], usage } })
const streamed = (type, turn, step, usage, time = 0) => ({ type, time, data: { turn, step, stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }] } })
const usage = (inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
const tokens = row => [row.model, row.input, row.cacheRead, row.output]

test('each billed attempt is one row, on the model its request named', () => {
  const { rows, state } = foldCalls([
    header('deepseek', 'v4-flash'),
    // A failed attempt, then its retry: two billed attempts in one step.
    streamed('assistant/attempt', 1, 0, usage(10, 0)),
    { type: 'llm/retry-started', data: { turn: 1, step: 0 } },
    message(1, 0, usage(20, 3, 5)),
    // A later sample of the same attempt replaces the earlier one.
    streamed('assistant/message', 1, 1, usage(30, 1)),
    message(1, 1, usage(30, 4, 2)),
    header('deepseek', 'v4-pro'),
    streamed('assistant/message', 2, 0, usage(7, 7)),
    // No usage reported: nothing billed to count.
    message(2, 1, undefined),
  ])
  assert.deepEqual(rows.map(tokens), [['v4-flash', 10, 0, 0], ['v4-flash', 20, 5, 3], ['v4-flash', 30, 2, 4], ['v4-pro', 7, 0, 7]])
  assert.deepEqual(state, { provider: 'deepseek', model: 'v4-pro', retry: { turn: 1, step: 0, count: 1 } })
})

test('a fold goes on from where the last read stopped', () => {
  const first = foldCalls([header('p', 'm'), streamed('assistant/attempt', 3, 2, usage(1, 0)), { type: 'llm/retry-started', data: { turn: 3, step: 2 } }])
  const { rows } = foldCalls([message(3, 2, usage(2, 2))], first.state)
  assert.deepEqual(rows.map(row => [row.key, ...tokens(row)]), [['3:2:1', 'm', 2, 0, 2]])
})

test('a fork does not count the calls it inherited from its parent', () => {
  const { rows, reset } = foldCalls([header('p', 'm'), message(1, 0, usage(100, 100)), { type: 'session/end-seed', data: { inherited: true } }, message(2, 0, usage(1, 1))])
  assert.equal(reset, true)
  assert.deepEqual(rows.map(tokens), [['m', 1, 0, 1]])
})

const HOUR = 3_600_000
const LONG_AGO = 1_000

function start(home, { listedExtra, logsExtra, subagentsExtra } = {}) {
  const fresh = home === undefined
  home ??= mkdtempSync(join(tmpdir(), 'ds-bot-usage-'))
  if (fresh) writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', segments: [{ sessionId: 'b1', endedAt: LONG_AGO }], name: 'Chief', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'b2', name: 'Writer', instructions: '', createdAt: 2 },
    },
    rooms: { r1: { id: 'r1', name: '研发群', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', notice: '', sessions: { b1: 's-g1' }, log: [], createdAt: 3 } },
    agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['s-a1'], createdAt: 4 } },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    whaleStored: true,
  }))
  const logs = {
    'b1': [header('deepseek', 'v4-flash'), message(1, 0, usage(100, 10, 50), 0)],
    's-b1': [header('deepseek', 'v4-flash'), message(1, 0, usage(200, 20), HOUR)],
    's-g1': [header('deepseek', 'v4-pro'), message(1, 0, usage(300, 30), HOUR)],
    's-sub': [header('deepseek', 'v4-flash'), message(1, 0, usage(5, 5), HOUR)],
    's-x': [header('kimi', 'k3'), message(1, 0, usage(40, 4), 2 * HOUR)],
    's-a1': [header('deepseek', 'v4-flash'), message(1, 0, usage(70, 7), HOUR)],
    ...logsExtra,
  }
  for (const log of Object.values(logs)) log.forEach((event, seq) => { event.seq = seq })
  // Child Session → the parent its header names, as DSH checks a page address.
  const subagents = { 's-sub': 's-b1', ...subagentsExtra }
  const pages = []
  const warnings = []
  const ctx = fakeContext()
  ctx.logger.warn = (template, ...args) => warnings.push([template, ...args])
  ctx.sessionController = {
    list: async () => ({ items: [
      { sessionId: 's-x', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
      { sessionId: 's-sub', parentSessionId: 's-b1', origin: 'subagent', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
      { sessionId: 's-empty', blank: true },
      ...(listedExtra ?? []),
    ] }),
    projections: async ({ sessionId }) => (logs[sessionId] ? { asOfSeq: logs[sessionId].length - 1, values: {} } : null),
    page: async ({ address, throughSeq, beforeSeq }) => {
      const sessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
      if (address.kind === 'session' && sessionId in subagents) throw new Error('subagent Sessions require their durable parent address')
      if (address.kind === 'subagent' && subagents[sessionId] !== address.parentSessionId) throw new Error('subagent does not belong to the supplied parent')
      if (logs[sessionId] === undefined) throw new Error(`no log for ${sessionId}`)
      pages.push(sessionId)
      const events = logs[sessionId].filter(event => event.seq <= throughSeq && (beforeSeq === undefined || event.seq < beforeSeq))
      return { records: events.map(event => ({ event })), hasMore: false }
    },
  }
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  apply(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const meter = ctx.listeners.get('llm/stream').at(-1)
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, ctx, home, meter, pages, stop, warnings }
}

// Total tokens per owner name and use.
const totals = (view) => {
  const sums = {}
  for (const [, owner, , kind, input, cacheRead, cacheWrite, output] of view.rows) {
    const name = view.owners[owner].name ?? view.owners[owner].key
    const key = `${name}/${view.kinds[kind]}`
    sums[key] = (sums[key] ?? 0) + input + cacheRead + cacheWrite + output
  }
  return sums
}

async function drain(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('the usage view counts every Session under its owner, by hour in the asked time zone', async (t) => {
  const { call, meter, pages, stop } = start()
  t.after(stop)
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  // Chief: both parts of its own chat and its subagent; its group Session counts as group use.
  // The DSH Agent's Sessions count beside the Bots, not with the other sessions.
  assert.deepEqual(totals(view), { 'Chief/chat': 160 + 220 + 10, 'Chief/group': 330, 'DSH Agent/chat': 77, 'other/chat': 44 })
  assert.deepEqual(view.rows.map(row => row[0]), ['1970-01-01 08', '1970-01-01 09', '1970-01-01 09', '1970-01-01 09', '1970-01-01 10'])
  assert.deepEqual(view.models.map(model => model.key).sort(), ['deepseek/v4-flash', 'deepseek/v4-pro', 'kimi/k3'])
  assert.equal(view.scanning, false)
  assert.ok(!pages.includes('s-empty'))

  // A Session's own requests are in its log, so the meter lets them through untouched.
  const passed = (async function* () { yield { type: 'usage', usage: usage(1, 1) } })()
  assert.equal(meter({ sessionId: 's-b1', messages: [] }, () => passed), passed)
  // A checkpoint is outside every log: the meter counts it, once.
  const chunk = { type: 'usage', usage: usage(1000, 100) }
  const chunks = await drain(meter({ sessionId: 's-b1', purpose: 'compaction', provider: 'deepseek', model: 'v4-flash', messages: [] }, async function* () { yield chunk }))
  assert.deepEqual(chunks, [chunk])
  await drain(meter({ sessionId: 's-b1', purpose: 'compaction', provider: 'deepseek', model: 'v4-flash', messages: [] }, async function* () { yield chunk }))
  const again = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(again)['Chief/compaction'], 1100)
})

test('a call made in a group chat stays group use after the room is gone', async (t) => {
  const first = start()
  const { home } = first
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const before = (await first.call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(before)['Chief/group'], 330)
  await first.ctx.dispose()

  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  state.rooms = {}
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))

  const second = start(home)
  const after = (await second.call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(after)['Chief/group'], 330)
  await second.ctx.dispose()
})

test('a plain chat journals its owner before the first scan, so a deleted Bot keeps its name', async (t) => {
  const first = start()
  const { home } = first
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  // Writer talks once, Usage is never opened: the meter lets the request
  // through, but the Session's owner lands in the ledger on its own.
  const passed = (async function* () { yield { type: 'text', text: 'hi' } })()
  assert.equal(first.meter({ sessionId: 'b2', messages: [] }, () => passed), passed)
  // The ledger opens behind the meter; give it a moment before the shutdown.
  await new Promise(resolve => setTimeout(resolve, 300))
  await first.ctx.dispose()

  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  delete state.bots.b2
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))

  // Writer's old Session is still listed (archived, not deleted), so the scan
  // reads its log and the journaled owner attributes it to the deleted Bot.
  const second = start(home, {
    listedExtra: [{ sessionId: 'b2', projections: { kind: 'cached', asOfSeq: 1, values: {} } }],
    logsExtra: { b2: [header('deepseek', 'v4-flash'), message(1, 0, usage(50, 5), HOUR)] },
  })
  const view = (await second.call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['Writer/chat'], 55)
  await second.ctx.dispose()
})

test('a subagent Session is read through its parent, even a parent that is gone; one that cannot be read warns once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10 * HOUR })
  const { call, pages, stop, warnings } = start(undefined, {
    listedExtra: [
      { sessionId: 's-orphan', parentSessionId: 's-gone', origin: 'subagent', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
      { sessionId: 's-lost', origin: 'subagent', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
      { sessionId: 's-broken', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
    ],
    logsExtra: {
      's-orphan': [header('deepseek', 'v4-flash'), message(1, 0, usage(8, 1), HOUR)],
      's-lost': [header('deepseek', 'v4-flash'), message(1, 0, usage(9, 9), HOUR)],
    },
    subagentsExtra: { 's-orphan': 's-gone', 's-lost': 's-gone' },
  })
  t.after(stop)
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['Chief/chat'], 160 + 220 + 10)
  assert.equal(totals(view)['other/chat'], 44 + 9)
  // No parent on record: it cannot be addressed, so it is not asked for.
  assert.ok(!pages.includes('s-lost'))
  const unread = () => warnings
    .map(([template, ...args]) => template === '%s' ? args[0] : template)
    .filter(line => line.includes('usage could not read'))
    .map(line => line.match(/usage could not read (\S+):/)?.[1])
  assert.deepEqual(unread(), ['s-broken'])

  t.mock.timers.tick(60_000)
  await call('usage', { timeZone: 'Asia/Shanghai' })
  assert.equal(pages.filter(sessionId => sessionId === 's-orphan').length, 1)
  assert.deepEqual(unread(), ['s-broken'])
})

test('the usage route snapshots exact provider and model rates without inventing historical costs', async (t) => {
  const logsExtra = { 's-g1': [
    header('vendor-one', 'shared-model'), message(1, 0, usage(10, 5, 2, 3), Date.now() + 100),
    header('vendor-two', 'shared-model'), message(2, 0, usage(10, 5, 2, 3), Date.now() + 200),
    header('vendor-zero', 'shared-model'), message(3, 0, usage(1, 1, 1, 1), Date.now() + 300),
    header('vendor-missing', 'shared-model'), message(4, 0, usage(4, 3, 2, 1), Date.now() + 400),
  ] }
  const first = start(undefined, { logsExtra })
  t.after(() => rmSync(first.home, { recursive: true, force: true, maxRetries: 5 }))
  const rates = [
    { provider: 'vendor-one', model: 'shared-model', currency: 'USD', input: '1', cacheRead: '2', cacheWrite: '3', output: '4' },
    { provider: 'vendor-two', model: 'shared-model', currency: 'EUR', input: '10', cacheRead: '20', cacheWrite: '30', output: '40' },
    { provider: 'vendor-zero', model: 'shared-model', currency: 'JPY', input: '0', cacheRead: '0', cacheWrite: '0', output: '0' },
  ]
  for (const rate of rates) assert.equal((await first.call('usage-rate-set', rate)).ok, true)
  const view = (await first.call('usage', { timeZone: 'UTC' })).value
  const find = provider => view.costRows.find(row => view.models[row.model].provider === provider && view.models[row.model].model === 'shared-model')
  const usd = find('vendor-one')
  const eur = find('vendor-two')
  const zero = find('vendor-zero')
  const unpriced = find('vendor-missing')
  assert.equal(usd.status, 'estimated')
  assert.equal(usd.currency, 'USD')
  assert.equal(usd.rateId > 0, true)
  assert.equal(usd.amount, 0.000043)
  assert.deepEqual([usd.input, usd.cacheRead, usd.cacheWrite, usd.output], [10, 2, 3, 5])
  assert.equal(eur.status, 'estimated')
  assert.equal(eur.currency, 'EUR')
  assert.equal(eur.amount, 0.00043)
  assert.equal(zero.status, 'estimated')
  assert.equal(zero.currency, 'JPY')
  assert.equal(zero.amount, 0)
  assert.equal(unpriced.status, 'unpriced')
  assert.equal(unpriced.currency, null)
  assert.equal(unpriced.amount, null)
  assert.equal(unpriced.input + unpriced.cacheRead + unpriced.cacheWrite + unpriced.output, 10)
  assert.equal(view.groups.some(group => group.id === 'r1'), true)
  // Existing calls occurred before any configured rate; they remain visible without a zero-cost claim.
  assert.equal(view.costRows.some(row => row.status === 'unpriced' && row.calls > 0), true)

  await first.ctx.dispose()
  const second = start(first.home, { logsExtra })
  const restored = (await second.call('usage', { timeZone: 'UTC' })).value
  const restoredUsd = restored.costRows.find(row => restored.models[row.model].provider === 'vendor-one' && restored.models[row.model].model === 'shared-model')
  assert.deepEqual([restoredUsd.status, restoredUsd.currency, restoredUsd.amount, restoredUsd.rateId], [usd.status, usd.currency, usd.amount, usd.rateId])
  await second.ctx.dispose()
})

test('scheduled route rates freeze period and time basis per logged call across quarter-hour aggregation', async (t) => {
  const realNow = Date.now
  let now = Date.parse('2026-12-07T01:00:00Z')
  Date.now = () => now
  t.after(() => { Date.now = realNow })
  const logged = [
    header('vendor-one', 'shared-model'),
    message(11, 0, usage(10, 5, 2, 3), Date.parse('2026-12-07T01:09:00Z')),
    message(12, 0, usage(10, 5, 2, 3), Date.parse('2026-12-07T01:11:00Z')),
  ]
  const logsExtra = { 's-g1': logged }
  const first = start(undefined, { logsExtra })
  let second
  t.after(async () => {
    await first.ctx.dispose()
    if (second) await second.ctx.dispose()
    rmSync(first.home, { recursive: true, force: true, maxRetries: 5 })
  })
  const schedule = {
    provider: 'vendor-one', model: 'shared-model', currency: 'USD', mode: 'scheduled',
    billingTimezone: 'UTC', peakWindows: ['Mon 01:00-01:10'], offPeakDates: [],
    input: '1', cacheRead: '2', cacheWrite: '3', output: '4',
    peakInput: '10', peakCacheRead: '20', peakCacheWrite: '30', peakOutput: '40',
  }
  assert.equal((await first.call('usage-rate-set', schedule)).ok, true)
  let view = (await first.call('usage', { timeZone: 'UTC' })).value
  let rows = view.costRows.filter(row => view.models[row.model].provider === 'vendor-one')
  assert.deepEqual(rows.map(row => [row.ratePeriod, row.timeBasis, row.calls, row.amount]).sort(), [
    ['offpeak', 'settlement-event', 1, 0.000043],
    ['peak', 'settlement-event', 1, 0.00043],
  ])
  const original = rows.map(({ rateId, ratePeriod, amount, calls }) => ({ rateId, ratePeriod, amount, calls }))
  assert.equal(original[0].rateId, original[1].rateId)

  now = Date.parse('2026-12-07T01:15:00Z')
  assert.equal((await first.call('usage-rate-set', {
    ...schedule, input: '3', cacheRead: '4', cacheWrite: '5', output: '6',
    peakInput: '30', peakCacheRead: '40', peakCacheWrite: '50', peakOutput: '60',
  })).ok, true)
  logged.push(Object.assign(message(13, 0, usage(10, 5, 2, 3), Date.parse('2026-12-07T01:16:00Z')), { seq: 3 }))
  view = (await first.call('usage', { timeZone: 'UTC' })).value
  rows = view.costRows.filter(row => view.models[row.model].provider === 'vendor-one')
  const oldRows = rows.filter(row => row.calls === 1 && row.rateId === original[0].rateId)
  assert.deepEqual(oldRows.map(row => [row.ratePeriod, row.amount]).sort(), [['offpeak', 0.000043], ['peak', 0.00043]])
  const newRow = rows.find(row => row.rateId !== original[0].rateId)
  assert.deepEqual(newRow && [newRow.ratePeriod, newRow.timeBasis, newRow.amount], ['offpeak', 'settlement-event', 0.000083])

  await first.ctx.dispose()
  second = start(first.home, { logsExtra })
  view = (await second.call('usage', { timeZone: 'UTC' })).value
  rows = view.costRows.filter(row => view.models[row.model].provider === 'vendor-one')
  assert.deepEqual(rows.map(row => [row.rateId, row.ratePeriod, row.timeBasis, row.calls, row.amount]).sort((a, b) => a[0] - b[0] || String(a[1]).localeCompare(String(b[1]))), [
    [original[0].rateId, 'offpeak', 'settlement-event', 1, 0.000043],
    [original[0].rateId, 'peak', 'settlement-event', 1, 0.00043],
    [newRow.rateId, 'offpeak', 'settlement-event', 1, 0.000083],
  ])
  await second.ctx.dispose()
})

test('invalid estimate rates are rejected by the write endpoint', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  for (const rate of [
    { provider: 'p', model: 'm', currency: 'US', input: '0', cacheRead: '0', cacheWrite: '0', output: '0' },
    { provider: 'p', model: 'm', currency: 'FOO', input: '0', cacheRead: '0', cacheWrite: '0', output: '0' },
    { provider: 'p', model: 'm', currency: 'USD', input: '-1', cacheRead: '0', cacheWrite: '0', output: '0' },
    { provider: 'p', model: 'm', currency: 'USD', input: '1.123456789', cacheRead: '0', cacheWrite: '0', output: '0' },
  ]) assert.equal((await call('usage-rate-set', rate)).ok, false)
})

test('the v3 usage ledger keeps legacy rate snapshots while adding scheduled fields', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-v3-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['legacy-bot'], revision: 1,
    bots: { 'legacy-bot': { id: 'legacy-bot', sessionId: 'legacy-session', name: 'Legacy', instructions: '', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, whaleStored: true,
  }))
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  db.exec(`PRAGMA user_version = 3;
    CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, live INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, rate_id INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX calls_session ON calls (session);
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, fold TEXT NOT NULL, sealed INTEGER NOT NULL);
    CREATE TABLE owners (session TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE kinds (session TEXT PRIMARY KEY, kind TEXT NOT NULL);
    CREATE TABLE session_groups (session TEXT PRIMARY KEY, group_id TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE rate_versions (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, currency TEXT NOT NULL, input TEXT NOT NULL, cache_read TEXT NOT NULL, cache_write TEXT NOT NULL, output TEXT NOT NULL, effective_from INTEGER NOT NULL, enabled INTEGER NOT NULL);
    CREATE INDEX rate_versions_route ON rate_versions (provider, model, effective_from);`)
  db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('legacy-call', 'legacy-session', Date.now(), 'legacy-vendor', 'legacy-model', 'turn', 1, 100, 10, 20, 50, 7)
  db.prepare('INSERT INTO owners VALUES (?, ?, ?)').run('legacy-session', 'legacy-bot', 'Legacy')
  db.prepare('INSERT INTO kinds VALUES (?, ?)').run('legacy-session', 'chat')
  db.prepare('INSERT INTO rate_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(7, 'legacy-vendor', 'legacy-model', 'USD', '1', '2', '3', '4', 0, 1)
  db.close()

  const { call, ctx } = start(home)
  const view = (await call('usage', { timeZone: 'UTC' })).value
  const row = view.costRows.find(item => view.models[item.model].provider === 'legacy-vendor')
  assert.deepEqual(row && [row.status, row.currency, row.ratePeriod, row.timeBasis, row.amount], ['estimated', 'USD', 'fixed', 'record-time', 0.00038])
  await ctx.dispose()

  const migrated = new DatabaseSync(join(home, 'usage.sqlite'))
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 4)
  assert.equal(migrated.prepare('SELECT rate_id AS rateId, rate_period AS period, time_basis AS timeBasis FROM calls WHERE key = ?').get('legacy-call').rateId, 7)
  const migratedCall = migrated.prepare('SELECT rate_period AS period, time_basis AS timeBasis FROM calls WHERE key = ?').get('legacy-call')
  assert.equal(migratedCall.period, 'fixed')
  assert.equal(migratedCall.timeBasis, 'record-time')
  const migratedRate = migrated.prepare('SELECT mode, peak_input AS peakInput, billing_timezone AS billingTimezone FROM rate_versions WHERE id = ?').get(7)
  assert.equal(migratedRate.mode, 'fixed')
  assert.equal(migratedRate.peakInput, '0')
  assert.equal(migratedRate.billingTimezone, '')
  migrated.close()
})

test('the v2 usage ledger migrates without dropping calls or their token buckets', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-v2-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['legacy-bot'], revision: 1,
    bots: { 'legacy-bot': { id: 'legacy-bot', sessionId: 'legacy-session', name: 'Legacy', instructions: '', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, whaleStored: true,
  }))
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  db.exec(`PRAGMA user_version = 2;
    CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, live INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL);
    CREATE INDEX calls_session ON calls (session);
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, fold TEXT NOT NULL, sealed INTEGER NOT NULL);
    CREATE TABLE owners (session TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE kinds (session TEXT PRIMARY KEY, kind TEXT NOT NULL);`)
  db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('legacy-call', 'legacy-session', Date.now(), 'old-vendor', 'old-model', 'turn', 1, 17, 11, 13, 19)
  db.prepare('INSERT INTO owners VALUES (?, ?, ?)').run('legacy-session', 'legacy-bot', 'Legacy')
  db.close()

  const { call, ctx } = start(home)
  const view = (await call('usage', { timeZone: 'UTC' })).value
  const row = view.costRows.find(item => view.owners[item.owner].key === 'legacy-bot')
  assert.deepEqual(row && [row.input, row.cacheRead, row.cacheWrite, row.output, row.status], [17, 11, 13, 19, 'unpriced'])
  await ctx.dispose()
  const migrated = new DatabaseSync(join(home, 'usage.sqlite'))
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 4)
  assert.equal(migrated.prepare('SELECT COUNT(*) AS count FROM calls WHERE key = ?').get('legacy-call').count, 1)
  assert.equal(migrated.prepare('SELECT rate_id AS rateId FROM calls WHERE key = ?').get('legacy-call').rateId, 0)
  assert.equal(migrated.prepare('SELECT rate_period AS period, time_basis AS timeBasis FROM calls WHERE key = ?').get('legacy-call').period, 'unpriced')
  migrated.close()
})
