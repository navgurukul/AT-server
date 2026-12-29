import { HttpException, Logger } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { MAX_HOURS_PER_DAY, MIN_HOURS_PER_ENTRY } from './tracker.rules';
import { TrackerService } from './tracker.service';

const logger = new Logger('ClaudeConnector');

const INSTRUCTIONS = `STUB is NavGurukul's activity tracker. People log each day's work in it: which project, how many hours, and a short description. Use these tools when the person wants to fill, check or correct their own tracker.

To fill a day:
1. Call get_my_tracker. It gives today's date in STUB, the days that still need filling, and what is already logged. If the person names no day, they mean today.
2. Work out what the person did. Start with this conversation, then use any other tools they have connected, such as calendar, email, Slack, GitHub or documents. If that leaves gaps, ask. Do not invent work.
3. Call list_projects and match the work to projects. The ones they use most come first.
4. Show a draft with the date, project, hours and description of each entry and the day's total, and say which hours are estimates.
5. Call save_tracker_day after the person says yes to that draft. Then tell them what was saved.

Colleagues read the descriptions, because at 9 AM India time STUB posts each one in the project's Slack or Discord channel. Write one or two plain sentences about the work. Leave out health, pay, hiring and other personal matters, names of students or donors, passwords and private links.`;

const projectId = z
  .number()
  .int()
  .positive()
  .describe('project_id from list_projects.');
const hours = z
  .number()
  .min(MIN_HOURS_PER_ENTRY)
  .max(MAX_HOURS_PER_DAY)
  .multipleOf(0.5)
  .describe('Hours spent, in steps of half an hour.');
const description = z
  .string()
  // Postgres cannot store \0. STUB joins a day's descriptions with commas, so no full stop at the end.
  .overwrite((text) => text.split('\0').join('').trim().replace(/\.+$/, ''))
  .min(10)
  .max(1000)
  .describe(
    'What was done, in one or two plain sentences. It is posted in the project channel, so nothing private.',
  );

