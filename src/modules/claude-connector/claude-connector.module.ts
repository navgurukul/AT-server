import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AuthModule } from '../auth/auth.module';
import { TimesheetsModule } from '../timesheets/timesheets.module';
import { ConnectorConfig } from './connector.config';
import { ConnectorTokens } from './connector-tokens.service';
import { McpController } from './mcp.controller';
import { OAuthController } from './oauth.controller';
import { TrackerService } from './tracker.service';

/** Lets people fill their own tracker from Claude. See docs/claude-connector.md. */
@Module({
  // Its own JwtModule, without the website's default signing secret or lifetime.
  imports: [AuthModule, TimesheetsModule, JwtModule.register({})],
  controllers: [OAuthController, McpController],
  providers: [ConnectorConfig, ConnectorTokens, TrackerService],
  exports: [ConnectorConfig, TrackerService],
})
export class ClaudeConnectorModule {}
