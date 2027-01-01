import { createHash, randomUUID } from 'node:crypto';

import {
  MAX_HOURS_PER_DAY,
  MIN_HOURS_PER_ENTRY,
  roundHours,
} from '../claude-connector/tracker.rules';
import type { TrackerService } from '../claude-connector/tracker.service';

/**
 * What a person sees in Slack: the form, the check before saving, and what was saved.
 * Names and descriptions are always sent as plain text, so nothing in them can act as formatting.
 * https://docs.slack.dev/reference/views/modal-views/
 */

type Tracker = Awaited<ReturnType<TrackerService['getCurrentTracker']>>;
type Projects = Awaited<ReturnType<TrackerService['listProjects']>>;
type Preview = Awaited<ReturnType<TrackerService['previewDay']>>;
export type Saved = Awaited<ReturnType<TrackerService['saveDay']>>;

export type View = { type: 'modal' } & Record<string, unknown>;

interface Option {
  text: { type: 'plain_text'; text: string };
  value: string;
  description?: { type: 'plain_text'; text: string };
}

/** One entry on its way from the form to the tracker. */
export interface Draft {
  date: string;
  project_id: number;
  hours: number;
  description: string;
}

/** What a view carries along unseen, because Slack gives each answer without the earlier ones. */
export interface Carried {
  /** Where to answer if the person closes the form before it is done. */
  reply_to?: string;
  /** The day that was just saved, for another entry on the same day. */
  day?: string;
  /** What was typed after /stub, until the form has it. */
  written?: string;
  draft?: Draft;
  hours_already_logged?: number;
  /** What the draft's project will have once it is saved, see onSameProject(). */
  after_saving?: string;
  uses_lifeline?: boolean;
}

export const FORM = 'stub_form';
export const CHECK = 'stub_check';
/** The action id of each field. Its block id is different in every view, see input(). */
export const FIELD = {
  day: 'day',
  project: 'project',
  hours: 'hours',
  description: 'description',
  lifeline: 'lifeline',
} as const;
export const BUTTON = { back: 'back', another: 'another', site: 'site' };

export const DAY_CHANGED =
  'Nothing was saved just now, because this day changed after you opened the form.';

const MAX_TEXT = 3000;
const MAX_OPTION_TEXT = 75;
const MAX_OPTIONS_PER_GROUP = 100;
/** The check view carries the description, and Slack lets a view carry 3000 characters. */
export const MAX_DESCRIPTION_LENGTH = 2000;

export const HOUR_CHOICES = Array.from(
  { length: (MAX_HOURS_PER_DAY - MIN_HOURS_PER_ENTRY) * 2 + 1 },
  (_, index) => MIN_HOURS_PER_ENTRY + index / 2,
);

export function formView(
  tracker: Tracker,
  projects: Projects,
  carried: Carried,
): View {
  const { draft } = carried;
  const written = writtenBy(carried);
  const days = openDays(tracker).map(dayOption);
  const groups = projectGroups(projects);
  const hours = HOUR_CHOICES.map((choice) =>
    option(hoursText(choice), String(choice)),
  );
  const today = tracker.days.find(({ date }) => date === tracker.today);
  const onlyProject =
    projects.recently_used.length === 1
      ? projects.recently_used[0].project_id
      : undefined;
  return modal('Fill my tracker', 'Cancel', {
    callback_id: FORM,
    submit: plain('Next'),
    private_metadata: pack({ reply_to: carried.reply_to }),
    blocks: [
      input(
        FIELD.day,
        'Day',
        {
          ...select(
            'Pick a day',
            days,
            draft?.date ?? carried.day ?? tracker.today,
          ),
          options: days,
        },
        'Only days you can still fill are here. A new day starts at 7 AM.',
      ),
      ...(today && !today.can_add_hours
        ? [note(`${dateText(today.date)} is not here. ${today.why_not}`)]
        : []),
      input(FIELD.project, 'Project', {
        ...select(
          'Pick a project',
          groups.flatMap((group) => group.options),
          String(draft?.project_id ?? onlyProject),
        ),
        option_groups: groups,
        show_search_input: true,
      }),
      input(FIELD.hours, 'Hours', {
        ...select('Pick the hours', hours, String(draft?.hours)),
        options: hours,
      }),
      input(
        FIELD.description,
        'What did you do?',
        {
          type: 'plain_text_input',
          multiline: true,
          max_length: MAX_DESCRIPTION_LENGTH,
          ...(written && {
            initial_value: written.slice(0, MAX_DESCRIPTION_LENGTH),
          }),
        },
        "Your project's channel sees this at 9 AM, so leave out anything private.",
      ),
      note(
        `Lifelines left: ${tracker.lifelines_left} of ${tracker.lifelines_per_cycle}. ` +
          (tracker.lifelines_left > 0
            ? 'One is used when you fill an empty past day.'
            : 'An empty past day needs one, so those days are not here.'),
      ),
    ],
  });
}