/** Everything Claude can do in STUB, for one signed-in person. */
export function createTrackerServer(
  tracker: TrackerService,
  user: AuthenticatedUser,
): McpServer {
  const server = new McpServer(
    { name: 'stub', title: 'STUB', version: '1.0.0' },
    {
      instructions: INSTRUCTIONS,
      // The tools never change, so Claude need not keep a connection open to hear about it.
      capabilities: {
        tools: { listChanged: false },
        prompts: { listChanged: false },
      },
    },
  );

  /** Runs a tool, logs who used what (never the content), and turns a refusal into a readable answer. */
  const run = async (tool: string, work: () => Promise<unknown>) => {
    const startedAt = Date.now();
    const log = (outcome: string) =>
      logger.log(
        `${tool} user=${user.id} ${outcome} ${Date.now() - startedAt}ms`,
      );
    try {
      const result = await work();
      log('ok');
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      };
    } catch (error) {
      const refused = error instanceof HttpException && error.getStatus() < 500;
      if (refused) {
        log(`refused (${error.getStatus()})`);
      } else {
        logger.error(`${tool} user=${user.id} failed`, describeFault(error));
      }
      const text = refused
        ? error.message
        : 'STUB had a problem, and part of this may have been saved. Call get_my_tracker to see ' +
          'what the day has now before you try again.';
      return { isError: true, content: [{ type: 'text' as const, text }] };
    }
  };

  server.registerTool(
    'get_my_tracker',
    {
      title: 'See my tracker',
      description:
        "The person's own tracker for a salary cycle (26th to 25th): each day's entries, leave, and " +
        "whether hours can still be added. Also gives today's date in STUB (until 7 AM in India it is " +
        'still yesterday), the days that need filling, and the lifelines left. Call this before ' +
        'drafting or saving anything. The previous cycle is useful for seeing how the person usually ' +
        'describes their work.',
      inputSchema: z.object({
        cycle: z
          .enum(['current', 'previous'])
          .default('current')
          .describe('Which salary cycle to read.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ cycle }) => run('get_my_tracker', () => tracker.getTracker(user, cycle)),
  );

  server.registerTool(
    'list_projects',
    {
      title: 'Find projects',
      description:
        'The active projects hours can be logged to, starting with the ones this person used most in ' +
        'the last two salary cycles. If it is not clear which project some work belongs to, ask the ' +
        'person.',
      inputSchema: z.object({
        search: z
          .string()
          .trim()
          .max(100)
          .optional()
          .describe(
            'Words from the project or department name. Leave out to get every active project.',
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ search }) =>
      run('list_projects', () => tracker.listProjects(user, search)),
  );

  server.registerTool(
    'save_tracker_day',
    {
      title: 'Save hours for a day',
      description:
        "Adds hours to one day of the person's tracker. At 9 AM STUB posts each description in that " +
        "project's Slack or Discord channel. First show the person the exact entries and the total, " +
        'and call this only after they say yes to them. Hours are added to what the day already ' +
        'has; nothing is replaced, and the person cannot delete entries, so do not repeat a save. ' +
        'Only log work the person told you about or that you can see in their tools. Work on a ' +
        'weekly off or holiday can earn comp-off, so log it only if the person says they worked ' +
        'that day.',
      inputSchema: z.object({
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe('The day the work was done, as YYYY-MM-DD.'),
        hours_already_logged: z
          .number()
          .min(0)
          .max(24)
          .describe(
            "The day's logged_hours from get_my_tracker, 0 if the day is empty. If the day has " +
              'changed since, nothing is saved, which stops the same hours being added twice.',
          ),
        entries: z
          .array(z.object({ project_id: projectId, hours, description }))
          .min(1)
          .max(15)
          .describe('The new work to add, one entry per project.'),
        use_lifeline: z
          .boolean()
          .default(false)
          .describe(
            'An empty past day costs one lifeline (uses_lifeline in get_my_tracker). Set to true ' +
              'only after the person agrees to use one for this day.',
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (input) => run('save_tracker_day', () => tracker.saveDay(user, input)),
  );

  server.registerTool(
    'correct_tracker_entry',
    {
      title: 'Correct an entry',
      description:
        "Changes the project, hours or description of one entry in the person's tracker, replacing " +
        'what was there. Works only while the entry has can_edit true in get_my_tracker. The 9 AM ' +
        'post in the project channel shows the corrected entry, unless it has already gone out. ' +
        'Show the person the change first, and call this only after they say yes.',
      inputSchema: z
        .object({
          entry_id: z
            .number()
            .int()
            .positive()
            .describe('entry_id from get_my_tracker.'),
          project_id: projectId.optional(),
          hours: hours.optional(),
          description: description.optional(),
        })
        .refine(
          (input) => input.project_id || input.hours || input.description,
          'Give the new project_id, hours or description.',
        ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) =>
      run('correct_tracker_entry', () => tracker.correctEntry(user, input)),
  );

  server.registerPrompt(
    'fill_my_tracker',
    {
      title: 'Fill my tracker',
      description:
        "Draft today's STUB entries from your day, for you to check.",
    },
    () => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text:
              'Fill my STUB tracker for today. Look at what is already logged, work out what I did ' +
              'from this conversation and the tools I have connected, and show me a draft with ' +
              'projects, hours and descriptions. Save it only after I say yes. If other days still ' +
              'need filling, tell me.',
          },
        },
      ],
    }),
  );

  return server;
}

/** What failed and where. A database error repeats the values it was saving, so those are left out. */
export function describeFault(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown error';
  }
  const { cause } = error as { cause?: unknown };
  const reason = cause instanceof Error ? cause.message : '';
  const place = error.stack?.replace(error.message, () => reason) ?? reason;
  return `${error.message.split('\nparams:')[0]}\n${place}`;
}
