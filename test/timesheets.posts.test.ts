import 'reflect-metadata';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { DrizzleQueryError } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { TimesheetsService } from '../src/modules/timesheets/timesheets.service';

// What a project's channel gets after an entry is edited. The queries are the real ones, and these
// two lists stand in for the tables they run on.

type State = 'pending' | 'sent' | 'error';
let entries: { projectId: number; day: string; hours: string; text: string }[];
let posts: { channel: string; state: State; payload: any }[];

const ASHA = 7;
const WEBSITE = 21;
const APP = 22;
const TODAY = '2026-12-29T00:00:00.000Z';
const YESTERDAY = '2026-12-28T00:00:00.000Z';
const NAMES: Record<number, string> = { [WEBSITE]: 'Website', [APP]: 'App' };

function run(query: string, params: unknown[]): unknown[][] {
  const asksFor = (...values: unknown[]) =>
    values.every((value) => params.includes(value));

  if (query.startsWith('insert into "notifications"')) {
    const [, channel, , , payload, state] = params as string[];
    posts.push({
      channel,
      state: state as State,
      payload: JSON.parse(payload),
    });
    return [];
  }
  if (query.includes('from "timesheet_entries"')) {
    return entries
      .filter(({ projectId, day }) => asksFor(projectId, day))
      .map(({ projectId, hours, text }) => [
        ...[hours, text, null],
        ...[ASHA, 'Asha', 'asha@example.org', null],
        ...[projectId, NAMES[projectId], `C-${NAMES[projectId]}`, null],
      ]);
  }
  const anyChannel = !asksFor('slack') && !asksFor('discord');
  const found = posts.filter(
    ({ channel, state, payload }) =>
      asksFor(state, String(payload.projectId), payload.workDate) &&
      (anyChannel || asksFor(channel)),
  );
  if (query.startsWith('delete from "notifications"')) {
    posts = posts.filter((post) => !found.includes(post));
  } else {
    assert.match(query, /^select "id" from "notifications"/);
  }
  return found.map(() => [1]);
}

const createService = (connection: unknown) =>
  new TimesheetsService(
    { connection } as any,
    {} as any,
    {} as any,
    { createLog: async () => undefined } as any,
    { syncTimesheetToGoogleSheet: async () => undefined } as any,
  );
const service = createService(
  drizzle(async (query, params) => ({ rows: run(query, params) })),
);

const entry = (projectId: number, hours: string, text: string, day = TODAY) =>
  entries.push({ projectId, day, hours, text });
const post = (state: State, projectId: number, day = TODAY) =>
  posts.push({
    channel: 'slack',
    state,
    payload: { projectId, workDate: day, hours: 1, description: 'Old text' },
  });
const edit = (places: [projectId: number, day: string][], isOwnEdit = true) =>
  service['requeueTimesheetPosts'](
    1,
    ASHA,
    places.map(([projectId, day]) => ({ projectId, workDate: new Date(day) })),
    isOwnEdit,
  );
/** What goes out at the next 9 AM. */
const waiting = () =>
  posts
    .filter(({ state }) => state === 'pending')
    .map(
      ({ payload }) =>
        `${payload.projectName}, ${payload.workDate.slice(0, 10)}: ` +
        `${payload.hours} h, ${payload.description}`,
    );

Logger.overrideLogger(false);
beforeEach(() => {
  entries = [];
  posts = [];
});

test('a post that still waits is made again from the day as it is now', async () => {
  post('pending', WEBSITE);
  entry(WEBSITE, '3.00', 'Fixed the login page');
  entry(WEBSITE, '1.50', 'Tested it on a phone');
  await edit([[WEBSITE, TODAY]]);
  assert.deepEqual(waiting(), [
    'Website, 2026-12-29: 4.5 h, Fixed the login page; Tested it on a phone',
  ]);
});

test('a correction after the post went out does not post again', async () => {
  post('sent', WEBSITE);
  entry(WEBSITE, '3.00', 'Fixed the login page');
  await edit([[WEBSITE, TODAY]]);
  assert.deepEqual(waiting(), []);
});

test('nor does correcting the date after the post went out', async () => {
  post('sent', WEBSITE);
  entry(WEBSITE, '3.00', 'Fixed the login page', YESTERDAY);
  await edit([
    [WEBSITE, TODAY],
    [WEBSITE, YESTERDAY],
  ]);
  assert.deepEqual(waiting(), []);
});

test('hours added after the post went out wait for the next one, and an edit changes that', async () => {
  post('sent', WEBSITE);
  post('pending', WEBSITE);
  entry(WEBSITE, '5.00', 'Fixed the login page');
  await edit([[WEBSITE, TODAY]]);
  assert.deepEqual(waiting(), [
    'Website, 2026-12-29: 5 h, Fixed the login page',
  ]);
});

test('an entry moved to another project takes its waiting post along', async () => {
  post('pending', WEBSITE);
  entry(APP, '3.00', 'Fixed the login page');
  await edit([
    [WEBSITE, TODAY],
    [APP, TODAY],
  ]);
  assert.deepEqual(waiting(), ['App, 2026-12-29: 3 h, Fixed the login page']);
});

test('after the post went out, only a project that had none gets one', async () => {
  post('sent', WEBSITE);
  entry(WEBSITE, '2.00', 'Wrote the release notes');
  entry(APP, '3.00', 'Fixed the login page');
  await edit([
    [WEBSITE, TODAY],
    [APP, TODAY],
  ]);
  assert.deepEqual(waiting(), ['App, 2026-12-29: 3 h, Fixed the login page']);
});

test('a post that failed to go out is made again', async () => {
  post('error', WEBSITE);
  entry(WEBSITE, '3.00', 'Fixed the login page');
  await edit([[WEBSITE, TODAY]]);
  assert.equal(waiting().length, 1);
});

test('an admin changes a waiting post, but never starts one for an old day', async () => {
  entry(WEBSITE, '3.00', 'Fixed the login page');
  await edit([[WEBSITE, TODAY]], false);
  assert.deepEqual(waiting(), []);

  post('pending', WEBSITE);
  await edit([[WEBSITE, TODAY]], false);
  assert.deepEqual(waiting(), [
    'Website, 2026-12-29: 3 h, Fixed the login page',
  ]);
});

test('an edit stays saved when its post fails, and the log does not repeat the text', async (t) => {
  const saved = {
    id: 5,
    timesheetId: 3,
    projectId: WEBSITE,
    workDate: new Date(),
    createdAt: new Date(),
    hoursDecimal: '3.00',
    taskDescription: 'Fixed the login page',
  };
  // Every query answers with the saved entry.
  const query: any = new Proxy(() => query, {
    get: (_, key) =>
      key === 'then'
        ? (done: (rows: unknown[]) => void) => done([saved])
        : query,
  });
  const failing = createService(query);
  failing['recalculateAndPersistPayableDaysForCycle'] = async () => undefined;
  failing['requeueTimesheetPosts'] = async () => {
    throw new DrizzleQueryError(
      'insert into "notifications"',
      [saved.taskDescription],
      new Error('connection lost'),
    );
  };
  const warn = t.mock.method(Logger.prototype, 'warn', () => undefined);

  const result = await failing.updateTimesheetEntry(
    saved.id,
    ASHA,
    { activities: saved.taskDescription },
    1,
    { id: ASHA, roles: ['employee'] } as any,
  );

  assert.equal(result, saved);
  assert.equal(warn.mock.callCount(), 1);
  const [logged] = warn.mock.calls[0].arguments;
  assert.match(logged, /connection lost/);
  assert.doesNotMatch(logged, /login page/);
});