export function checkView(
  draft: Draft,
  preview: Preview,
  carried: Carried,
  changed = false,
): View {
  const { day, hours, projects, lifelines_left: lifelines } = preview;
  const [project] = projects;
  const already = day.entries.map(
    (entry) => `${entry.project ?? 'No project'} ${hoursText(entry.hours)}`,
  );
  const { has_text, after_saving } = onSameProject(day, draft);
  const save = day.uses_lifeline
    ? 'tick the box below and press Save.'
    : 'press Save.';
  return modal('Check and save', 'Cancel', {
    callback_id: CHECK,
    submit: plain('Save'),
    private_metadata: pack({
      ...carried,
      draft,
      hours_already_logged: day.logged_hours,
      after_saving,
      uses_lifeline: day.uses_lifeline,
    }),
    blocks: [
      text(
        [
          changed ? DAY_CHANGED : 'Not saved yet.',
          ...(has_text
            ? [
                `${project.name} already has this text for this day. Saving adds ${hoursText(hours)} more.`,
              ]
            : []),
          changed ? `Check it again, then ${save}` : `To save it, ${save}`,
        ].join(' '),
      ),
      { type: 'header', text: plain(dateText(day.date)) },
      text(`${project.name}\n${hoursText(draft.hours)}`),
      text(draft.description),
      { type: 'divider' },
      ...(already.length > 0
        ? [note(`Already saved for this day: ${already.join(', ')}.`)]
        : []),
      note(`Day's total after this: ${hoursText(day.logged_hours + hours)}.`),
      ...(day.kind === 'working day'
        ? []
        : [note(`This day is a ${day.kind}. Save it only if you worked.`)]),
      ...(day.uses_lifeline
        ? [
            input(
              FIELD.lifeline,
              'This past day is empty, so it uses a lifeline',
              {
                type: 'checkboxes',
                options: [
                  option(
                    lifelines === 1
                      ? 'Use my last lifeline'
                      : `Use 1 of my ${lifelines} lifelines`,
                    'yes',
                  ),
                ],
              },
            ),
          ]
        : []),
      { type: 'actions', elements: [button(BUTTON.back, 'Change something')] },
    ],
  });
}

export function savedView(
  { day, lifelines_left, see_it_in_stub }: Saved,
  usedLifeline: boolean,
  carried: Carried,
): View {
  return modal('Saved', 'Done', {
    private_metadata: pack({ reply_to: carried.reply_to, day: day?.date }),
    blocks: [
      text(savedText(day)),
      ...(day?.entries ?? []).map((entry) =>
        text(
          cut(
            `${entry.project ?? 'No project'}, ${hoursText(entry.hours)}\n${entry.description ?? ''}`,
            MAX_TEXT,
          ),
        ),
      ),
      ...(usedLifeline
        ? [note(`1 lifeline used, ${lifelines_left} left in this cycle.`)]
        : []),
      note(
        'Something wrong? Ask in #help-stub-tracker. Filling the form again adds more hours.',
      ),
      {
        type: 'actions',
        elements: [
          button(BUTTON.another, 'Fill another entry'),
          linkButton(see_it_in_stub),
        ],
      },
    ],
  });
}

export function savedText(day: Saved['day']): string {
  return day
    ? `Saved. ${dateText(day.date)} now has ${hoursText(day.logged_hours)}.`
    : 'Saved.';
}

/** A view for the moment before the real one, with a way out in case that never comes. */
export function waitingView(message: string, wayOut: string): View {
  return modal('STUB', 'Close', {
    blocks: [
      text(message),
      note(`If this does not change in a minute, close it and ${wayOut}`),
    ],
  });
}

/** A view that says why something cannot be done. */
export function messageView(
  message: string,
  siteUrl: string,
  written?: string,
): View {
  return modal('STUB', 'Close', {
    blocks: [
      ...messageBlocks(message, written),
      { type: 'actions', elements: [linkButton(siteUrl)] },
    ],
  });
}

/** A message, and what the person wrote when it would be lost, so they can copy it. */
export function messageBlocks(message: string, written?: string): object[] {
  return [
    text(message),
    ...(written
      ? [
          note('What you wrote, so you can copy it:'),
          text(cut(written, MAX_TEXT)),
        ]
      : []),
  ];
}

export function writtenBy({ draft, written }: Carried): string | undefined {
  return draft?.description ?? written;
}

/**
 * The draft against what the day has on its project now. STUB keeps one entry for each project and
 * day and adds new text after a comma, unless it is there already. So what the project will have can
 * be known before saving, and seeing exactly that later shows that this very entry was saved. When
 * the text is there already, others could have added the same hours, so then there is no such proof.
 */
export function onSameProject(day: Saved['day'], draft: Draft) {
  const entries = (day?.entries ?? []).filter(
    (entry) => entry.project_id === draft.project_id,
  );
  const hours = entries.reduce((sum, entry) => sum + entry.hours, 0);
  const words = entries.map((entry) => entry.description).filter(Boolean);
  const has_text = words
    .join(', ')
    .toLowerCase()
    .includes(draft.description.toLowerCase());
  return {
    has_text,
    now: fingerprint(hours, words),
    after_saving: has_text
      ? undefined
      : fingerprint(hours + draft.hours, [...words, draft.description]),
  };
}

