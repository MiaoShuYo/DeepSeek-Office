// The Usage page's numbers: the host's hourly rows, summed by hour, day, week, or month.

// A view row: [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls].
export const HOUR = 0
export const OWNER = 1
export const MODEL = 2
export const KIND = 3

export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

// `stride`: every how many buckets the time axis prints a label, counted back from now.
export const RANGES = [
  { id: '24h', unit: 'hour', count: 24, stride: 6 },
  { id: '7d', unit: 'day', count: 7, stride: 1 },
  { id: '30d', unit: 'day', count: 30, stride: 5 },
  { id: '12w', unit: 'week', count: 12, stride: 2 },
  { id: '12m', unit: 'month', count: 12, stride: 1 },
]

// Hour keys are wall-clock times in the browser's zone. Reading them as UTC keeps every
// calendar step exact, whatever the zone's daylight saving does.
export const hourMs = key => Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)), Number(key.slice(11, 13)) || 0)
export const dayKey = ms => new Date(ms).toISOString().slice(0, 10)
const hourKey = ms => new Date(ms).toISOString().slice(0, 13).replace('T', ' ')
// Weeks start on Monday.
export const mondayOf = ms => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS

// A span of whole days the user picks, `from` to `to` inclusive, as day keys. The unit
// keeps the bars between about 7 and 60.
export function spanRange(from, to) {
  if (to < from) [from, to] = [to, from]
  const days = Math.round((hourMs(to) - hourMs(from)) / DAY_MS) + 1
  const unit = days <= 2 ? 'hour' : days <= 62 ? 'day' : days <= 182 ? 'week' : 'month'
  const range = { id: 'custom', unit, from, to, days }
  const count = spanBuckets(range).length
  const stride = unit === 'hour' ? 6 : [1, 2, 3, 5, 7, 10, 14].find(step => count / step <= 12) ?? Math.ceil(count / 12)
  return { ...range, count, stride }
}

// A picked span's buckets. The first and last week or month are cut to the span, so a
// bucket's `end` (exclusive) can fall before the calendar's.
function spanBuckets(range) {
  const first = hourMs(range.from)
  const end = hourMs(range.to) + DAY_MS
  const buckets = []
  if (range.unit === 'hour' || range.unit === 'day') {
    const step = range.unit === 'hour' ? HOUR_MS : DAY_MS
    for (let start = first; start < end; start += step) buckets.push({ start, end: start + step, key: range.unit === 'hour' ? hourKey(start) : dayKey(start) })
  } else if (range.unit === 'week') {
    for (let monday = mondayOf(first); monday < end; monday += 7 * DAY_MS) {
      buckets.push({ start: Math.max(monday, first), end: Math.min(monday + 7 * DAY_MS, end), key: dayKey(monday) })
    }
  } else {
    const year = new Date(first).getUTCFullYear()
    for (let month = new Date(first).getUTCMonth(); Date.UTC(year, month, 1) < end; month += 1) {
      const start = Date.UTC(year, month, 1)
      buckets.push({ start: Math.max(start, first), end: Math.min(Date.UTC(year, month + 1, 1), end), key: dayKey(start).slice(0, 7) })
    }
  }
  return buckets
}

// The range's buckets, oldest first, and the hour keys that bound it: `from` and `to`
// for the range itself, `before` for the same span just before it.
export function spanOf(range, now) {
  if (range.from) {
    return { buckets: spanBuckets(range), from: `${range.from} 00`, to: `${range.to} 23`, before: hourKey(hourMs(range.from) - range.days * DAY_MS) }
  }
  const buckets = bucketsOf(range, now)
  return { buckets: buckets.slice(range.count), from: hourKey(buckets[range.count].start), to: now, before: hourKey(buckets[0].start) }
}

// The range's buckets, oldest first, after as many before them for the comparison.
export function bucketsOf(range, now) {
  const end = hourMs(now)
  const today = end - (end % DAY_MS)
  const buckets = []
  for (let back = range.count * 2 - 1; back >= 0; back -= 1) {
    let start
    if (range.unit === 'hour') start = end - back * HOUR_MS
    else if (range.unit === 'day') start = today - back * DAY_MS
    else if (range.unit === 'week') start = mondayOf(today) - back * 7 * DAY_MS
    else start = Date.UTC(new Date(end).getUTCFullYear(), new Date(end).getUTCMonth() - back, 1)
    buckets.push({ start, key: range.unit === 'hour' ? hourKey(start) : range.unit === 'month' ? dayKey(start).slice(0, 7) : dayKey(start) })
  }
  return buckets
}

export const tokensOf = row => row[4] + row[5] + row[6] + row[7]
const blank = () => ({ input: 0, cacheRead: 0, output: 0, calls: 0, total: 0 })
// Cache writes are billed as input, so they show as input.
function addRow(sum, row) {
  sum.input += row[4] + row[6]
  sum.cacheRead += row[5]
  sum.output += row[7]
  sum.calls += row[8]
  sum.total += tokensOf(row)
  return sum
}
function addTo(map, key, row) {
  map.set(key, addRow(map.get(key) ?? blank(), row))
}

