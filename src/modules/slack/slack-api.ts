import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { View } from './slack-form.views';

const TIMEOUT_MS = 5000;
const EMAIL_KEPT_MS = 10 * 60 * 1000;

interface SlackAnswer {
  ok: boolean;
  error?: string;
}

interface SlackUser {
  team_id?: string;
  is_email_confirmed?: boolean;
  profile?: { email?: string };
}

/** The few calls the STUB app makes to Slack. */
@Injectable()
export class SlackApi {
  readonly signingSecret: string;
  private readonly botToken: string;
  private workspaceId?: string;
  private readonly emails = new Map<string, { email: string; until: number }>();

  constructor(config: ConfigService) {
    this.signingSecret = config.get<string>('STUB_SLACK_SIGNING_SECRET') ?? '';
    this.botToken = config.get<string>('STUB_SLACK_BOT_TOKEN') ?? '';
  }

  /** Off until both settings are there, so the code can go live before the Slack app exists. */
  get isOn(): boolean {
    return Boolean(this.signingSecret && this.botToken);
  }

  async openView(triggerId: string, view: View): Promise<string> {
    const answer = await this.call<{ view: { id: string } }>('views.open', {
      trigger_id: triggerId,
      view: JSON.stringify(view),
    });
    return answer.view.id;
  }

  /**
   * False when there is nothing left to update: the person has closed the form, or, with a hash,
   * the view is not the one with that hash any more.
   */
  async updateView(
    viewId: string,
    view: View,
    hash?: string,
  ): Promise<boolean> {
    try {
      await this.call('views.update', {
        view_id: viewId,
        view: JSON.stringify(view),
        ...(hash && { hash }),
      });
      return true;
    } catch (error) {
      if (
        error instanceof SlackError &&
        ['not_found', 'hash_conflict'].includes(error.code)
      ) {
        return false;
      }
      throw error;
    }
  }

  /** Answers a slash command in the channel it was typed in. Only that person sees it. */
  async replyPrivately(responseUrl: string, blocks: object[]): Promise<void> {
    const response = await fetch(responseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ response_type: 'ephemeral', blocks }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new SlackError('the private reply', `HTTP ${response.status}`);
    }
  }

  /**
   * The confirmed email of a member of our own workspace, or null. People from other organisations
   * in shared channels are left out, because their own organisation decides what their email says.
   */
  async confirmedEmail(userId: string): Promise<string | null> {
    const known = this.emails.get(userId);
    if (known && known.until > Date.now()) {
      return known.email;
    }
    this.workspaceId ??= (
      await this.call<{ team_id: string }>('auth.test', {})
    ).team_id;
    const { user } = await this.call<{ user: SlackUser }>('users.info', {
      user: userId,
    });
    const email = user.profile?.email?.toLowerCase();
    if (
      !email ||
      user.team_id !== this.workspaceId ||
      user.is_email_confirmed !== true
    ) {
      return null;
    }
    this.emails.set(userId, { email, until: Date.now() + EMAIL_KEPT_MS });
    return email;
  }

  private async call<T>(
    method: string,
    fields: Record<string, string>,
  ): Promise<T> {
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.botToken}` },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const answer = (await response.json()) as SlackAnswer & T;
    if (!answer.ok) {
      throw new SlackError(method, answer.error ?? `HTTP ${response.status}`);
    }
    return answer;
  }
}

export class SlackError extends Error {
  constructor(
    method: string,
    readonly code: string,
  ) {
    super(`Slack refused ${method}: ${code}`);
  }
}
