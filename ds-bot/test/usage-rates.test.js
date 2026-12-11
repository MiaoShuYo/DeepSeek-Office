import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeSchedule, rateBuckets, ratePeriodAt } from '../src/host/usage-rates.js'

const schedule = (overrides = {}) => normalizeSchedule({
  billingTimezone: 'UTC',
  peakWindows: ['Mon 01:00-04:00', 'Mon 06:00-10:00', 'Tue 22:00-02:00'],
  offPeakDates: [],
  ...overrides,
})
const at = value => Date.parse(value)
const rate = (options = {}) => ({
  mode: 'scheduled', ...schedule({ billingTimezone: options.billingTimezone ?? 'UTC', peakWindows: options.peakWindows ?? ['Mon 01:00-04:00', 'Mon 06:00-10:00', 'Tue 22:00-02:00'], offPeakDates: options.offPeakDates ?? [] }),
  input: '1', cacheRead: '2', cacheWrite: '3', output: '4',
  peakInput: '10', peakCacheRead: '20', peakCacheWrite: '30', peakOutput: '40',
})

test('scheduled windows include the start, exclude the end, and support multiple windows', () => {
  const value = rate()
  assert.equal(ratePeriodAt(value, at('2026-12-07T01:00:00Z')), 'peak')
  assert.equal(ratePeriodAt(value, at('2026-12-07T03:59:00Z')), 'peak')
  assert.equal(ratePeriodAt(value, at('2026-12-07T04:00:00Z')), 'offpeak')
  assert.equal(ratePeriodAt(value, at('2026-12-07T05:59:00Z')), 'offpeak')
  assert.equal(ratePeriodAt(value, at('2026-12-07T06:00:00Z')), 'peak')
  assert.equal(ratePeriodAt(value, at('2026-12-07T10:00:00Z')), 'offpeak')
})

test('weekends, date exceptions, and cross-midnight windows follow the billing zone', () => {
  const value = rate({ offPeakDates: ['2026-12-09'] })
  assert.equal(ratePeriodAt(value, at('2026-12-12T23:30:00Z')), 'offpeak')
  assert.equal(ratePeriodAt(value, at('2026-12-08T23:30:00Z')), 'peak')
  assert.equal(ratePeriodAt(value, at('2026-12-09T01:00:00Z')), 'offpeak')
  assert.equal(ratePeriodAt(value, at('2026-12-09T01:59:00Z')), 'offpeak')
  assert.equal(ratePeriodAt(value, at('2026-12-09T02:00:00Z')), 'offpeak')
})

test('IANA local wall time handles DST repeated and skipped hours consistently', () => {
  const fall = rate({ billingTimezone: 'America/New_York', peakWindows: ['Sun 01:00-02:30'] })
  assert.equal(ratePeriodAt(fall, at('2026-11-01T05:30:00Z')), 'peak')
  assert.equal(ratePeriodAt(fall, at('2026-11-01T06:30:00Z')), 'peak')
  assert.equal(ratePeriodAt(fall, at('2026-11-01T07:30:00Z')), 'offpeak')
  const spring = rate({ billingTimezone: 'America/New_York', peakWindows: ['Sun 01:30-03:30'] })
  assert.equal(ratePeriodAt(spring, at('2026-03-08T07:00:00Z')), 'peak')
  assert.equal(ratePeriodAt(spring, at('2026-03-08T07:30:00Z')), 'offpeak')
})

test('window overlap, invalid timezone, time and date configuration are rejected', () => {
  for (const options of [
    { peakWindows: ['Mon 01:00-03:00', 'Mon 02:00-04:00'] },
    { peakWindows: ['Mon 22:00-02:00', 'Tue 01:00-03:00'] },
    { peakWindows: ['Sun 22:00-02:00', 'Mon 01:00-03:00'] },
    { peakWindows: ['Mon 04:00-01:00', 'Tue 00:30-02:00'] },
    { peakWindows: ['Mon 01:00-01:00'] },
    { peakWindows: ['Mon 25:00-26:00'] },
    { billingTimezone: 'local' },
    { billingTimezone: '+08:00' },
    { offPeakDates: ['2026-02-29'] },
    { offPeakDates: ['2026-12-01', '2026-12-01'] },
  ]) assert.throws(() => schedule(options))
})

test('period selects the four configured buckets without merging cache or output', () => {
  const value = rate()
  assert.deepEqual(rateBuckets(value, 'peak'), { input: '10', cacheRead: '20', cacheWrite: '30', output: '40' })
  assert.deepEqual(rateBuckets(value, 'offpeak'), { input: '1', cacheRead: '2', cacheWrite: '3', output: '4' })
  assert.equal(rateBuckets({ ...value, mode: 'fixed' }, 'peak').output, '4')
})
