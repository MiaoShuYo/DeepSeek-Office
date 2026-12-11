// Usage ledger: the tokens each model call in this DSH spent, for the Usage page.
//
// A call that a Session logs (one assistant settlement per attempt) is read from that
// log, so calls made before this ledger existed count too. A call outside every log (a
// checkpoint, a handoff note, the steward, an image reading, DSH titles and compaction)
// is metered while it streams, from the time DS Bot runs. Rows go to usage.sqlite; like
// the chat index it is derived from the logs, and deleting it loses only the metered
// calls and the names of deleted Bots.
//
// A call belongs to a Bot (its own chat, its group Sessions, their earlier parts, and
// any Session forked or spawned under them), to a group chat's own Session, or to the
// rest of DSH ("other").
import { randomUUID } from 'node:crypto'
import { mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeSchedule, rateBuckets, ratePeriodAt } from './usage-rates.js'

const LEDGER_VERSION = 4
const PAGE_MESSAGES = 400
const PAGE_TIMEOUT_MS = 20_000
const SCAN_TIMEOUT_MS = 180_000
const SCAN_PARALLEL = 4
// A view waits this long for a scan, then answers with what it has.
const VIEW_WAIT_MS = 6_000
const RESCAN_AFTER_MS = 5_000
// An ended part still gets a few events (a title, a late reply) just after it ends.
const SEAL_AFTER_MS = 60_000
// Calls are summed per quarter hour, which every time zone offset divides.
const SLOT_MS = 15 * 60_000

const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0)

function usageChunk(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

const tokensOf = usage => ({
  input: count(usage.inputTokens),
  cacheRead: count(usage.cacheReadTokens),
  cacheWrite: count(usage.cacheWriteTokens),
  output: count(usage.outputTokens),
})

// Folds Session events, oldest first, into one row per billed attempt, as DSH's own
// tokenUsage projection counts them: a later sample of one attempt replaces the earlier
// one, and `llm/retry-started` begins a new attempt. The model is the one the latest
// request header named. A fork's events up to its inherited cut are the parent's, so
// the cut drops the rows before it (`reset`).
export function foldCalls(events, from = {}) {
  const state = { provider: from.provider ?? '', model: from.model ?? '', retry: from.retry ?? null }
  const rows = new Map()
  let reset = false
  for (const event of events) {
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'request/header': {
        const config = data.header?.config
        if (config?.provider && config?.model) Object.assign(state, { provider: config.provider, model: config.model })
        break
      }
      case 'request/context':
        if (data.provider && data.model) Object.assign(state, { provider: data.provider, model: data.model })
        break
      case 'llm/retry-started':
        state.retry = state.retry?.turn === data.turn && state.retry.step === data.step
          ? { ...state.retry, count: state.retry.count + 1 }
          : { turn: data.turn, step: data.step, count: 1 }
        break
      case 'session/end-seed':
        if (data.inherited === true) {
          rows.clear()
          reset = true
        }
        break
      case 'assistant/message':
      case 'assistant/attempt': {
        const usage = (event.type === 'assistant/message' ? data.usage : undefined) ?? usageChunk(data.stream)
        if (usage === undefined || usage === null) break
        const attempt = state.retry?.turn === data.turn && state.retry.step === data.step ? state.retry.count : 0
        const key = `${data.turn}:${data.step}:${attempt}`
        rows.set(key, { key, time: Number.isFinite(event.time) ? event.time : 0, provider: state.provider, model: state.model, ...tokensOf(usage) })
        break
      }
      default:
        break
    }
  }
  return { rows: [...rows.values()], state, reset }
}

// One aggregate per Session, model, use, and quarter hour.
function addTo(groups, row) {
  const slot = Math.floor(row.time / SLOT_MS)
  const rateId = row.rateId ?? 0
  const ratePeriod = row.ratePeriod ?? (rateId > 0 ? 'fixed' : 'unpriced')
  const timeBasis = row.timeBasis ?? (row.live ? 'record-time' : 'settlement-event')
  const id = [row.session, row.provider, row.model, row.kind, rateId, ratePeriod, timeBasis, slot].join('\n')
  const group = groups.get(id) ?? { session: row.session, provider: row.provider, model: row.model, kind: row.kind, rateId, ratePeriod, timeBasis, slot, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
  group.input += row.input
  group.cacheRead += row.cacheRead
  group.cacheWrite += row.cacheWrite
  group.output += row.output
  group.calls += row.calls ?? 1
  groups.set(id, group)
}

const sameRate = (a, b) => a !== undefined && a.enabled === b.enabled && a.currency === b.currency
  && a.input === b.input && a.cacheRead === b.cacheRead && a.cacheWrite === b.cacheWrite && a.output === b.output
  && a.mode === b.mode && a.billingTimezone === b.billingTimezone
  && JSON.stringify(a.peakWindows ?? []) === JSON.stringify(b.peakWindows ?? [])
  && JSON.stringify(a.offPeakDates ?? []) === JSON.stringify(b.offPeakDates ?? [])
  && a.peakInput === b.peakInput && a.peakCacheRead === b.peakCacheRead && a.peakCacheWrite === b.peakCacheWrite && a.peakOutput === b.peakOutput

function latestRate(rows, provider, model, at = Infinity) {
  let latest
  for (const row of rows) {
    if (row.provider !== provider || row.model !== model || row.effectiveFrom > at) continue
    if (latest === undefined || row.effectiveFrom > latest.effectiveFrom || (row.effectiveFrom === latest.effectiveFrom && row.id > latest.id)) latest = row
  }
  return latest
}

function currentRates(rows) {
  const latest = new Map()
  for (const row of rows) {
    const key = `${row.provider}\n${row.model}`
    const before = latest.get(key)
    if (before === undefined || row.effectiveFrom > before.effectiveFrom || (row.effectiveFrom === before.effectiveFrom && row.id > before.id)) latest.set(key, row)
  }
  return [...latest.values()].filter(row => row.enabled).sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model))
}