/** Short, because a view carries only 3000 characters. */
function fingerprint(hours: number, words: (string | null)[]): string {
  return createHash('sha256')
    .update(`${roundHours(hours)} ${words.join(', ')}`)
    .digest('base64url')
    .slice(0, 20);
}

/** Days that can take hours now, newest first. */
export function openDays(tracker: Tracker) {
  return tracker.days.filter((day) => day.can_add_hours).reverse();
}

/** The description goes last and as it is, because JSON would make it longer. */
export function pack({ draft, ...carried }: Carried): string {
  const { description = '', ...rest } = draft ?? {};
  return `${JSON.stringify({ ...carried, ...(draft && { draft: rest }) })}\n${description}`;
}

export function unpack(metadata: string): Carried {
  const end = metadata.indexOf('\n');
  if (end < 0) {
    return {};
  }
  const carried = JSON.parse(metadata.slice(0, end)) as Carried;
  if (carried.draft) {
    carried.draft.description = metadata.slice(end + 1);
  }
  return carried;
}

function dayOption(day: ReturnType<typeof openDays>[number]) {
  const facts = [
    day.logged_hours > 0 ? `${hoursText(day.logged_hours)} saved` : 'Empty',
    ...(day.can_add_hours && day.uses_lifeline ? ['uses 1 lifeline'] : []),
    ...(day.kind === 'working day' ? [] : [day.kind]),
    ...(day.leave ? [`${day.leave.split(',')[0]} leave`] : []),
  ];
  return option(dateText(day.date), day.date, facts.join(', '));
}

function projectGroups({ recently_used, projects }: Projects) {
  const groups = new Map<string, Option[]>();
  const add = (label: string, project: Projects['projects'][number]) => {
    const options = groups.get(label) ?? [];
    groups.set(label, options);
    // Slack refuses the whole form when one text in it is empty.
    const name = project.name.trim() || `Project ${project.project_id}`;
    options.push(option(name, String(project.project_id)));
  };
  const recent = new Set(recently_used.map(({ project_id }) => project_id));
  recently_used.forEach((project) => add('Projects you use most', project));
  projects
    .filter(({ project_id }) => !recent.has(project_id))
    .sort((a, b) => (a.department ?? '~').localeCompare(b.department ?? '~'))
    .forEach((project) => add(project.department?.trim() || 'Other', project));

  return [...groups].flatMap(([label, options]) =>
    Array.from(
      { length: Math.ceil(options.length / MAX_OPTIONS_PER_GROUP) },
      (_, part) => ({
        label: plain(cut(label, MAX_OPTION_TEXT)),
        options: options.slice(
          part * MAX_OPTIONS_PER_GROUP,
          (part + 1) * MAX_OPTIONS_PER_GROUP,
        ),
      }),
    ),
  );
}

export function hoursText(hours: number): string {
  return count(roundHours(hours), 'hour');
}

/** 2027-01-01 as "Fri, 1 Jan". */
export function dateText(date: string): string {
  const [weekday, month, day] = new Date(date)
    .toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    })
    .replace(',', '')
    .split(' ');
  return `${weekday}, ${day} ${month}`;
}

function count(amount: number, unit: string): string {
  return `${amount} ${unit}${amount === 1 ? '' : 's'}`;
}

function cut(value: string, length: number): string {
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`;
}

const plain = (value: string) => ({ type: 'plain_text' as const, text: value });
const text = (value: string) => ({
  type: 'section',
  text: plain(value),
  expand: true,
});
const note = (value: string) => ({
  type: 'context',
  elements: [plain(cut(value, MAX_TEXT))],
});

function option(label: string, value: string, description?: string): Option {
  return {
    text: plain(cut(label, MAX_OPTION_TEXT)),
    value,
    ...(description && {
      description: plain(cut(description, MAX_OPTION_TEXT)),
    }),
  };
}

function select(placeholder: string, options: Option[], chosen?: string) {
  const initial = options.find(({ value }) => value === chosen);
  return {
    type: 'static_select',
    placeholder: plain(placeholder),
    ...(initial && { initial_option: initial }),
  };
}

/** The block id is new each time, because Slack keeps an old answer when it meets the same id again. */
function input(field: string, label: string, element: object, hint?: string) {
  return {
    type: 'input',
    block_id: `${field}-${randomUUID()}`,
    label: plain(label),
    element: { action_id: field, ...element },
    ...(hint && { hint: plain(hint) }),
  };
}

const button = (name: string, label: string) => ({
  type: 'button',
  action_id: name,
  text: plain(label),
});
const linkButton = (url: string) => ({
  ...button(BUTTON.site, 'Open STUB'),
  url,
});

function modal(title: string, close: string, rest: object): View {
  return { type: 'modal', title: plain(title), close: plain(close), ...rest };
}
