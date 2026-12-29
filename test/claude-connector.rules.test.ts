import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  businessDay,
  CycleFacts,
  DayFacts,
  dayStatus,
  earliestOpenDay,
} from '../src/modules/claude-connector/tracker.rules';
import {
  isAllowedCallback,
  isAllowedClient,
  isAllowedOrigin,
} from '../src/modules/claude-connector/connector.config';
import { CallLimiter } from '../src/modules/claude-connector/call-limiter';
import { describeFault } from '../src/modules/claude-connector/tracker-tools';

const cycle: CycleFacts = {
  today: '2027-01-07',
  start: '2026-12-26',
  end: '2027-01-25',
  lifelinesLeft: 2,
  dateOfExit: null,
};
const earliest = '2027-01-04';

const status = (
  day: Partial<DayFacts> & { date: string },
  facts: Partial<CycleFacts> = {},
) =>
  dayStatus(
    { isWorkingDay: true, sheet: null, leave: null, ...day },
    { ...cycle, ...facts },
    earliest,
  );
const whyNot = (...args: Parameters<typeof status>) => {
  const result = status(...args);
  return result.can_add_hours ? null : result.why_not;
};
const sheet = (hours: number, state = 'draft', editable = true) => ({
  hours,
  state,
  editable,
});

test('until 7 AM in India, STUB is still on the day before', () => {
  const day = new Date('2027-01-01T00:00:00Z');
  assert.equal(businessDay(day, 0), '2026-12-31');
  assert.equal(businessDay(day, 6), '2026-12-31');
  assert.equal(businessDay(day, 7), '2027-01-01');
});

test('the last three working days are open, with the days off between them', () => {
  const days = [
    ['2026-12-31', true],
    ['2027-01-01', true],
    ['2027-01-02', false],
    ['2027-01-03', false],
    ['2027-01-04', true],
    ['2027-01-05', true],
    ['2027-01-06', true],
  ].map(([date, isWorkingDay]) => ({
    date: date as string,
    isWorkingDay: isWorkingDay as boolean,
  }));
  assert.equal(earliestOpenDay(days, '2027-01-07'), '2027-01-04');
  assert.equal(earliestOpenDay(days, '2027-01-05'), '2026-12-31');
  // Too early in the cycle for three working days: the start of the cycle is the limit.
  assert.equal(earliestOpenDay(days, '2027-01-02'), '');
});

test('today is free, an empty past day costs a lifeline, an opened one does not', () => {
  assert.deepEqual(status({ date: '2027-01-07' }), {
    can_add_hours: true,
    most_hours_to_add: 12,
    uses_lifeline: false,
  });
  assert.deepEqual(status({ date: '2027-01-06' }), {
    can_add_hours: true,
    most_hours_to_add: 12,
    uses_lifeline: true,
  });
  assert.deepEqual(status({ date: '2027-01-06', sheet: sheet(4.5) }), {
    can_add_hours: true,
    most_hours_to_add: 7.5,
    uses_lifeline: false,
  });
});

test('no lifelines left closes empty past days only', () => {
  const none = { lifelinesLeft: 0 };
  assert.match(whyNot({ date: '2027-01-06' }, none) ?? '', /none are left/);
  assert.equal(whyNot({ date: '2027-01-06', sheet: sheet(4) }, none), null);
  assert.equal(whyNot({ date: '2027-01-07' }, none), null);
});

test('days that cannot be filled say why', () => {
  assert.match(whyNot({ date: '2027-01-08' }) ?? '', /not started yet/);
  assert.match(whyNot({ date: '2026-12-25' }) ?? '', /outside the current/);
  assert.match(whyNot({ date: '2027-01-01' }) ?? '', /last 3 working days/);
  assert.match(
    whyNot({ date: '2027-01-07' }, { dateOfExit: '2027-01-06' }) ?? '',
    /after the date of exit/,
  );
  assert.match(
    whyNot({ date: '2027-01-06', sheet: sheet(4, 'draft', false) }) ?? '',
    /until 7 AM/,
  );
  for (const state of ['submitted', 'approved', 'locked']) {
    assert.match(
      whyNot({ date: '2027-01-07', sheet: sheet(4, state) }) ?? '',
      new RegExp(`already ${state}`),
    );
  }
  assert.equal(
    whyNot({ date: '2027-01-07', sheet: sheet(4, 'rejected') }),
    null,
  );
});

