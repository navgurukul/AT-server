import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  balanceParts,
  carryForward,
  casualLockEnd,
  compOffExpiryDays,
  compOffHalfDayMinHours,
  isCasualLockActive,
  proRataDays,
  yearOf,
} from '../src/modules/leaves/leave-year.rules';

const days = (hours: number) => hours / 8;

test('yearOf uses the stored UTC date', () => {
  assert.equal(yearOf(new Date('2026-12-31T00:00:00Z')), 2026);
  assert.equal(yearOf(new Date('2027-01-01T00:00:00Z')), 2027);
  assert.equal(yearOf('2027-01-01'), 2027);
});

test('ST-313 carry table: CL 10 / 5 / 2.5 / -2 into Wellness/Casual 12', () => {
  const cases = [
    { cl: 10, carried: 5, left: 5, wc: 17 },
    { cl: 5, carried: 5, left: 0, wc: 17 },
    { cl: 2.5, carried: 2.5, left: 0, wc: 14.5 },
    { cl: -2, carried: 0, left: -2, wc: 12 },
  ];
  for (const c of cases) {
    const result = carryForward(c.cl * 8, 5);
    assert.equal(days(result.carried), c.carried, `carried for ${c.cl}`);
    assert.equal(days(result.remaining), c.left, `left in 2026 for ${c.cl}`);
    assert.equal(12 + days(result.carried), c.wc, `2027 W/C for ${c.cl}`);
  }
});

test('PL at later year ends: 39 unused -> 30 carried, 9 paid out, 43 next year', () => {
  const result = carryForward(39 * 8, 30);
  assert.equal(days(result.carried), 30);
  assert.equal(days(result.excess), 9);
  assert.equal(days(result.carried) + 13, 43);
});

test('pro rata: 15th rule, rounded down to 0.5', () => {
  assert.equal(proRataDays(13, '2027-07-01', 2027), 6.5);
  assert.equal(proRataDays(12, '2027-07-01', 2027), 6);
  assert.equal(proRataDays(13, '2027-07-16', 2027), 5.5);
  assert.equal(proRataDays(12, '2027-07-16', 2027), 5.5);
  assert.equal(proRataDays(15, '2026-06-01', 2026), 8.5); // unchanged 2026 behaviour
  assert.equal(proRataDays(13, '2026-07-01', 2027), 13); // joined in an earlier year: full
  assert.equal(proRataDays(13, '2028-01-01', 2027), 0);
});

test('comp-off validity 30 / 60 / 90 days and half-day threshold', () => {
  assert.equal(compOffExpiryDays('2026-10-31'), 30);
  assert.equal(compOffExpiryDays('2026-11-01'), 60);
  assert.equal(compOffExpiryDays('2026-12-31'), 60);
  assert.equal(compOffExpiryDays('2027-01-01'), 90);
  assert.equal(compOffHalfDayMinHours('2026-12-31'), 3);
  assert.equal(compOffHalfDayMinHours('2027-01-01'), 4.5);
});

test('CL rejection lock: from the run until 07:00 IST on 26 Jan', () => {
  const openedAt = new Date('2027-01-01T01:45:00Z'); // 07:15 IST
  assert.equal(casualLockEnd(2027).toISOString(), '2027-01-26T01:30:00.000Z');
  assert.equal(isCasualLockActive(new Date('2026-12-31T10:00:00Z'), 2026, null), false);
  assert.equal(isCasualLockActive(new Date('2027-01-01T01:00:00Z'), 2026, openedAt), false);
  assert.equal(isCasualLockActive(new Date('2027-01-10T05:00:00Z'), 2026, openedAt), true);
  assert.equal(isCasualLockActive(new Date('2027-01-26T01:29:00Z'), 2026, openedAt), true);
  assert.equal(isCasualLockActive(new Date('2027-01-26T01:31:00Z'), 2026, openedAt), false);
});

test('cross-year split by year', () => {
  // 30 Dec -> 2 Jan, 31 Dec a holiday: 1 working day in 2026, 2 in 2027
  assert.deepEqual(balanceParts('2026-12-30', '2027-01-02', 24, 8), [
    { year: 2026, hours: 8 },
    { year: 2027, hours: 16 },
  ]);
  assert.deepEqual(balanceParts('2026-12-14', '2026-12-15', 16, 0), [{ year: 2026, hours: 16 }]);
  // starts on a 2026 holiday: everything in 2027
  assert.deepEqual(balanceParts('2026-12-31', '2027-01-01', 8, 0), [{ year: 2027, hours: 8 }]);
});