function memoryLedger() {
  const calls = new Map()
  const marks = new Map()
  const owners = new Map()
  const kinds = new Map()
  const groupsBySession = new Map()
  const rateRows = []
  return {
    mark: session => marks.get(session),
    commit(session, { rows, reset, mark }) {
      if (reset) for (const [key, row] of calls) if (row.session === session && !row.live) calls.delete(key)
      for (const row of rows) calls.set(row.key, row)
      marks.set(session, mark)
    },
    add: row => calls.set(row.key, { ...row, live: true }),
    owners: () => new Map(owners),
    setOwner: (session, owner) => owners.set(session, owner),
    kinds: () => new Map(kinds),
    setKind: (session, kind) => kinds.set(session, kind),
    sessionGroups: () => new Map(groupsBySession),
    setGroup: (session, group) => groupsBySession.set(session, group),
    rateAt(provider, model, at) {
      const row = latestRate(rateRows, provider, model, at)
      return row?.enabled ? row : undefined
    },
    rate: id => rateRows.find(row => row.id === id),
    rates: () => currentRates(rateRows),
    setRate(rate, at) {
      const previous = latestRate(rateRows, rate.provider, rate.model)
      if (sameRate(previous, rate)) return previous
      const row = { ...rate, id: (rateRows.at(-1)?.id ?? 0) + 1, effectiveFrom: Math.max(at, (previous?.effectiveFrom ?? -1) + 1) }
      rateRows.push(row)
      return row
    },
    groups() {
      const groups = new Map()
      for (const row of calls.values()) addTo(groups, row)
      return [...groups.values()].map(row => ({ ...row, ...groupsBySession.get(row.session) }))
    },
    close() {},
  }
}

