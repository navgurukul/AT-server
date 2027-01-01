import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_AGE_SECONDS = 5 * 60;

/**
 * True when Slack itself sent this request, within the last five minutes. Slack signs the time and
 * the exact body with a secret that only Slack and this server know.
 * https://docs.slack.dev/authentication/verifying-requests-from-slack/
 */
export function isFromSlack(
  request: { timestamp?: string; signature?: string; rawBody?: Buffer },
  signingSecret: string,
  now = Date.now(),
): boolean {
  const { timestamp, signature, rawBody } = request;
  if (!timestamp || !signature || !rawBody || !/^\d+$/.test(timestamp)) {
    return false;
  }
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) {
    return false;
  }
  const expected = Buffer.from(
    `v0=${createHmac('sha256', signingSecret)
      .update(`v0:${timestamp}:`)
      .update(rawBody)
      .digest('hex')}`,
  );
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
