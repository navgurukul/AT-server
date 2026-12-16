/**
 * On/off switches for side effects. They are read from the environment each time they are
 * checked, so they work however the settings were loaded.
 *
 * Production leaves both unset (or "true"). Every other copy of STUB (staging, dev, a laptop)
 * sets both to "false", so that it never runs the daily jobs or messages real people.
 */
const isSwitchedOff = (value: string | undefined): boolean =>
  ['false', '0', 'no', 'off'].includes((value ?? '').trim().toLowerCase());

/** Scheduled jobs: sheet syncs, leave allocation, leave clean-up, reminders, notification dispatch. */
export const cronEnabled = (): boolean => !isSwitchedOff(process.env.CRON_ENABLED);

/** Anything that reaches people or shared documents: Slack, Discord, email and Google Sheets writes. */
export const outboundEnabled = (): boolean => !isSwitchedOff(process.env.OUTBOUND_ENABLED);
