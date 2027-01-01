import { setTimeout as wait } from 'node:timers/promises';

import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { DatabaseService } from '../../database/database.service';
import { usersTable } from '../../db/schema';
import { AuthService } from '../auth/auth.service';
import { ConnectorConfig } from '../claude-connector/connector.config';
import {
  cleanDescription,
  MIN_DESCRIPTION_LENGTH,
} from '../claude-connector/tracker.rules';
import { describeFault } from '../claude-connector/tracker-tools';
import {
  EntryRefused,
  TrackerService,
} from '../claude-connector/tracker.service';
import { SlackApi } from './slack-api';
import {
  Carried,
  checkView,
  dateText,
  DAY_CHANGED,
  Draft,
  FIELD,
  formView,
  HOUR_CHOICES,
  messageBlocks,
  messageView,
  onSameProject,
  openDays,
  Saved,
  savedText,
  savedView,
  unpack,
  View,
  waitingView,
  writtenBy,
} from './slack-form.views';

/** What Slack sends back from a view. Only the parts used here. */
export interface SubmittedView {
  id: string;
  hash?: string;
  private_metadata?: string;
  state?: { values?: Record<string, Record<string, FieldValue>> };
}

interface FieldValue {
  value?: string | null;
  selected_option?: { value: string } | null;
  selected_options?: { value: string }[];
}

/** The answers Slack accepts when a person presses Next or Save. */
export type SubmitAnswer =
  | { response_action: 'update'; view: View }
  | { response_action: 'errors'; errors: Record<string, string> };

/** What came of a save: the view that shows it, and the same as a message for a closed form. */
interface Outcome {
  view: View;
  message: object[];
}

type Field = (typeof FIELD)[keyof typeof FIELD];

/** Slack drops an answer that takes three seconds, and some of that goes to the way there and back. */
const ANSWER_WITHIN_MS = 2000;
/**
 * Slack shows "Saving…" once it has our answer. The result must not overtake that answer, or the
 * person would be left looking at "Saving…".
 */
const SAVING_SHOWN_MS = 500;

/**
 * Filling the tracker from a form in Slack. The person is whoever STUB has under the confirmed
 * email of the Slack account that is asking, looked up again at every step. Reading, rules and
 * saving all go through TrackerService, so this follows whatever STUB's rules are.
 */
@Injectable()
export class SlackFormService {
  private readonly logger = new Logger('SlackForm');

  constructor(
    private readonly slack: SlackApi,
    private readonly tracker: TrackerService,
    private readonly auth: AuthService,
    private readonly database: DatabaseService,
    private readonly config: ConnectorConfig,
  ) {}

  /** /stub. Slack allows three seconds to open a view, so it opens first and fills in after. */
  async open(command: {
    trigger_id: string;
    user_id: string;
    response_url: string;
    text?: string;
  }): Promise<void> {
    const carried = {
      reply_to: command.response_url,
      written: command.text?.trim(),
    };
    try {
      const viewId = await this.slack.openView(
        command.trigger_id,
        waitingView('Opening your tracker…', 'type /stub again.'),
      );
      await this.showForm({ id: viewId }, command.user_id, carried);
    } catch (error) {
      await this.couldNotShow(error, carried);
    }
  }

  /** From the check back to the form with the draft, or from a saved entry to the next one. */
  async reopen(view: SubmittedView, slackUserId: string): Promise<void> {
    const carried = carriedBy(view);
    try {
      await this.showForm(view, slackUserId, carried);
    } catch (error) {
      await this.couldNotShow(error, carried);
    }
  }

  /** Next: shows exactly what will be saved, or points at the field that needs a change. */
  async check(view: SubmittedView, slackUserId: string): Promise<SubmitAnswer> {
    const { draft, errors } = readForm(view);
    if (!draft) {
      return pointAt(view, errors);
    }
    try {
      const preview = await inTime(
        this.asPerson('check', slackUserId, (user) =>
          this.tracker.previewDay(user, toDay(draft)),
        ),
      );
      return {
        response_action: 'update',
        view: checkView(draft, preview, carriedBy(view)),
      };
    } catch (error) {
      if (error instanceof EntryRefused) {
        return pointAt(view, { [error.about]: error.why });
      }
      // The form stays as it is, so what the person wrote is not lost.
      return pointAt(view, {
        description: explain(
          error,
          'STUB is not answering right now. Your text is still here. Press Next again in a minute.',
        ),
      });
    }
  }

