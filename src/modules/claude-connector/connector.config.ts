import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** The one permission a connection asks for: the person's own tracker. */
export const TRACKER_SCOPE = 'tracker';

/**
 * Client id given to anything that registers itself. Every client that gets this far is Claude,
 * because only Claude's callbacks are accepted, so one shared public id is enough.
 */
export const REGISTERED_CLIENT_ID = 'claude';

const CLAUDE_HOSTS = ['claude.ai', 'claude.com'];
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const CLAUDE_CALLBACKS = CLAUDE_HOSTS.map(
  (host) => `https://${host}/api/mcp/auth_callback`,
);

function parseUrl(value: string | undefined): URL | null {
  try {
    return value ? new URL(value) : null;
  } catch {
    return null;
  }
}

export function isLoopback(url: string): boolean {
  return LOOPBACK_HOSTS.includes(parseUrl(url)?.hostname ?? '');
}

/**
 * Where a sign-in code may be sent: Claude itself, or an app on the person's own computer
 * (Claude Code listens on localhost with a random port).
 */
export function isAllowedCallback(value: string | undefined): value is string {
  const url = parseUrl(value);
  if (!url || url.username || url.password || url.hash) {
    return false;
  }
  return (
    CLAUDE_CALLBACKS.includes(url.href) ||
    (url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname))
  );
}

/** Claude names itself with a claude.ai address; anything else has to register first. */
export function isAllowedClient(value: string | undefined): value is string {
  const url = parseUrl(value);
  return (
    value === REGISTERED_CLIENT_ID ||
    (url?.protocol === 'https:' && CLAUDE_HOSTS.includes(url.hostname))
  );
}

/** Browsers send an Origin; Claude's servers and Claude Code do not. */
export function isAllowedOrigin(origin: string | undefined): boolean {
  const url = parseUrl(origin);
  return (
    !origin ||
    (url !== null &&
      (LOOPBACK_HOSTS.includes(url.hostname) ||
        (url.protocol === 'https:' && CLAUDE_HOSTS.includes(url.hostname))))
  );
}

/** Public addresses of the connector. Production needs no settings: the defaults are production's. */
@Injectable()
export class ConnectorConfig {
  readonly issuer: string;
  readonly siteUrl: string;
  readonly mcpUrl: string;
  readonly oauthUrl: string;
  readonly approvalUrl: string;
  readonly resourceMetadataUrl: string;
  readonly googleClientId: string;
  readonly signingSecret: string;

  constructor(config: ConfigService) {
    this.issuer = new URL(
      config.getOrThrow<string>('CLAUDE_CONNECTOR_API_URL'),
    ).origin;
    this.siteUrl = new URL(
      config.getOrThrow<string>('CLAUDE_CONNECTOR_SITE_URL'),
    ).origin;
    this.mcpUrl = `${this.issuer}/api/v1/mcp`;
    this.oauthUrl = `${this.issuer}/api/v1/oauth`;
    // Google only allows sign-in on the website's address, not on the API's. The website already
    // forwards /api/* to this server, so the approval page is opened through it. On a laptop
    // Google accepts localhost, so there the page is opened directly.
    this.approvalUrl = isLoopback(this.issuer)
      ? `${this.oauthUrl}/approve`
      : `${this.siteUrl}/api/api/v1/oauth/approve`;
    this.resourceMetadataUrl = `${this.issuer}/.well-known/oauth-protected-resource/api/v1/mcp`;
    this.googleClientId = config.getOrThrow<string>('GOOGLE_CLIENT_ID');
    this.signingSecret = config.getOrThrow<string>('JWT_REFRESH_SECRET');
  }
}