function sqliteLedger(DatabaseSync, path) {
  const db = new DatabaseSync(path)
  try {
    // Desktop and Web may share one DSH home; the other writer holds the lock
    // briefly, and the timeout must be armed before the WAL pragma can block.
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = WAL')
    let version = db.prepare('PRAGMA user_version').get().user_version
    if (version === 2) {
      db.exec(`BEGIN;
        ALTER TABLE calls ADD COLUMN rate_id INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE session_groups (session TEXT PRIMARY KEY, group_id TEXT NOT NULL, name TEXT NOT NULL);
        CREATE TABLE rate_versions (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, currency TEXT NOT NULL, input TEXT NOT NULL, cache_read TEXT NOT NULL, cache_write TEXT NOT NULL, output TEXT NOT NULL, effective_from INTEGER NOT NULL, enabled INTEGER NOT NULL);
        CREATE INDEX rate_versions_route ON rate_versions (provider, model, effective_from);
        PRAGMA user_version = 3;
        COMMIT;`)
      version = 3
    }
    if (version === 3) {
      db.exec(`BEGIN;
        ALTER TABLE calls ADD COLUMN rate_period TEXT NOT NULL DEFAULT 'fixed';
        ALTER TABLE calls ADD COLUMN time_basis TEXT NOT NULL DEFAULT 'settlement-event';
        UPDATE calls SET rate_period = CASE WHEN rate_id > 0 THEN 'fixed' ELSE 'unpriced' END,
          time_basis = CASE WHEN live = 1 THEN 'record-time' ELSE 'settlement-event' END;
        ALTER TABLE rate_versions ADD COLUMN mode TEXT NOT NULL DEFAULT 'fixed';
        ALTER TABLE rate_versions ADD COLUMN billing_timezone TEXT NOT NULL DEFAULT '';
        ALTER TABLE rate_versions ADD COLUMN peak_windows TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE rate_versions ADD COLUMN off_peak_dates TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE rate_versions ADD COLUMN peak_input TEXT NOT NULL DEFAULT '0';
        ALTER TABLE rate_versions ADD COLUMN peak_cache_read TEXT NOT NULL DEFAULT '0';
        ALTER TABLE rate_versions ADD COLUMN peak_cache_write TEXT NOT NULL DEFAULT '0';
        ALTER TABLE rate_versions ADD COLUMN peak_output TEXT NOT NULL DEFAULT '0';
        PRAGMA user_version = 4;
        COMMIT;`)
      version = 4
    } else if (version === 0) {
      db.exec(`
        BEGIN;
        CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, live INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, rate_id INTEGER NOT NULL DEFAULT 0, rate_period TEXT NOT NULL DEFAULT 'unpriced', time_basis TEXT NOT NULL DEFAULT 'settlement-event');
        CREATE INDEX calls_session ON calls (session);
        CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, fold TEXT NOT NULL, sealed INTEGER NOT NULL);
        CREATE TABLE owners (session TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);
        CREATE TABLE kinds (session TEXT PRIMARY KEY, kind TEXT NOT NULL);
        CREATE TABLE session_groups (session TEXT PRIMARY KEY, group_id TEXT NOT NULL, name TEXT NOT NULL);
        CREATE TABLE rate_versions (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, currency TEXT NOT NULL, input TEXT NOT NULL, cache_read TEXT NOT NULL, cache_write TEXT NOT NULL, output TEXT NOT NULL, effective_from INTEGER NOT NULL, enabled INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'fixed', billing_timezone TEXT NOT NULL DEFAULT '', peak_windows TEXT NOT NULL DEFAULT '[]', off_peak_dates TEXT NOT NULL DEFAULT '[]', peak_input TEXT NOT NULL DEFAULT '0', peak_cache_read TEXT NOT NULL DEFAULT '0', peak_cache_write TEXT NOT NULL DEFAULT '0', peak_output TEXT NOT NULL DEFAULT '0');
        CREATE INDEX rate_versions_route ON rate_versions (provider, model, effective_from);
        PRAGMA user_version = 4;
        COMMIT;`)
      version = 4
    }
    if (version !== LEDGER_VERSION) {
      throw new Error('unsupported usage ledger version ' + version + '; existing data was left in place')
    }
    const put = db.prepare('INSERT OR REPLACE INTO calls (key, session, time, provider, model, kind, live, input, cache_read, cache_write, output, rate_id, rate_period, time_basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const dropLogged = db.prepare('DELETE FROM calls WHERE session = ? AND live = 0')
    const getMark = db.prepare('SELECT through, fold, sealed FROM marks WHERE session = ?')
    const setMark = db.prepare('INSERT OR REPLACE INTO marks (session, through, fold, sealed) VALUES (?, ?, ?, ?)')
    const allOwners = db.prepare('SELECT session, owner, name FROM owners')
    const putOwner = db.prepare('INSERT OR REPLACE INTO owners (session, owner, name) VALUES (?, ?, ?)')
    const allKinds = db.prepare('SELECT session, kind FROM kinds')
    const putKind = db.prepare('INSERT OR REPLACE INTO kinds (session, kind) VALUES (?, ?)')
    const allGroups = db.prepare('SELECT session, group_id AS id, name FROM session_groups')
    const putGroup = db.prepare('INSERT OR REPLACE INTO session_groups (session, group_id, name) VALUES (?, ?, ?)')
    const rateFields = 'id, provider, model, currency, input, cache_read AS cacheRead, cache_write AS cacheWrite, output, effective_from AS effectiveFrom, enabled, mode, billing_timezone AS billingTimezone, peak_windows AS peakWindowsJson, off_peak_dates AS offPeakDatesJson, peak_input AS peakInput, peak_cache_read AS peakCacheRead, peak_cache_write AS peakCacheWrite, peak_output AS peakOutput'
    const decodeRate = row => row === undefined ? undefined : { ...row, peakWindows: JSON.parse(row.peakWindowsJson), offPeakDates: JSON.parse(row.offPeakDatesJson), enabled: row.enabled === 1 }
    const allRates = db.prepare('SELECT ' + rateFields + ' FROM rate_versions')
    const rateById = db.prepare('SELECT ' + rateFields + ' FROM rate_versions WHERE id = ?')
    const putRate = db.prepare('INSERT INTO rate_versions (provider, model, currency, input, cache_read, cache_write, output, effective_from, enabled, mode, billing_timezone, peak_windows, off_peak_dates, peak_input, peak_cache_read, peak_cache_write, peak_output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const groupSql = 'SELECT calls.session, calls.provider, calls.model, calls.kind, calls.rate_id AS rateId, calls.rate_period AS ratePeriod, calls.time_basis AS timeBasis, session_groups.group_id AS id, session_groups.name AS name, calls.time / ' + SLOT_MS + ' AS slot, SUM(calls.input) AS input, SUM(calls.cache_read) AS cacheRead, SUM(calls.cache_write) AS cacheWrite, SUM(calls.output) AS output, COUNT(*) AS calls FROM calls LEFT JOIN session_groups ON calls.session = session_groups.session GROUP BY calls.session, calls.provider, calls.model, calls.kind, calls.rate_id, calls.rate_period, calls.time_basis, session_groups.group_id, session_groups.name, slot'
    const grouped = db.prepare(groupSql)
    const insert = (row, live) => put.run(row.key, row.session, row.time, row.provider, row.model, row.kind, live ? 1 : 0, row.input, row.cacheRead, row.cacheWrite, row.output, row.rateId ?? 0, row.ratePeriod ?? (row.rateId ? 'fixed' : 'unpriced'), row.timeBasis ?? (live ? 'record-time' : 'settlement-event'))
    return {
      mark(session) {
        const row = getMark.get(session)
        return row === undefined ? undefined : { through: row.through, fold: JSON.parse(row.fold), sealed: row.sealed === 1 }
      },
      commit(session, { rows, reset, mark }) {
        db.exec('BEGIN')
        try {
          if (reset) dropLogged.run(session)
          for (const row of rows) insert(row, false)
          setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0)
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
      add: row => insert(row, true),
      owners: () => new Map(allOwners.all().map(row => [row.session, { owner: row.owner, name: row.name }])),
      setOwner: (session, owner) => putOwner.run(session, owner.owner, owner.name),
      kinds: () => new Map(allKinds.all().map(row => [row.session, row.kind])),
      setKind: (session, kind) => putKind.run(session, kind),
      sessionGroups: () => new Map(allGroups.all().map(row => [row.session, { id: row.id, name: row.name }])),
      setGroup: (session, group) => putGroup.run(session, group.id, group.name),
      rateAt(provider, model, at) {
        const row = latestRate(allRates.all().map(decodeRate), provider, model, at)
        return row?.enabled ? row : undefined
      },
      rate(id) { return decodeRate(rateById.get(id)) },
      rates: () => currentRates(allRates.all().map(decodeRate)),
      setRate(rate, at) {
        const history = allRates.all().map(decodeRate)
        const previous = latestRate(history, rate.provider, rate.model)
        if (sameRate(previous, rate)) return previous
        const effectiveFrom = Math.max(at, (previous?.effectiveFrom ?? -1) + 1)
        const result = putRate.run(rate.provider, rate.model, rate.currency, rate.input, rate.cacheRead, rate.cacheWrite, rate.output, effectiveFrom, rate.enabled ? 1 : 0, rate.mode, rate.billingTimezone, JSON.stringify(rate.peakWindows), JSON.stringify(rate.offPeakDates), rate.peakInput, rate.peakCacheRead, rate.peakCacheWrite, rate.peakOutput)
        return { ...rate, id: Number(result.lastInsertRowid), effectiveFrom }
      },
      groups: () => grouped.all().map(row => ({ ...row, slot: Number(row.slot), rateId: Number(row.rateId), ...(row.id === null ? { id: undefined, name: undefined } : {}) })),
      close: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}

// Every hour bucket in one time zone, as `YYYY-MM-DD HH`.
function hourKeys(timeZone) {
  let format
  try {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  } catch {
    format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  }
  const cache = new Map()
  return (time) => {
    const slot = Math.floor(time / SLOT_MS)
    let key = cache.get(slot)
    if (key === undefined) {
      const part = Object.fromEntries(format.formatToParts(new Date(slot * SLOT_MS)).map(({ type, value }) => [type, value]))
      key = `${part.year}-${part.month}-${part.day} ${part.hour}`
      cache.set(slot, key)
    }
    return key
  }
}

async function eachLimited(items, limit, work) {
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const item = items[next]
      next += 1
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

export function install(rt) {
  const { ctx, home, state } = rt
  const path = join(home, 'usage.sqlite')

  let ledger
  let opening
  // Metered calls that finish before the ledger opens.
  const early = []
  function openLedger() {
    if (ledger !== undefined) return Promise.resolve(ledger)
    const job = opening ??= (async () => {
      let DatabaseSync
      try {
        ({ DatabaseSync } = await import('node:sqlite'))
        await mkdir(home, { recursive: true })
      } catch (error) {
        rt.warn('ds-bot: usage is kept in memory only: %s', error)
        return memoryLedger()
      }
      // Only proven damage warrants a rebuild: Desktop and Web share this file,
      // and a busy lock must never read as corruption, or the other writer's
      // ledger would be deleted under it.
      const damaged = error => /malformed|not a database|corrupt/i.test(String(error?.message ?? error))
      for (const fresh of [false, true]) {
        try {
          if (fresh) await unlink(path).catch(() => {})
          return sqliteLedger(DatabaseSync, path)
        } catch (error) {
          if (fresh || !damaged(error)) {
            rt.warn('ds-bot: usage is kept in memory only: %s', error)
            return memoryLedger()
          }
        }
      }
      return memoryLedger()
    })().then((opened) => {
      // The plugin may have been disposed while the file opened.
      if (opening !== job) {
        opened.close()
        return memoryLedger()
      }
      for (const row of early.splice(0)) opened.add(row)
      return ledger = opened
    })
    return job
  }
  ctx.effect(() => () => {
    ledger?.close()
    ledger = undefined
    opening = undefined
  }, 'ds-bot: usage ledger')

  // Who each Session's calls belong to, from the team as it is now. Sessions forked or
  // spawned under one belong to the same owner, and a parent the team has lost
  // (a deleted Bot) still passes its journaled owner down the chain.
  function liveOwners(listed, stored) {
    const owners = new Map()
    const botOwner = bot => ({ owner: bot.id, name: bot.name })
    for (const bot of Object.values(state.bots)) {
      for (const sessionId of [bot.id, rt.chatOf(bot.id), ...(bot.segments ?? []).map(segment => segment.sessionId)]) owners.set(sessionId, botOwner(bot))
    }
    for (const room of Object.values(state.rooms)) {
      owners.set(room.id, { owner: `room:${room.id}`, name: room.name })
      const memberOwner = botId => ({ owner: botId, name: rt.botOf(botId)?.name ?? '' })
      for (const [botId, sessionId] of Object.entries(room.sessions ?? {})) owners.set(sessionId, memberOwner(botId))
      for (const [botId, segments] of Object.entries(room.segments ?? {})) {
        for (const segment of segments) owners.set(segment.sessionId, memberOwner(botId))
      }
    }
    // The DSH Agent is part of the team: its Sessions count beside the Bots, not
    // with the other sessions.
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sessionId of agent.sessions ?? []) owners.set(sessionId, { owner: `agent:${agent.id}`, name: agent.name })
    }
    const parents = new Map((listed ?? []).filter(item => item.parentSessionId).map(item => [item.sessionId, item.parentSessionId]))
    for (const sessionId of parents.keys()) {
      let root = sessionId
      for (let depth = 0; parents.has(root) && depth < 32; depth += 1) root = parents.get(root)
      if (owners.has(sessionId)) continue
      const found = owners.get(root) ?? stored?.get(root)
      if (found !== undefined) owners.set(sessionId, found)
    }
    return owners
  }

  // A group Session carries one stable room id; child Sessions inherit only from
  // their logged parent, never from an Agent's other conversations.
  function liveGroupOwners(listed, stored) {
    const groups = new Map()
    for (const room of Object.values(state.rooms)) {
      const owner = { id: room.id, name: room.name }
      for (const sessionId of Object.values(room.sessions ?? {})) groups.set(sessionId, owner)
      for (const segments of Object.values(room.segments ?? {})) {
        for (const segment of segments) groups.set(segment.sessionId, owner)
      }
    }
    for (const [sessionId, group] of stored ?? []) if (!groups.has(sessionId)) groups.set(sessionId, group)
    const parents = new Map((listed ?? []).filter(item => item.parentSessionId).map(item => [item.sessionId, item.parentSessionId]))
    for (const sessionId of parents.keys()) {
      if (groups.has(sessionId)) continue
      let root = sessionId
      for (let depth = 0; parents.has(root) && depth < 32; depth += 1) root = parents.get(root)
      const found = groups.get(root)
      if (found !== undefined) groups.set(sessionId, found)
    }
    return groups
  }

  let listed = []
  let scanning
  let scannedAt = 0

  // Sessions that speak inside a group chat, from the rooms as they are now.
  const inGroup = () => new Set(Object.values(state.rooms).flatMap(room => [
    ...Object.values(room.sessions ?? {}),
    ...Object.values(room.segments ?? {}).flat().map(segment => segment.sessionId),
  ]))

  // DSH reads a subagent Session only through its parent's address; the parent
  // need not exist any more. One with no parent on record cannot be read.
  const addressOf = item => (item.origin !== 'subagent'
    ? { kind: 'session', sessionId: item.sessionId }
    : item.parentSessionId === undefined
      ? undefined
      : { kind: 'subagent', parentSessionId: item.parentSessionId, childSessionId: item.sessionId, mode: 'unknown' })
  // Sessions that already failed to read, so each one warns once, not every scan.
  const unreadable = new Set()

  async function scanSession(ledger, address, asOfSeq, sealable, signal) {
    const sessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
    const mark = ledger.mark(sessionId)
    if (mark?.sealed) return
    let through = asOfSeq
    if (through === undefined) {
      const projections = await ctx.sessionController.projections({ sessionId }, signal)
      if (projections === null || projections === undefined) return
      through = projections.asOfSeq
    }
    const from = mark?.through ?? -1
    if (!Number.isSafeInteger(through) || through <= from) {
      if (mark !== undefined && sealable) ledger.commit(sessionId, { rows: [], reset: false, mark: { ...mark, sealed: true } })
      return
    }
    const events = []
    let beforeSeq
    for (let reached = false; !reached;) {
      const page = await ctx.sessionController.page({
        address,
        throughSeq: through,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: PAGE_MESSAGES,
      }, AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)]))
      const got = page.records.map(record => record.event)
      for (let index = got.length - 1; index >= 0; index -= 1) {
        if (got[index].seq <= from) {
          reached = true
          break
        }
        events.push(got[index])
      }
      if (!page.hasMore || got.length === 0) break
      beforeSeq = got[0].seq
    }
    events.reverse()
    if (events.length > 0 && events[0].seq !== from + 1) throw new Error(`the history of ${sessionId} came back with a gap`)
    const fold = foldCalls(events, mark?.fold)
    ledger.commit(sessionId, {
      rows: fold.rows.map(row => {
        const rate = ledger.rateAt(row.provider, row.model, row.time)
        return { ...row, rateId: rate?.id ?? 0, ratePeriod: rate ? ratePeriodAt(rate, row.time) : 'unpriced', timeBasis: 'settlement-event', key: sessionId + '#' + row.key, session: sessionId, kind: 'turn' }
      }),
      reset: fold.reset,
      mark: { through, fold: fold.state, sealed: sealable },
    })
  }

  // Catches every known Session up to its log. A part that ended a while ago is
  // complete, so it is sealed and never read again.
  function scan() {
    if (scanning !== undefined) return scanning
    if (Date.now() - scannedAt < RESCAN_AFTER_MS) return Promise.resolve()
    const job = (async () => {
      const ledger = await openLedger()
      await rt.load()
      const signal = AbortSignal.timeout(SCAN_TIMEOUT_MS)
      try {
        listed = (await ctx.sessionController.list({}, signal)).items ?? []
      } catch (error) {
        rt.warn('ds-bot: usage could not list the Sessions: %s', error)
      }
      const storedGroups = ledger.sessionGroups()
      const groups = liveGroupOwners(listed, storedGroups)
      for (const [sessionId, group] of groups) {
        const before = storedGroups.get(sessionId)
        if (before?.id !== group.id || before?.name !== group.name) ledger.setGroup(sessionId, group)
      }
      const stored = ledger.owners()
      const owners = liveOwners(listed, stored)
      for (const [sessionId, owner] of owners) {
        const before = stored.get(sessionId)
        if (owner.name !== '' && (before?.owner !== owner.owner || before?.name !== owner.name)) ledger.setOwner(sessionId, owner)
      }
      // Group membership vanishes with the room, but a call that happened in a
      // group chat must stay one, so the kind is remembered like the owner is.
      const storedKinds = ledger.kinds()
      for (const sessionId of inGroup()) if (storedKinds.get(sessionId) !== 'group') ledger.setKind(sessionId, 'group')
      const ended = new Set()
      const longAgo = Date.now() - SEAL_AFTER_MS
      for (const bot of Object.values(state.bots)) for (const segment of bot.segments ?? []) if (segment.endedAt < longAgo) ended.add(segment.sessionId)
      for (const room of Object.values(state.rooms)) {
        for (const segments of Object.values(room.segments ?? {})) for (const segment of segments) if (segment.endedAt < longAgo) ended.add(segment.sessionId)
      }
      const targets = new Map()
      for (const item of listed) if (item.blank !== true) targets.set(item.sessionId, item.projections?.asOfSeq)
      for (const sessionId of owners.keys()) if (!targets.has(sessionId)) targets.set(sessionId, undefined)
      const addresses = new Map(listed.map(item => [item.sessionId, addressOf(item)]))
      await eachLimited([...targets], SCAN_PARALLEL, async ([sessionId, asOfSeq]) => {
        const address = addresses.has(sessionId) ? addresses.get(sessionId) : { kind: 'session', sessionId }
        if (address === undefined) return
        try {
          await scanSession(ledger, address, asOfSeq, ended.has(sessionId), signal)
          unreadable.delete(sessionId)
        } catch (error) {
          if (unreadable.has(sessionId)) return
          unreadable.add(sessionId)
          rt.warn('ds-bot: usage could not read %s: %s', sessionId, error)
        }
      })
    })().finally(() => {
      scannedAt = Date.now()
      scanning = undefined
    })
    scanning = job
    return job
  }

  // Tokens per hour, owner, model, and use, for the browser to sum by day, week, or month.
  async function usageView({ timeZone } = {}) {
    const job = scan().catch(error => rt.warn('ds-bot: usage scan failed: %s', error))
    let timer
    await Promise.race([job, new Promise((resolve) => { timer = setTimeout(resolve, VIEW_WAIT_MS) })])
    clearTimeout(timer)
    const ledger = await openLedger()
    const stored = ledger.owners()
    const live = liveOwners(listed, stored)
    const hourOf = hourKeys(typeof timeZone === 'string' ? timeZone : undefined)
    // A deleted Bot or group keeps the name it had when its calls were last read.
    const describe = (key, name) => {
      if (key === 'other') return { key, kind: 'other' }
      if (key.startsWith('room:')) {
        const id = key.slice('room:'.length)
        const room = rt.roomOf(id)
        return { key, kind: 'room', id, name: room?.name ?? name, ...(room ? {} : { deleted: true }) }
      }
      if (key.startsWith('agent:')) {
        const id = key.slice('agent:'.length)
        const agent = state.agents?.[id]
        return { key, kind: 'agent', id, name: agent?.name ?? name, ...(agent ? {} : { deleted: true }) }
      }
      const bot = rt.botOf(key)
      return { key, kind: 'bot', id: key, name: bot?.name ?? name, ...(bot ? {} : { deleted: true }) }
    }
    const owners = []
    const ownerIndex = new Map()
    const ownerOf = (sessionId) => {
      const found = live.get(sessionId) ?? stored.get(sessionId)
      const key = found?.owner ?? 'other'
      if (!ownerIndex.has(key)) {
        ownerIndex.set(key, owners.length)
        owners.push(describe(key, found?.name ?? ''))
      }
      return ownerIndex.get(key)
    }
    const catalog = rt.cachedCatalog()
    const models = []
    const modelIndex = new Map()
    const modelOf = (provider, model) => {
      const key = `${provider}/${model}`
      if (!modelIndex.has(key)) {
        modelIndex.set(key, models.length)
        const entry = catalog.find(item => item.ref === key)
        models.push({ key, provider, model, name: entry?.name ?? model, ...(entry?.providerName ? { providerName: entry.providerName } : {}) })
      }
      return modelIndex.get(key)
    }
    const groups = []
    const groupIndex = new Map()
    const groupOf = call => {
      if (typeof call.id !== 'string' || call.id === '') return null
      if (!groupIndex.has(call.id)) {
        groupIndex.set(call.id, groups.length)
        const room = rt.roomOf(call.id)
        groups.push({ id: call.id, key: call.id, name: room?.name ?? call.name ?? '', ...(room ? {} : { deleted: true }) })
      }
      return groupIndex.get(call.id)
    }
    const kinds = []
    const kindIndex = new Map()
    const kindOf = (kind) => {
      if (!kindIndex.has(kind)) {
        kindIndex.set(kind, kinds.length)
        kinds.push(kind)
      }
      return kindIndex.get(kind)
    }
    const groupSessions = inGroup()
    const buckets = new Map()
    const costRows = []
    const storedKinds = ledger.kinds()
    for (const group of ledger.groups()) {
      const kind = group.kind === 'turn' ? (groupSessions.has(group.session) || storedKinds.get(group.session) === 'group' ? 'group' : 'chat') : group.kind
      const hour = hourOf(group.slot * SLOT_MS)
      const owner = ownerOf(group.session)
      const model = modelOf(group.provider, group.model)
      const kindAt = kindOf(kind)
      const row = [hour, owner, model, kindAt]
      const id = row.join('\n')
      const bucket = buckets.get(id) ?? [...row, 0, 0, 0, 0, 0]
      bucket[4] += group.input
      bucket[5] += group.cacheRead
      bucket[6] += group.cacheWrite
      bucket[7] += group.output
      bucket[8] += group.calls
      buckets.set(id, bucket)
      const rate = group.rateId > 0 ? ledger.rate(group.rateId) : undefined
      const selectedRate = rate ? rateBuckets(rate, group.ratePeriod) : undefined
      costRows.push({
        hour,
        owner,
        group: groupOf(group),
        model,
        rateId: group.rateId,
        ratePeriod: group.ratePeriod,
        timeBasis: group.timeBasis,
        kind: kindAt,
        input: group.input,
        cacheRead: group.cacheRead,
        cacheWrite: group.cacheWrite,
        output: group.output,
        calls: group.calls,
        status: rate?.enabled ? 'estimated' : 'unpriced',
        currency: rate?.enabled ? rate.currency : null,
        amount: rate?.enabled ? (group.input * Number(selectedRate.input) + group.cacheRead * Number(selectedRate.cacheRead) + group.cacheWrite * Number(selectedRate.cacheWrite) + group.output * Number(selectedRate.output)) / 1_000_000 : null,
      })
    }
    return {
      owners,
      models,
      kinds,
      groups,
      rates: ledger.rates(),
      costRows,
      // [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls]
      rows: [...buckets.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      now: hourOf(Date.now()),
      scanning: scanning !== undefined,
    }
  }

  // DS Bot tags the requests it makes outside a Session with the Session they serve.
  const tags = new WeakMap()
  const tagUsage = (messages, tag) => {
    if (messages !== null && typeof messages === 'object') tags.set(messages, tag)
    return messages
  }
  const carryUsageTag = (from, to) => {
    const tag = from !== null && typeof from === 'object' ? tags.get(from) : undefined
    if (tag !== undefined) tagUsage(to, tag)
  }
  // DS Bot's own requests name the Session they serve, as some routes require, so
  // `sessionId` alone does not make a request that Session's own round; the tag does.
  const ownRequest = options => tags.has(options?.messages)
  // Owner and group use are journaled with the call itself: a Bot or room that
  // is deleted before the first scan still leaves its calls under its own name.
  const journaled = new Map()
  const journal = (book, sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const owner = liveOwners(listed, book.owners()).get(sessionId)
    if (owner !== undefined && owner.name !== '') {
      const stamp = `${owner.owner}\n${owner.name}`
      if (journaled.get(sessionId) !== stamp) {
        journaled.set(sessionId, stamp)
        book.setOwner(sessionId, owner)
      }
    }
    if (inGroup().has(sessionId) && journaled.get(`${sessionId}\ngroup`) === undefined) {
      journaled.set(`${sessionId}\ngroup`, true)
      book.setKind(sessionId, 'group')
    }
    const group = liveGroupOwners(listed, book.sessionGroups()).get(sessionId)
    const previousGroup = book.sessionGroups().get(sessionId)
    if (group !== undefined && (previousGroup?.id !== group.id || previousGroup?.name !== group.name)) book.setGroup(sessionId, group)
  }
  // Plain Session requests skip the meter, so every caller notes its Session
  // here. The journal needs the team state and the ledger; both load behind
  // the request, and `journaled` keeps the repeat calls from writing again.
  const noteSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    void (async () => {
      await rt.load()
      const book = ledger ?? await openLedger().catch(() => undefined)
      if (book === undefined) return
      try { journal(book, sessionId) } catch (error) { rt.warn('ds-bot: usage could not journal %s: %s', sessionId, error) }
    })()
  }
  async function record({ sessionId, kind, provider, model, usage, time }) {
    noteSession(sessionId)
    const row = { key: 'live:' + randomUUID(), session: sessionId ?? '', time, provider: provider ?? '', model: model ?? '', kind, rateId: 0, ratePeriod: 'unpriced', timeBasis: 'stream-start', ...tokensOf(usage) }
    try {
      await rt.load()
      const book = ledger ?? await openLedger()
      journal(book, row.session)
      const rate = book.rateAt(row.provider, row.model, time)
      row.rateId = rate?.id ?? 0
      row.ratePeriod = rate ? ratePeriodAt(rate, time) : 'unpriced'
      book.add(row)
    } catch (error) {
      if (ledger !== undefined) {
        try { ledger.add(row) } catch { /* the call remains visible as unpriced */ }
      } else {
        early.push(row)
        void openLedger().catch(() => {})
      }
      rt.warn('ds-bot: usage could not record a call: %s', error)
    }
  }

  function rateText(value, label) {
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
    if (!/^(?:0|[1-9]\d{0,11})(?:\.\d{1,8})?$/.test(text) || !Number.isFinite(Number(text))) throw new Error(`Invalid ${label} rate`)
    return text
  }

  function rateRoute(value, label, max) {
    if (typeof value !== 'string') throw new Error(`Invalid ${label}`)
    const text = value.trim()
    if (text === '' || text.length > max || [...text].some(character => character.codePointAt(0) <= 0x1f || character.codePointAt(0) === 0x7f)) throw new Error(`Invalid ${label}`)
    return text
  }

  async function setUsageRate(input = {}) {
    const provider = rateRoute(input.provider, 'provider route', 128)
    const model = rateRoute(input.model, 'model route', 256)
    const book = ledger ?? await openLedger()
    const current = book.rates().find(rate => rate.provider === provider && rate.model === model)
    let rate
    if (input.enabled === false) {
      if (current === undefined) return book.rates()
      rate = { ...current, enabled: false }
    } else {
      const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : ''
      const currencies = Intl.supportedValuesOf?.('currency')
      if (!/^[A-Z]{3}$/.test(currency) || (currencies && !currencies.includes(currency))) throw new Error('Currency must be a supported three-letter code')
      const mode = input.mode === undefined ? (current?.mode ?? 'fixed') : input.mode
      if (!['fixed', 'scheduled'].includes(mode)) throw new Error('Rate mode must be fixed or scheduled')
      rate = {
        provider,
        model,
        currency,
        input: rateText(input.input, 'off-peak input'),
        cacheRead: rateText(input.cacheRead, 'off-peak cache read'),
        cacheWrite: rateText(input.cacheWrite, 'off-peak cache write'),
        output: rateText(input.output, 'off-peak output'),
        mode,
        billingTimezone: '',
        peakWindows: [],
        offPeakDates: [],
        peakInput: '0',
        peakCacheRead: '0',
        peakCacheWrite: '0',
        peakOutput: '0',
        enabled: true,
      }
      if (mode === 'scheduled') {
        Object.assign(rate, normalizeSchedule({ billingTimezone: input.billingTimezone, peakWindows: input.peakWindows, offPeakDates: input.offPeakDates }))
        rate.peakInput = rateText(input.peakInput, 'peak input')
        rate.peakCacheRead = rateText(input.peakCacheRead, 'peak cache read')
        rate.peakCacheWrite = rateText(input.peakCacheWrite, 'peak cache write')
        rate.peakOutput = rateText(input.peakOutput, 'peak output')
      }
    }
    book.setRate(rate, Date.now())
    return book.rates()
  }

  // A request listener that rewrites a request starts it over, so the same usage chunk
  // can pass here twice; it counts once.
  const counted = new WeakSet()
  // A Session's own requests are in its log; every other request is metered here.
  ctx.on('llm/stream', (options, next) => {
    const startedAt = Date.now()
    const tag = tags.get(options.messages)
    if (tag === undefined && options.sessionId !== undefined && options.purpose === undefined) {
      noteSession(options.sessionId)
      return next()
    }
    return (async function* meter() {
      let usage
      try {
        for await (const chunk of next()) {
          if (chunk?.type === 'usage' && chunk.usage && typeof chunk === 'object' && !counted.has(chunk)) {
            counted.add(chunk)
            usage = chunk.usage
          }
          yield chunk
        }
      } finally {
        if (usage !== undefined) await record({ sessionId: tag?.sessionId ?? options.sessionId, kind: tag?.kind ?? options.purpose ?? 'other', provider: options.provider, model: options.model, usage, time: startedAt })
      }
    })()
  })

  Object.assign(rt, { usageView, setUsageRate, tagUsage, carryUsageTag, ownRequest })
}