test('leave: full day closes the day, half day leaves room for 5.5 hours', () => {
  assert.match(
    whyNot({ date: '2027-01-07', leave: 'full_day' }) ?? '',
    /full-day leave/,
  );
  assert.deepEqual(
    status({ date: '2027-01-07', leave: 'half_day', sheet: sheet(2) }),
    { can_add_hours: true, most_hours_to_add: 3.5, uses_lifeline: false },
  );
  assert.match(
    whyNot({ date: '2027-01-07', leave: 'half_day', sheet: sheet(5.5) }) ?? '',
    /5\.5 with a half-day leave/,
  );
  assert.match(
    whyNot({ date: '2027-01-07', sheet: sheet(12) }) ?? '',
    /most hours it can take \(12\)/,
  );
});

test('sign-in codes go only to Claude or to an app on the same computer', () => {
  for (const good of [
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
    'http://localhost:53124/callback',
    'http://127.0.0.1:8080/callback',
    'http://[::1]:8080/callback',
  ]) {
    assert.equal(isAllowedCallback(good), true, good);
  }
  for (const bad of [
    undefined,
    '',
    'not a url',
    'https://evil.example/api/mcp/auth_callback',
    'https://claude.ai.evil.example/api/mcp/auth_callback',
    'https://claude.ai@evil.example/api/mcp/auth_callback',
    'https://claude.ai/api/mcp/auth_callback/more',
    'https://claude.ai/api/mcp/auth_callback?next=https://evil.example',
    'https://claude.ai/some/other/page',
    'http://claude.ai/api/mcp/auth_callback',
    'http://localhost.evil.example/callback',
    'http://user:password@localhost/callback',
    'https://localhost/callback',
    'javascript:alert(1)',
  ]) {
    assert.equal(isAllowedCallback(bad), false, bad);
  }
});

test('only Claude may ask, and only Claude pages may call from a browser', () => {
  assert.equal(isAllowedClient('claude'), true);
  assert.equal(
    isAllowedClient('https://claude.ai/oauth/mcp-oauth-client-metadata'),
    true,
  );
  assert.equal(isAllowedClient('https://evil.example/client'), false);
  assert.equal(isAllowedClient('http://claude.ai/client'), false);
  assert.equal(isAllowedClient(undefined), false);

  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin('https://claude.ai'), true);
  assert.equal(isAllowedOrigin('http://localhost:6274'), true);
  assert.equal(isAllowedOrigin('https://evil.example'), false);
  assert.equal(isAllowedOrigin('null'), false);
});

test('the limit counts every call, also when several come in one request', () => {
  const limiter = new CallLimiter(5, 1000);
  assert.equal(limiter.allow(1, 3, 0), true);
  assert.equal(limiter.allow(1, 3, 10), false);
  assert.equal(limiter.allow(1, 2, 20), true);
  assert.equal(limiter.allow(1, 1, 30), false);
  assert.equal(limiter.allow(2, 5, 30), true);
  assert.equal(limiter.allow(1, 3, 1000), true);
});

test('a fault is logged with its reason and place, without what was being saved', () => {
  const fault = Object.assign(
    new Error(
      'Failed query: insert into "entries" values ($1, $2)\nparams: 7.5,Private text\n    at the hospital',
    ),
    { cause: new Error('value too long') },
  );
  const logged = describeFault(fault);

  assert.match(logged, /insert into "entries"/);
  assert.match(logged, /value too long/);
  assert.match(logged, /\n\s+at .*rules\.test/);
  assert.doesNotMatch(logged, /Private|hospital|7\.5/);
});
