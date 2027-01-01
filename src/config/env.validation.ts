import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'test', 'production')
    .default('development'),
  PORT: Joi.number().default(9900),
  DATABASE_URL: Joi.string().uri().required(),
  GOOGLE_CLIENT_ID: Joi.string().required(),
  GOOGLE_CLIENT_SECRET: Joi.string().optional(),
  JWT_ACCESS_SECRET: Joi.string().required(),
  JWT_REFRESH_SECRET: Joi.string().required(),
  JWT_ACCESS_EXPIRES_IN: Joi.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: Joi.string().default('7d'),
  // Public addresses for the Claude connector (docs/claude-connector.md). Production needs neither.
  CLAUDE_CONNECTOR_API_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('https://stub-api.navgurukul.org'),
  CLAUDE_CONNECTOR_SITE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('https://stub.navgurukul.org'),
  // The STUB app in Slack (docs/slack-form.md). Without both, /stub is switched off.
  STUB_SLACK_SIGNING_SECRET: Joi.string().allow('').optional(),
  STUB_SLACK_BOT_TOKEN: Joi.string().allow('').optional(),
});
