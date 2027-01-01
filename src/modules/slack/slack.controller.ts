import {
  Controller,
  Logger,
  NotFoundException,
  Post,
  RawBodyRequest,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Request, Response } from 'express';

import { Public } from '../auth/decorators/public.decorator';
import { describeFault } from '../claude-connector/tracker-tools';
import { SlackApi } from './slack-api';
import { SlackFormService, SubmittedView } from './slack-form.service';
import { BUTTON, CHECK, FORM } from './slack-form.views';
import { isFromSlack } from './slack-signature';

/** A press of a button or of Next or Save, as Slack sends it. Only the parts used here. */
interface Interaction {
  type: string;
  user: { id: string };
  view?: SubmittedView & { callback_id?: string };
  actions?: { action_id: string }[];
}

/**
 * The address Slack calls, for the /stub command and for everything pressed in the form.
 * Slack wants an answer within three seconds, so the slow work runs after the answer.
 */
@ApiExcludeController()
@Public()
@Controller('slack')
export class SlackController {
  private readonly logger = new Logger('SlackForm');

  constructor(
    private readonly slack: SlackApi,
    private readonly form: SlackFormService,
  ) {}

  @Post()
  async receive(@Req() req: RawBodyRequest<Request>, @Res() res: Response) {
    if (!this.slack.isOn) {
      throw new NotFoundException();
    }
    const genuine = isFromSlack(
      {
        timestamp: req.get('x-slack-request-timestamp'),
        signature: req.get('x-slack-signature'),
        rawBody: req.rawBody,
      },
      this.slack.signingSecret,
    );
    if (!genuine) {
      throw new UnauthorizedException();
    }
    if (typeof req.body.payload === 'string') {
      return this.interact(JSON.parse(req.body.payload) as Interaction, res);
    }
    res.status(200).end();
    // Now and then Slack only checks that this address answers, with no command.
    if (req.body.command) {
      this.inBackground(this.form.open(req.body));
    }
  }

  private async interact(
    { type, user, view, actions }: Interaction,
    res: Response,
  ) {
    res.status(200);
    if (view && type === 'view_submission' && view.callback_id === FORM) {
      return res.json(await this.form.check(view, user.id));
    }
    if (view && type === 'view_submission' && view.callback_id === CHECK) {
      return this.inBackground(
        this.form.save(view, user.id, (answer) => res.json(answer)),
      );
    }
    res.end();

    const pressed = actions?.[0]?.action_id;
    if (view && (pressed === BUTTON.back || pressed === BUTTON.another)) {
      this.inBackground(this.form.reopen(view, user.id));
    }
  }

  private inBackground(work: Promise<void>) {
    work.catch((error) =>
      this.logger.error('could not answer Slack', describeFault(error)),
    );
  }
}