  /** Save. Slack gets the result as the answer, or "Saving…" first when it takes longer. */
  async save(
    view: SubmittedView,
    slackUserId: string,
    answer: (answer: SubmitAnswer) => void,
  ): Promise<void> {
    const carried = carriedBy(view);
    if (carried.uses_lifeline && !agreedToLifeline(view)) {
      return answer(
        pointAt(view, {
          lifeline:
            'Tick this to save, or press Change something to pick another day.',
        }),
      );
    }
    const saving = this.saveDraft(view, slackUserId, carried);
    const quick = await Promise.race([saving, wait(ANSWER_WITHIN_MS)]);
    answer({
      response_action: 'update',
      view:
        quick?.view ??
        waitingView(
          'Saving…',
          'look at this day on the STUB website before you fill it again.',
        ),
    });
    if (quick) {
      return;
    }

    const [result] = await Promise.all([saving, wait(SAVING_SHOWN_MS)]);
    const seen = await this.slack
      .updateView(view.id, result.view)
      .catch((error) => {
        this.logger.error('result not shown', describeFault(error));
        return false;
      });
    if (!seen) {
      await this.replyPrivately(carried, result.message);
    }
  }

  private async saveDraft(
    view: SubmittedView,
    slackUserId: string,
    carried: Carried,
  ): Promise<Outcome> {
    const { draft } = carried;
    if (!draft) {
      throw new Error('The view that was saved has no draft');
    }
    const agreed = agreedToLifeline(view);
    try {
      return await this.asPerson('save', slackUserId, async (user) => {
        try {
          const saved = await this.tracker.saveDay(user, {
            ...toDay(draft),
            hours_already_logged: carried.hours_already_logged ?? 0,
            use_lifeline: agreed,
          });
          return savedOutcome(saved, agreed, carried);
        } catch (error) {
          if (!dayChanged(error)) {
            throw error;
          }
          // Save pressed a second time, because the first answer got lost on the way.
          const now = await this.tracker.savedDay(user, draft.date);
          const { after_saving } = carried;
          if (
            after_saving &&
            after_saving === onSameProject(now.day, draft).now
          ) {
            return savedOutcome(now, agreed, carried);
          }
          const preview = await this.tracker
            .previewDay(user, toDay(draft))
            .catch((refused) => {
              if (refused instanceof EntryRefused) {
                return refused;
              }
              throw refused;
            });
          if (preview instanceof EntryRefused) {
            return this.stopped(
              `${DAY_CHANGED} ${preview.why} Open STUB to see what it has.`,
              draft,
            );
          }
          return {
            view: checkView(draft, preview, carried, true),
            message: messageBlocks(
              `${DAY_CHANGED} Type /stub to fill it again.`,
              draft.description,
            ),
          };
        }
      });
    } catch (error) {
      return this.stopped(
        explain(
          error,
          `STUB could not confirm that this was saved. Look at ${dateText(draft.date)} on the STUB ` +
            'website before you fill it again, so your hours are not added twice.',
        ),
        draft,
      );
    }
  }

  private stopped(why: string, { date, description }: Draft): Outcome {
    return {
      view: messageView(
        why,
        `${this.config.siteUrl}/?date=${date}`,
        description,
      ),
      message: messageBlocks(why, description),
    };
  }

  private async showForm(
    { id, hash }: SubmittedView,
    slackUserId: string,
    carried: Carried,
  ): Promise<void> {
    const view = await this.asPerson('form', slackUserId, async (user) => {
      const [tracker, projects] = await Promise.all([
        this.tracker.getCurrentTracker(user),
        this.tracker.listProjects(user),
      ]);
      if (openDays(tracker).length > 0) {
        return formView(tracker, projects, carried);
      }
      const today = tracker.days.find(({ date }) => date === tracker.today);
      return messageView(
        'There is no day you can fill right now.' +
          (today && !today.can_add_hours ? ` Today: ${today.why_not}` : ''),
        this.config.siteUrl,
        writtenBy(carried),
      );
    }).catch((error) =>
      messageView(
        explain(
          error,
          'STUB had a problem. Please type /stub again in a minute.',
        ),
        this.config.siteUrl,
        writtenBy(carried),
      ),
    );
    // The hash keeps a button that was pressed twice from wiping what was typed in between.
    await this.slack.updateView(id, view, hash);
  }

  /** Runs one step as the person, and logs who did what but never the content. */
  private async asPerson<T>(
    step: string,
    slackUserId: string,
    work: (user: AuthenticatedUser) => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    let who = `slack=${slackUserId}`;
    const log = (outcome: string) =>
      this.logger.log(`${step} ${who} ${outcome} ${Date.now() - startedAt}ms`);
    try {
      const user = await this.findUser(slackUserId);
      who = `user=${user.id}`;
      const result = await work(user);
      log('ok');
      return result;
    } catch (error) {
      if (isRefusal(error)) {
        log(`refused (${error.getStatus()})`);
      } else {
        this.logger.error(`${step} ${who} failed`, describeFault(error));
      }
      throw error;
    }
  }

