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
  // Set both to false everywhere except production (see common/utils/runtime-switches.util.ts).
  CRON_ENABLED: Joi.boolean().truthy('1', 'yes', 'on').falsy('0', 'no', 'off').default(true),
  OUTBOUND_ENABLED: Joi.boolean().truthy('1', 'yes', 'on').falsy('0', 'no', 'off').default(true),
  // Dev only: starts the 2027 leave rules earlier, to try them. Unset means 1 January 2027.
  LEAVE_POLICY_2027_FROM: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow('').optional(),
  // Unused 2026 casual leave days that move into 2027. Unset means none.
  LEAVE_CASUAL_CARRY_DAYS: Joi.number().min(0).max(30).allow('').optional(),
});