// One range of the view, narrowed by `keep`. `seriesOf` names the stack a row joins in
// its bucket's bar. `previous` is the total of the same span just before the range.
export function summarize(view, range, keep = () => true, seriesOf = () => 'all') {
  const { buckets, from, to, before } = spanOf(range, view.now)
  const index = new Map(buckets.map((bucket, at) => [bucket.key, at]))
  const weeks = new Map()
  const keyOf = (hour) => {
    if (range.unit === 'hour') return hour
    if (range.unit === 'day') return hour.slice(0, 10)
    if (range.unit === 'month') return hour.slice(0, 7)
    const day = hour.slice(0, 10)
    let week = weeks.get(day)
    if (week === undefined) weeks.set(day, week = dayKey(mondayOf(hourMs(day))))
    return week
  }
  const current = buckets.map(bucket => ({ ...bucket, sum: blank(), stacks: new Map() }))
  const result = { buckets: current, total: blank(), previous: 0, owners: new Map(), models: new Map(), kinds: new Map() }
  for (const row of view.rows) {
    const hour = row[HOUR]
    if (hour < before || hour > to || !keep(row)) continue
    if (hour < from) {
      result.previous += tokensOf(row)
      continue
    }
    const at = index.get(keyOf(hour))
    if (at === undefined) continue
    const bucket = current[at]
    addRow(bucket.sum, row)
    addRow(result.total, row)
    const series = seriesOf(row)
    bucket.stacks.set(series, (bucket.stacks.get(series) ?? 0) + tokensOf(row))
    addTo(result.owners, row[OWNER], row)
    addTo(result.models, row[MODEL], row)
    addTo(result.kinds, row[KIND], row)
  }
  return result
}

const blankCost = () => ({
  input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, calls: 0,
  estimatedCalls: 0, estimatedTokens: 0, unpricedCalls: 0, unpricedTokens: 0,
  estimatedByCurrency: new Map(),
})

function addCost(sum, row) {
  const total = row.input + row.cacheRead + row.cacheWrite + row.output
  sum.input += row.input
  sum.cacheRead += row.cacheRead
  sum.cacheWrite += row.cacheWrite
  sum.output += row.output
  sum.total += total
  sum.calls += row.calls
  if (row.status === 'estimated' && typeof row.currency === 'string' && Number.isFinite(row.amount)) {
    sum.estimatedCalls += row.calls
    sum.estimatedTokens += total
    sum.estimatedByCurrency.set(row.currency, (sum.estimatedByCurrency.get(row.currency) ?? 0) + row.amount)
  } else {
    sum.unpricedCalls += row.calls
    sum.unpricedTokens += total
  }
}

// Agent totals combine that Agent's own and group Sessions. Group totals include only
// group-kind Agent calls mapped to that room, never the member's private Sessions.
export function summarizeCosts(view, range, by = 'agent') {
  const { from, to } = spanOf(range, view.now)
  const entities = new Map()
  for (const row of view.costRows ?? []) {
    if (row.hour < from || row.hour > to) continue
    const owner = view.owners[row.owner]
    if (!owner || !['bot', 'agent'].includes(owner.kind)) continue
    let key
    let name
    let group = null
    if (by === 'group') {
      if (view.kinds[row.kind] !== 'group') continue
      if (row.group === null || row.group === undefined) {
        key = 'unassigned-group'
        name = 'Unassigned group calls'
      } else {
        group = view.groups[row.group]
        if (!group) continue
        key = group.id
        name = group.name
      }
    } else {
      key = owner.key
      name = owner.name
    }
    let entity = entities.get(key)
    if (entity === undefined) {
      entity = { key, name, kind: by, ...blankCost(), routesByKey: new Map() }
      entities.set(key, entity)
    }
    addCost(entity, row)
    const model = view.models[row.model]
    const routeKey = [owner.key, model?.key ?? '', view.kinds[row.kind] ?? '', row.status, row.currency ?? '', row.rateId ?? '', row.ratePeriod ?? 'unpriced', row.timeBasis ?? 'settlement-event'].join('\n')
    let route = entity.routesByKey.get(routeKey)
    if (route === undefined) {
      route = {
        key: routeKey,
        owner: owner.name,
        provider: model?.provider ?? '',
        model: model?.model ?? '',
        modelName: model?.name ?? '',
        providerName: model?.providerName ?? model?.provider ?? '',
        use: view.kinds[row.kind] ?? '',
        status: row.status,
        currency: row.currency ?? null,
        ratePeriod: row.ratePeriod ?? 'unpriced',
        timeBasis: row.timeBasis ?? 'settlement-event',
        ...blankCost(),
      }
      entity.routesByKey.set(routeKey, route)
    }
    addCost(route, row)
  }
  return [...entities.values()]
    .map(entity => ({
      ...entity,
      estimates: [...entity.estimatedByCurrency].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount })),
      routes: [...entity.routesByKey.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model) || a.owner.localeCompare(b.owner) || a.use.localeCompare(b.use)),
    }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
}

function trimmed(value) {
  const text = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text
}
// 999,999 reads 1M, not 1000K.
export function compact(count) {
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (count >= size * 0.9995) return `${trimmed(count / size)}${unit}`
  }
  return String(Math.round(count))
}

export function percent(part, whole) {
  if (!(whole > 0) || !(part > 0)) return '0'
  const value = (part / whole) * 100
  return value < 1 ? '<1' : String(Math.round(value))
}