  private async findUser(slackUserId: string): Promise<AuthenticatedUser> {
    const email = await this.slack.confirmedEmail(slackUserId);
    if (!email) {
      throw new NotFoundException(
        'STUB could not find a confirmed NavGurukul email on your Slack profile. ' +
          'Please ask in #help-stub-tracker.',
      );
    }
    const [row] = await this.database.connection
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.email, email))
      .limit(1);
    if (!row) {
      throw new NotFoundException(
        `STUB has no account for ${email}, the email on your Slack profile. ` +
          'Please ask in #help-stub-tracker.',
      );
    }
    return this.auth.loadActiveUser(row.id);
  }

  private async couldNotShow(error: unknown, carried: Carried) {
    this.logger.error('form not shown', describeFault(error));
    await this.replyPrivately(
      carried,
      messageBlocks(
        'STUB could not open the form. Please type /stub again.',
        writtenBy(carried),
      ),
    );
  }

  private async replyPrivately({ reply_to }: Carried, message: object[]) {
    if (!reply_to) {
      return;
    }
    await this.slack
      .replyPrivately(reply_to, message)
      .catch((error) =>
        this.logger.error('reply failed', describeFault(error)),
      );
  }
}

/** The day is not as the person saw it: somebody added hours, or it now costs a lifeline. */
function dayChanged(error: unknown): boolean {
  return (
    error instanceof ConflictException ||
    (error instanceof EntryRefused && error.about === 'lifeline')
  );
}

function savedOutcome(
  saved: Saved,
  usedLifeline: boolean,
  carried: Carried,
): Outcome {
  return {
    view: savedView(saved, usedLifeline, carried),
    message: messageBlocks(savedText(saved.day)),
  };
}

function isRefusal(error: unknown): error is HttpException {
  return error instanceof HttpException && error.getStatus() < 500;
}

/** A "no" in the words of the rule behind it, and anything else as the given text. */
function explain(error: unknown, otherwise: string): string {
  if (!isRefusal(error)) {
    return otherwise;
  }
  if (error instanceof ForbiddenException) {
    return 'Your STUB account is not set up yet. Sign in once on the website, then type /stub again.';
  }
  if (error.message.includes('log in again')) {
    // STUB says this to new joiners whose details are not complete. Slack has no login.
    return (
      'STUB is missing some of your details. Please ask the PnC team to add them, ' +
      'then sign in on the website and type /stub again.'
    );
  }
  return error instanceof EntryRefused
    ? `Nothing was saved. ${error.why} Type /stub to fill the form again.`
    : error.message;
}

/** The result, or a fault when Slack would not wait for it. */
async function inTime<T>(work: Promise<T>): Promise<T> {
  return Promise.race([
    work,
    wait(ANSWER_WITHIN_MS).then(() => {
      throw new Error('Too slow for Slack');
    }),
  ]);
}

/** Every field's block id and answer, by the name of the field. */
function fieldsOf({ state }: SubmittedView) {
  return new Map(
    Object.entries(state?.values ?? {}).flatMap(([blockId, block]) =>
      Object.entries(block).map(([name, answer]) => [
        name,
        { blockId, ...answer },
      ]),
    ),
  );
}

/** Slack shows each message under its field and leaves the rest of the form as it is. */
function pointAt(
  view: SubmittedView,
  messages: Partial<Record<Field, string>>,
): SubmitAnswer {
  const fields = fieldsOf(view);
  return {
    response_action: 'errors',
    errors: Object.fromEntries(
      Object.entries(messages).map(([name, message]) => [
        fields.get(name)?.blockId ?? name,
        message,
      ]),
    ),
  };
}

function readForm(view: SubmittedView): {
  draft?: Draft;
  errors: Partial<Record<Field, string>>;
} {
  const fields = fieldsOf(view);
  const picked = (name: Field) => fields.get(name)?.selected_option?.value;
  const draft: Draft = {
    date: picked('day') ?? '',
    project_id: Number(picked('project')),
    hours: Number(picked('hours')),
    description: cleanDescription(fields.get('description')?.value ?? ''),
  };
  const errors = {
    ...(!draft.date && { day: 'Pick a day.' }),
    ...(!Number.isInteger(draft.project_id) && { project: 'Pick a project.' }),
    ...(!HOUR_CHOICES.includes(draft.hours) && { hours: 'Pick the hours.' }),
    ...(draft.description.length < MIN_DESCRIPTION_LENGTH && {
      description: `Write at least ${MIN_DESCRIPTION_LENGTH} characters.`,
    }),
  };
  return Object.keys(errors).length > 0 ? { errors } : { draft, errors };
}

function toDay({ date, project_id, hours, description }: Draft) {
  return { date, entries: [{ project_id, hours, description }] };
}

function carriedBy(view: SubmittedView): Carried {
  return unpack(view.private_metadata ?? '');
}

function agreedToLifeline(view: SubmittedView): boolean {
  const ticked = fieldsOf(view).get('lifeline')?.selected_options ?? [];
  return ticked.length > 0;
}
