const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const DAY_INDEX = new Map(DAY_NAMES.map((day, index) => [day.toLowerCase(), index]))
const formatters = new Map()

function timeZoneName(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('Billing time zone is required')
  const timeZone = value.trim()
  let formatter
  try {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone })
  } catch {
    throw new Error('Billing time zone must be a valid IANA time zone')
  }
  const canonical = formatter.resolvedOptions().timeZone
  if (!canonical || /^[+-]\d/.test(timeZone)) throw new Error('Billing time zone must be a valid IANA time zone')
  return canonical
}

function minuteOf(value, label) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error('Peak window ' + label + ' must use HH:mm (00:00–23:59)')
  const [hour, minute] = value.split(':').map(Number)
  return hour * 60 + minute
}

function parseWindow(value) {
  let day
  let start
  let end
  if (typeof value === 'string') {
    const match = value.trim().match(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+((?:[01]\d|2[0-3]):[0-5]\d)-((?:[01]\d|2[0-3]):[0-5]\d)$/i)
    if (!match) throw new Error('Peak windows must use “Mon 01:00-04:00”, one per line')
    day = DAY_INDEX.get(match[1].toLowerCase())
    start = match[2]
    end = match[3]
  } else if (value && typeof value === 'object') {
    if (typeof value.day === 'number' && Number.isInteger(value.day) && value.day >= 0 && value.day <= 6) day = value.day
    else if (typeof value.day === 'string') day = DAY_INDEX.get(value.day.slice(0, 3).toLowerCase())
    start = value.start
    end = value.end
  }
  if (day === undefined) throw new Error('Peak window day must be Mon through Sun')
  const startMinute = minuteOf(start, 'start')
  const endMinute = minuteOf(end, 'end')
  if (startMinute === endMinute) throw new Error('Peak window start and end must differ')
  return { day, start, end, startMinute, endMinute }
}

function windowsOverlap(windows) {
  const WEEK = 7 * 24 * 60
  const intervals = []
  for (const window of windows) {
    const start = window.day * 1440 + window.startMinute
    const end = window.day * 1440 + window.endMinute + (window.endMinute <= window.startMinute ? 1440 : 0)
    if (end <= WEEK) intervals.push([start, end])
    else {
      intervals.push([start, WEEK])
      intervals.push([0, end - WEEK])
    }
  }
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let furthestEnd = -1
  for (const [start, end] of intervals) {
    if (start < furthestEnd) return true
    furthestEnd = Math.max(furthestEnd, end)
  }
  return false
}

function normalizeDates(value) {
  const rows = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/).filter(item => item.trim() !== '') : []
  if (!Array.isArray(value) && typeof value !== 'string') throw new Error('Off-peak dates must be a list')
  if (rows.length > 500) throw new Error('At most 500 off-peak dates may be configured')
  const dates = rows.map(item => typeof item === 'string' ? item.trim() : '')
  for (const date of dates) {
    const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/)
    if (!match) throw new Error('Off-peak dates must use YYYY-MM-DD')
    const [, year, month, day] = match.map(Number)
    const check = new Date(Date.UTC(year, month - 1, day))
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) throw new Error('Off-peak date is not a calendar date')
  }
  if (new Set(dates).size !== dates.length) throw new Error('Off-peak dates must not repeat')
  return dates.sort()
}

export function normalizeSchedule({ billingTimezone, peakWindows, offPeakDates }) {
  const timezone = timeZoneName(billingTimezone)
  const rows = Array.isArray(peakWindows) ? peakWindows : typeof peakWindows === 'string' ? peakWindows.split(/\r?\n/).filter(line => line.trim() !== '') : []
  if (!Array.isArray(peakWindows) && typeof peakWindows !== 'string') throw new Error('Peak windows must be a list')
  if (rows.length < 1 || rows.length > 84) throw new Error('Configure 1 to 84 peak windows')
  const windows = rows.map(parseWindow)
  if (windowsOverlap(windows)) throw new Error('Peak windows may not overlap')
  windows.sort((a, b) => a.day - b.day || a.startMinute - b.startMinute)
  return {
    billingTimezone: timezone,
    peakWindows: windows.map(({ day, start, end }) => ({ day, start, end })),
    offPeakDates: normalizeDates(offPeakDates ?? []),
  }
}

function partsAt(timeZone, time) {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
    formatters.set(timeZone, formatter)
  }
  const parts = Object.fromEntries(formatter.formatToParts(new Date(time)).map(({ type, value }) => [type, value]))
  return {
    date: parts.year + '-' + parts.month + '-' + parts.day,
    weekday: DAY_INDEX.get(parts.weekday.toLowerCase()),
    minute: Number(parts.hour) * 60 + Number(parts.minute),
  }
}

export function ratePeriodAt(rate, time) {
  if (rate.mode !== 'scheduled') return 'fixed'
  if (!Number.isFinite(time)) throw new Error('Call time must be a finite timestamp')
  const timezone = timeZoneName(rate.billingTimezone)
  const current = partsAt(timezone, time)
  if (rate.offPeakDates.includes(current.date)) return 'offpeak'
  for (const window of rate.peakWindows) {
    const endMinute = minuteOf(window.end, 'end')
    const startMinute = minuteOf(window.start, 'start')
    if (window.day === current.weekday) {
      if (endMinute > startMinute && current.minute >= startMinute && current.minute < endMinute) return 'peak'
      if (endMinute < startMinute && current.minute >= startMinute) return 'peak'
    }
    if (window.day === (current.weekday + 6) % 7 && endMinute < startMinute && current.minute < endMinute) return 'peak'
  }
  return 'offpeak'
}

export function rateBuckets(rate, period) {
  if (rate.mode !== 'scheduled' || period === 'fixed') {
    return { input: rate.input, cacheRead: rate.cacheRead, cacheWrite: rate.cacheWrite, output: rate.output }
  }
  if (period === 'peak') {
    return { input: rate.peakInput, cacheRead: rate.peakCacheRead, cacheWrite: rate.peakCacheWrite, output: rate.peakOutput }
  }
  return { input: rate.input, cacheRead: rate.cacheRead, cacheWrite: rate.cacheWrite, output: rate.output }
}
