import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { ClaudeConnectorModule } from '../claude-connector/claude-connector.module';
import { SlackApi } from './slack-api';
import { SlackFormService } from './slack-form.service';
import { SlackController } from './slack.controller';

/** Lets people fill their own tracker from Slack. See docs/slack-form.md. */
@Module({
  imports: [AuthModule, ClaudeConnectorModule],
  controllers: [SlackController],
  providers: [SlackApi, SlackFormService],
})
export class SlackModule {}
