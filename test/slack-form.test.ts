import 'reflect-metadata';
import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { AddressInfo } from 'node:net';
import {
  INestApplication,
  Module,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { drizzle } from 'drizzle-orm/pg-proxy';

import { DatabaseService } from '../src/database/database.service';
import { AuthService } from '../src/modules/auth/auth.service';
import { ConnectorConfig } from '../src/modules/claude-connector/connector.config';
import { TrackerService } from '../src/modules/claude-connector/tracker.service';
import { SlackApi } from '../src/modules/slack/slack-api';
import { SlackController } from '../src/modules/slack/slack.controller';
import { SlackFormService } from '../src/modules/slack/slack-form.service';
import { formView, pack, unpack } from '../src/modules/slack/slack-form.views';
import { isFromSlack } from '../src/modules/slack/slack-signature';
import { TimesheetsService } from '../src/modules/timesheets/timesheets.service';

// Filling a day as a person does it in Slack, over HTTP. The rules and the form are the real ones.
// Slack, the database, sign-in and TimesheetsService are stand-ins. It is noon on Friday 1 January.

const SECRET = 'signing-secret';
const REPLY_TO = 'https://hooks.slack.com/commands/1';
const TODAY = '2027-01-01';
const YESTERDAY = '2026-12-31';
const WEBSITE = '21';
const AD_HOC = '22';

const asha = {
  id: 7,
  orgId: 1,
  email: 'asha@example.org',
  name: 'Asha',
};
let noAccess: string | undefined;
let permissions: string[];
let isBroken: boolean;
let readTakesMs: number;
let saveTakesMs: number;
/** Hours by day and project, such as '2027-01-01 21'. */
let hours: Record<string, number>;
let texts: Record<string, string>;
let logs: string;
let lifelines: number;
let leaves: [from: string, to: string, state: string, duration: string][];
let saved: { userId: number; payload: any }[];

const slackUser = (
  email: string,
  team_id = 'NG',
  is_email_confirmed = true,
) => ({
  team_id,
  is_email_confirmed,
  profile: { email },
});
const slackUsers: Record<string, object> = {
  ASHA: slackUser('Asha@example.org'),
  OTHER_ORG: slackUser('asha@example.org', 'XX'),
  UNCONFIRMED: slackUser('asha@example.org', 'NG', false),
  STUDENT: slackUser('student@example.org'),
};
let shown: any;
let slackRefuses: string | undefined;
/** The hash of the view that is open now. */
let hash: string;
let privateReplies: string[];

const timesheets = {
  isTimesheetEditable: () => true,
  getCurrentCycleBackfill: async () => ({ limit: 3, remaining: lifelines }),
  getMonthlyDashboard: async () => {
    await new Promise((resolve) => setTimeout(resolve, readTakesMs));
    if (isBroken) {
      throw new Error('database down');
    }
    return {
      period: {
        start: '2026-12-26',
        end: '2027-01-25',
        cycleLabel: '26 Dec 2026 - 25 Jan 2027',
      },
      days: ['2026-12-29', '2026-12-30', YESTERDAY, TODAY].map((date) => {
        const entries = projects
          .filter(([id]) => hours[`${date} ${id}`])
          .map(([id, name]) => ({
            id,
            projectId: id,
            projectName: name,
            hours: hours[`${date} ${id}`],
            taskDescription: texts[`${date} ${id}`] ?? 'Earlier work',
          }));
        return {
          date,
          isWorkingDay: true,
          timesheet: entries.length
            ? {
                state: 'draft',
                createdAt: new Date(),
                totalHours: entries.reduce((sum, e) => sum + e.hours, 0),
                entries,
              }
            : null,
        };
      }),
    };
  },
  // Like the real one: one entry for each project and day, with the texts joined.
  createOrUpsert: async (payload: any, userId: number) => {
    await new Promise((resolve) => setTimeout(resolve, saveTakesMs));
    saved.push({ userId, payload });
    const [entry] = payload.entries;
    const place = `${payload.workDate} ${entry.projectId}`;
    hours[place] = (hours[place] ?? 0) + entry.hours;
    texts[place] = [texts[place], entry.taskDescription]
      .filter(Boolean)
      .join(', ');
  },
};

const projects: [id: number, name: string, department: string][] = [
  [21, 'Website', 'Tech'],
  [22, 'Ad-hoc tasks', 'Operations'],
];
const CLOSED = '23';
const connection = drizzle(async (query, params) => {
  if (query.includes('from "projects"')) {
    const found = params.includes('active')
      ? projects
      : [...projects, [Number(CLOSED), 'Old website', 'Tech']];
    return {
      rows: query.includes('left join "departments"')
        ? found
        : found.filter(([id]) => params.includes(id)),
    };
  }
  if (query.includes('from "leave_requests"')) {
    return { rows: params.includes(asha.id) ? leaves : [] };
  }
  if (query.includes('"users"."email" =')) {
    return { rows: params.includes(asha.email) ? [[asha.id]] : [] };
  }
  return { rows: [[null, null]] };
});

@Module({
  controllers: [SlackController],
  providers: [
    SlackApi,
    SlackFormService,
    TrackerService,
    {
      provide: ConfigService,
      useValue: {
        get: (name: string) =>
          name === 'STUB_SLACK_SIGNING_SECRET' ? SECRET : 'bot-token',
      },
    },
    {
      provide: ConnectorConfig,
      useValue: { siteUrl: 'https://site.example.org' },
    },
    { provide: DatabaseService, useValue: { connection } },
    { provide: TimesheetsService, useValue: timesheets },
    {
      provide: AuthService,
      useValue: {
        loadActiveUser: async (id: number) => {
          if (noAccess) {
            throw new UnauthorizedException(noAccess);
          }
          return id === asha.id ? { ...asha, permissions } : null;
        },
      },
    },
  ],
})
class TestModule {}

let app: INestApplication;
let address: string;
const realFetch = globalThis.fetch;

before(async () => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-01T06:30:00Z') });
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (!url.startsWith('https://')) {
      return realFetch(url, init);
    }
    if (url === REPLY_TO) {
      privateReplies.push(init.body as string);
      return Response.json({ ok: true });
    }
    const fields = init.body as URLSearchParams;
    switch (url.replace('https://slack.com/api/', '')) {
      case 'auth.test':
        return Response.json({ ok: true, team_id: 'NG' });
      case 'users.info':
        return Response.json({
          ok: true,
          user: slackUsers[fields.get('user') as string],
        });
      case 'views.update':
        if (slackRefuses) {
          return Response.json({ ok: false, error: slackRefuses });
        }
        if ((fields.get('hash') ?? hash) !== hash) {
          return Response.json({ ok: false, error: 'hash_conflict' });
        }
    }
    shown = JSON.parse(fields.get('view') as string);
    return Response.json({ ok: true, view: { id: 'V1' } });
  });
  const keep = (...parts: unknown[]) => {
    logs += parts.join(' ');
  };
  app = await NestFactory.create(TestModule, {
    logger: { log: keep, warn: keep, error: keep },
    rawBody: true,
  });
  await app.listen(0, '127.0.0.1');
  address = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/slack`;
});
beforeEach(() => {
  noAccess = undefined;
  permissions = ['timesheet:view:self', 'timesheet:edit:self', 'project:view'];
  hours = {};
  texts = {};
  logs = '';
  lifelines = 3;
  leaves = [];
  saved = [];
  shown = undefined;
  slackRefuses = undefined;
  hash = 'first';
  isBroken = false;
  readTakesMs = 0;
  saveTakesMs = 0;
  privateReplies = [];
});
after(async () => {
  await app.close();
  mock.restoreAll();
  mock.timers.reset();
});

function sign(body: string, timestamp: string, secret = SECRET) {
  const digest = createHmac('sha256', secret)
    .update(`v0:${timestamp}:${body}`)
    .digest('hex');
  return `v0=${digest}`;
}

async function fromSlack(fields: Record<string, string>, secret = SECRET) {
  const body = new URLSearchParams(fields).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await realFetch(address, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': sign(body, timestamp, secret),
    },
    body,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** Waits for work that runs after Slack has its answer. */
async function until(done: () => unknown) {
  for (let tries = 0; !done(); tries++) {
    assert.ok(tries < 400, 'nothing happened');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function typeStub(user = 'ASHA', text = '') {
  await fromSlack({
    command: '/stub',
    text,
    user_id: user,
    trigger_id: 'T1',
    response_url: REPLY_TO,
  });
  await until(() => shown && !says(shown, 'Opening your tracker'));
  return shown;
}

const says = (view: unknown, text: string) =>
  JSON.stringify(view).includes(text);
const choice = (value: string) => ({ selected_option: { value } });
/** The fields of a form by name. Their block ids are different in every view. */
const fieldsOf = (view: any) =>
  Object.fromEntries(
    view.blocks
      .filter((block: any) => block.type === 'input')
      .map((block: any) => [
        block.element.action_id,
        { ...block.element, block_id: block.block_id },
      ]),
  );

interface Answers {
  day?: string;
  project?: string;
  hours?: number;
  description?: string;
  lifeline?: boolean;
}

async function submit(view: any, answers: Answers = {}, user = 'ASHA') {
  const given: Record<string, object> = {
    day: choice(answers.day ?? TODAY),
    project: choice(answers.project ?? WEBSITE),
    hours: choice(String(answers.hours ?? 8)),
    description: { value: answers.description ?? 'Fixed the login page.' },
    lifeline: { selected_options: answers.lifeline ? [{ value: 'yes' }] : [] },
  };
  const fields: [name: string, { block_id: string }][] = Object.entries(
    fieldsOf(view),
  );
  const { body } = await fromSlack({
    payload: JSON.stringify({
      type: 'view_submission',
      user: { id: user },
      view: {
        ...view,
        id: 'V1',
        state: {
          values: Object.fromEntries(
            fields.map(([name, { block_id }]) => [
              block_id,
              { [name]: given[name] },
            ]),
          ),
        },
      },
    }),
  });
  if (!body.errors) {
    return body;
  }
  const errors = Object.fromEntries(
    Object.entries(body.errors).map(([blockId, message]) => [
      fields.find(([, { block_id }]) => block_id === blockId)?.[0],
      message,
    ]),
  );
  return { ...body, errors };
}

async function press(view: any, action_id: string) {
  shown = undefined;
  await fromSlack({
    payload: JSON.stringify({
      type: 'block_actions',
      user: { id: 'ASHA' },
      view: { ...view, id: 'V1', hash: 'first' },
      actions: [{ action_id }],
    }),
  });
  await until(() => shown || privateReplies.length > 0);
  return shown;
}

/** Next: the check view, or the errors. */
const next = async (answers?: Answers) => submit(await typeStub(), answers);

test('only requests that Slack signed in the last five minutes are read', async () => {
  const now = Date.now();
  const rawBody = Buffer.from('command=%2Fstub');
  const check = (age: number, signature?: string, body = rawBody) => {
    const timestamp = String(Math.floor(now / 1000) - age);
    return isFromSlack(
      {
        timestamp,
        signature: signature ?? sign(rawBody.toString(), timestamp),
        rawBody: body,
      },
      SECRET,
      now,
    );
  };
  assert.equal(check(0), true);
  assert.equal(check(299), true);
  assert.equal(check(301), false);
  assert.equal(check(-301), false);
  assert.equal(check(0, 'v0=short'), false);
  assert.equal(check(0, undefined, Buffer.from('command=%2Fother')), false);
  assert.equal(isFromSlack({ rawBody }, SECRET), false);

  assert.equal((await fromSlack({ command: '/stub' }, 'guessed')).status, 401);
  assert.equal(shown, undefined);
});

test('it is off until both settings are there', async () => {
  const withSettings = (values: Record<string, string>) =>
    new SlackApi({ get: (name: string) => values[name] } as any).isOn;
  assert.equal(withSettings({}), false);
  assert.equal(withSettings({ STUB_SLACK_BOT_TOKEN: 'x' }), false);
  assert.equal(
    withSettings({ STUB_SLACK_SIGNING_SECRET: 'x', STUB_SLACK_BOT_TOKEN: 'x' }),
    true,
  );
  mock.getter(app.get(SlackApi), 'isOn', () => false, { times: 1 });
  assert.equal((await fromSlack({ command: '/stub' })).status, 404);
});

test('a person sees what will be saved, and that is what is saved', async () => {
  const form = await typeStub('ASHA', 'Fixed the login page');
  assert.equal(fieldsOf(form).day.initial_option.value, TODAY);
  assert.equal(
    fieldsOf(form).description.initial_value,
    'Fixed the login page',
  );

  const { view } = await submit(form, { hours: 7.5 });
  assert.ok(says(view, 'Not saved yet'));
  assert.ok(says(view, 'Fri, 1 Jan'));
  assert.ok(says(view, 'Website\\n7.5 hours'));
  assert.ok(says(view, 'Fixed the login page'));
  assert.equal(saved.length, 0);

  const done = await submit(view);
  assert.deepEqual(saved, [
    {
      userId: asha.id,
      payload: {
        workDate: TODAY,
        entries: [
          {
            projectId: 21,
            hours: 7.5,
            taskDescription: 'Fixed the login page',
          },
        ],
      },
    },
  ]);
  assert.ok(says(done.view, 'Fri, 1 Jan now has 7.5 hours'));
});

test('an empty past day is saved only with the lifeline box ticked', async () => {
  const { view } = await next({ day: YESTERDAY });
  assert.ok(says(view, 'Use 1 of my 3 lifelines'));

  const refused = await submit(view);
  assert.deepEqual(Object.keys(refused.errors), ['lifeline']);
  assert.equal(saved.length, 0);

  const done = await submit(view, { lifeline: true });
  assert.equal(saved.length, 1);
  assert.ok(says(done.view, '1 lifeline used'));

  // Another entry starts on the same day, not on today.
  const again = await press(done.view, 'another');
  assert.equal(fieldsOf(again).day.initial_option.value, YESTERDAY);
});

test('a day that starts to cost a lifeline while the form is open asks first', async () => {
  const { view } = await next({ day: YESTERDAY });
  view.private_metadata = view.private_metadata.replace(
    '"uses_lifeline":true',
    '"uses_lifeline":false',
  );
  const asked = await submit(view);
  assert.equal(saved.length, 0);
  assert.ok(says(asked.view, 'this day changed'));
  assert.ok(says(asked.view, 'Use 1 of my 3 lifelines'));
});

test('hours added elsewhere meanwhile are shown before anything is saved', async () => {
  const { view } = await next({ hours: 4 });
  hours[`${TODAY} ${WEBSITE}`] = 3;
  const asked = await submit(view);
  assert.equal(saved.length, 0);
  assert.ok(says(asked.view, 'Already saved for this day: Website 3 hours'));
  assert.ok(says(asked.view, 'after this: 7 hours'));

  await submit(asked.view);
  assert.equal(hours[`${TODAY} ${WEBSITE}`], 7);
});

test('pressing Save again shows what was saved and adds nothing', async () => {
  const { view } = await next({ hours: 4 });
  saveTakesMs = 50;
  const both = await Promise.all([submit(view), submit(view)]);
  const later = await submit(view);
  for (const answer of [...both, later]) {
    assert.ok(says(answer.view, 'now has 4 hours'));
  }
  assert.equal(saved.length, 1);

  // Also after more was added elsewhere.
  hours[`${TODAY} ${AD_HOC}`] = 1;
  assert.ok(says((await submit(view)).view, 'now has 5 hours'));
  assert.equal(saved.length, 1);

  // And when the day has no room for it a second time.
  texts[`${TODAY} ${AD_HOC}`] = 'Replied to mails';
  const answers = {
    project: AD_HOC,
    hours: 1,
    description: 'Replied to mails',
  };
  const full = (await next(answers)).view;
  await submit(full);
  const again = (await submit(full)).view;
  assert.ok(says(again, 'because this day changed'));
  assert.ok(says(again, 'at most 2 hours a day'));
  assert.equal(saved.length, 2);
});

test('"saved" is not said when somebody else added the same hours', async () => {
  const place = `${TODAY} ${WEBSITE}`;
  hours[place] = 2;
  texts[place] = 'Fixed the login page';
  const { view } = await next({ hours: 1 });
  assert.ok(says(view, 'Website already has this text'));

  // On another project, and on the same one.
  for (const place of [`${TODAY} ${AD_HOC}`, `${TODAY} ${WEBSITE}`]) {
    hours[place] = (hours[place] ?? 0) + 1;
    const asked = await submit(view);
    assert.equal(asked.view.title.text, 'Check and save');
    assert.ok(says(asked.view, 'Website already has this text'));
    hours[place] -= 1;
  }
  assert.equal(saved.length, 0);

  hours = { [place]: 2 };
  texts = { [place]: 'Planned the week' };
  const other = await next({ hours: 1 });
  hours[place] = 3;
  assert.ok(says((await submit(other.view)).view, 'this day changed'));
  assert.equal(saved.length, 0);

  // Two windows on the same empty day, with one text inside the other.
  for (const longer of ['Code review and release', 'Release, Code review']) {
    hours = {};
    texts = {};
    const first = await next({ hours: 2, description: longer });
    const second = await next({ hours: 2, description: 'Code review' });
    assert.equal((await submit(first.view)).view.title.text, 'Saved');
    const asked = (await submit(second.view)).view;
    assert.ok(says(asked, 'Nothing was saved just now'));
    assert.ok(says(asked, 'Website already has this text'));
  }
});

test('a "no" from the rules points at the field it is about', async () => {
  hours[`${TODAY} ${WEBSITE}`] = 10;
  const errors = async (answers: Answers) => (await next(answers)).errors;
  assert.match((await errors({ hours: 3 })).hours, /can take only 2 more/);
  assert.match(
    (await errors({ project: AD_HOC, hours: 2.5, day: YESTERDAY })).hours,
    /at most 2 hours a day/,
  );
  assert.match((await errors({ project: CLOSED, hours: 1 })).project, /closed/);
  assert.match((await errors({ day: '2026-11-02' })).day, /outside/);
  assert.match(
    (await errors({ description: 'Calls. . . . .' })).description,
    /10/,
  );
  assert.match((await errors({ hours: 1.25 })).hours, /Pick/);
});

test('no hours on a day inside a leave, even one that is a day off', async () => {
  const offered = async () => {
    shown = undefined;
    const { options } = fieldsOf(await typeStub()).day;
    return options.map((option: any) => option.value);
  };
  leaves = [[YESTERDAY, TODAY, 'approved', 'full_day']];
  assert.deepEqual(await offered(), ['2026-12-30', '2026-12-29']);
  leaves = [[YESTERDAY, YESTERDAY, 'pending', 'full_day']];
  assert.deepEqual(await offered(), [TODAY, '2026-12-30', '2026-12-29']);
  leaves = [[YESTERDAY, YESTERDAY, 'rejected', 'full_day']];
  assert.equal((await offered()).length, 4);

  leaves = [[TODAY, TODAY, 'approved', 'half_day']];
  shown = undefined;
  assert.match((await next({ hours: 6 })).errors.hours, /can take only 5.5/);
});

test('the form says why a day is not in the list', async () => {
  leaves = [[TODAY, TODAY, 'approved', 'full_day']];
  const form = await typeStub();
  assert.ok(says(form, 'Fri, 1 Jan is not here. There is a full-day leave'));
  const names = JSON.stringify(fieldsOf(form).project.option_groups);
  assert.ok(names.includes('Website') && !names.includes('Old website'));

  leaves = [];
  lifelines = 0;
  shown = undefined;
  const noneLeft = await typeStub();
  assert.equal(fieldsOf(noneLeft).day.options.length, 1);
  assert.ok(says(noneLeft, 'An empty past day needs one'));
});

test('a person is found only by the confirmed email of our own workspace', async () => {
  assert.ok(says(await typeStub('OTHER_ORG'), 'could not find'));
  shown = undefined;
  assert.ok(says(await typeStub('UNCONFIRMED'), 'could not find'));
  shown = undefined;
  assert.ok(says(await typeStub('STUDENT'), 'no account for student@'));
});

test('losing access to STUB stops a form that is already open', async () => {
  const { view } = await next();
  const answers: [() => void, string][] = [
    [() => (noAccess = 'Account suspended.'), 'Account suspended'],
    [() => (noAccess = 'Details missing. Please log in again.'), 'PnC team'],
    [
      () => {
        noAccess = undefined;
        permissions = [];
      },
      'Sign in once on the website',
    ],
  ];
  for (const [change, reason] of answers) {
    change();
    assert.ok(says((await submit(view)).view, reason));
  }
  assert.equal(saved.length, 0);
});

test('what a person wrote is not lost when something breaks', async () => {
  const words = 'Fixed the login page';
  const form = await typeStub();
  const { view } = await submit(form);
  isBroken = true;
  const { errors } = await submit(form);
  assert.match(errors.description, /Press Next again/);

  const answer = await submit(view);
  assert.ok(says(answer.view, 'could not confirm'));
  assert.ok(says(answer.view, words));

  shown = undefined;
  assert.ok(says(await typeStub('ASHA', words), words));

  slackRefuses = 'internal_error';
  assert.equal(await press(view, 'back'), undefined);
  assert.match(privateReplies[0], /type \/stub again/);
  assert.ok(privateReplies[0].includes(words));

  assert.match(logs, /save user=7 failed/);
  assert.ok(!logs.includes(words));
});

test('a button pressed twice does not wipe what was typed in between', async () => {
  const { view } = await next();
  hash = 'second';
  shown = undefined;
  await fromSlack({
    payload: JSON.stringify({
      type: 'block_actions',
      user: { id: 'ASHA' },
      view: { ...view, id: 'V1', hash: 'first' },
      actions: [{ action_id: 'back' }],
    }),
  });
  await until(() => logs.match(/form user=7 ok/g)?.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(shown, undefined);
  assert.deepEqual(privateReplies, []);
});

test('Slack gets an answer in time when STUB is slow', async () => {
  const form = await typeStub();
  readTakesMs = 2200;
  const late = await submit(form);
  assert.match(late.errors.description, /Press Next again/);

  readTakesMs = 0;
  saveTakesMs = 2050;
  const first = (await submit(form)).view;
  shown = undefined;
  assert.ok(says((await submit(first)).view, 'Saving…'));
  const answeredAt = performance.now();
  await until(() => shown);
  assert.ok(says(shown, 'now has 8 hours'));
  // Not sooner, or "Saving…" could come last.
  assert.ok(performance.now() - answeredAt > 400);

  // The same when the form was closed meanwhile.
  const second = (await next({ hours: 1 })).view;
  slackRefuses = 'not_found';
  assert.ok(says((await submit(second)).view, 'Saving…'));
  await until(() => privateReplies.length > 0);
  assert.match(privateReplies[0], /Saved\. Fri, 1 Jan now has 9 hours/);
});

test('going back keeps the draft, whatever is in it', async () => {
  const description = 'One\n"two" \\ three\n\nनमस्ते <b>&';
  const { view } = await next({ day: YESTERDAY, hours: 4, description });
  const fields = fieldsOf(await press(view, 'back'));
  assert.equal(fields.day.initial_option.value, YESTERDAY);
  assert.equal(fields.project.initial_option.value, WEBSITE);
  assert.equal(fields.hours.initial_option.value, '4');
  assert.equal(fields.description.initial_value, description);
});

test("the form keeps to Slack's limits", async () => {
  const draft = {
    date: TODAY,
    project_id: 123456,
    hours: 11.5,
    description: '"\n'.repeat(1000),
  };
  const carried = {
    reply_to: `https://hooks.slack.com/commands/${'x'.repeat(100)}`,
    draft,
    hours_already_logged: 11.5,
    after_saving: 'x'.repeat(20),
    uses_lifeline: false,
  };
  assert.ok(pack(carried).length <= 3000);
  assert.deepEqual(unpack(pack(carried)), carried);

  const many = Array.from({ length: 250 }, (_, index) => ({
    project_id: index + 1,
    name: `${index} ${'name '.repeat(30)}`,
    department: 'Tech',
  }));
  many[0] = { project_id: 1, name: ' ', department: 'Tech' };
  const tracker = {
    days: [{ date: TODAY, can_add_hours: true, kind: 'working day' }],
  };
  const view: any = formView(
    tracker as any,
    { recently_used: [many[5]], projects: many } as any,
    {},
  );
  const { option_groups: groups, initial_option } = fieldsOf(view).project;
  assert.deepEqual(
    groups.map((group: any) => group.options.length),
    [1, 100, 100, 49],
  );
  const options = groups.flatMap((group: any) => group.options);
  assert.equal(new Set(options.map((o: any) => o.value)).size, 250);
  assert.ok(options.every((o: any) => o.text.text.length <= 75));
  assert.ok(options.every((o: any) => o.text.text.trim()));
  // Somebody with one project gets it filled in.
  assert.equal(initial_option.value, '6');
});
