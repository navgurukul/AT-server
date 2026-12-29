import {
  All,
  Controller,
  Logger,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { createMcpHandler } from '@modelcontextprotocol/server';
import {
  Request as ExpressRequest,
  Response as ExpressResponse,
} from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { Public } from '../auth/decorators/public.decorator';
import { CallLimiter } from './call-limiter';
import {
  ConnectorConfig,
  isAllowedOrigin,
  TRACKER_SCOPE,
} from './connector.config';
import { ConnectorTokens } from './connector-tokens.service';
import { createTrackerServer } from './tracker-tools';
import { TrackerService } from './tracker.service';

const MINUTE_MS = 60 * 1000;
const MAX_CALLS_PER_MINUTE = 120;

/** The address people add to Claude. Every call is checked here, then handed to the MCP library. */
@ApiExcludeController()
@Public()
@Controller('mcp')
export class McpController {
  private readonly logger = new Logger('ClaudeConnector');
  private readonly calls = new CallLimiter(MAX_CALLS_PER_MINUTE, MINUTE_MS);
  private readonly handler = createMcpHandler(
    ({ authInfo }) =>
      createTrackerServer(
        this.tracker,
        authInfo?.extra?.user as AuthenticatedUser,
      ),
    { onerror: (error) => this.logger.warn(error.message) },
  );

  constructor(
    private readonly config: ConnectorConfig,
    private readonly tokens: ConnectorTokens,
    private readonly tracker: TrackerService,
  ) {}

  @All()
  async serve(@Req() req: ExpressRequest, @Res() res: ExpressResponse) {
    if (!isAllowedOrigin(req.headers.origin)) {
      return res.status(403).json({ error: 'origin_not_allowed' });
    }

    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const session = token ? await this.signIn(token) : null;
    if (!session) {
      // Tells Claude where to sign in, or to renew a token that has run out.
      const challenge = [
        ...(token ? ['error="invalid_token"'] : []),
        `resource_metadata="${this.config.resourceMetadataUrl}"`,
        `scope="${TRACKER_SCOPE}"`,
      ].join(', ');
      return res
        .status(401)
        .set('WWW-Authenticate', `Bearer ${challenge}`)
        .json({ error: token ? 'invalid_token' : 'sign_in_required' });
    }

    // Older versions of the protocol allow several calls in one request.
    const calls = Array.isArray(req.body) ? req.body.length || 1 : 1;
    if (!this.calls.allow(session.user.id, calls)) {
      return res
        .status(429)
        .set('Retry-After', '60')
        .json({ error: 'too_many_requests' });
    }

    const answer = await this.handler.fetch(this.toWebRequest(req), {
      authInfo: {
        token: token as string,
        clientId: session.clientId,
        scopes: [TRACKER_SCOPE],
        expiresAt: session.expiresAt,
        extra: { user: session.user },
      },
    });
    return this.send(answer, res);
  }

  /** Null when the token is refused. A fault such as the database being away is not a refusal. */
  private async signIn(token: string) {
    try {
      return await this.tokens.authenticate(token);
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        return null;
      }
      throw error;
    }
  }

  /** The library speaks web-standard requests. Express has already read and parsed the body. */
  private toWebRequest(req: ExpressRequest): Request {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && name !== 'content-length') {
        headers.set(name, String(value));
      }
    }
    return new Request(this.config.mcpUrl, {
      method: req.method,
      headers,
      ...(req.method === 'POST' && { body: JSON.stringify(req.body) }),
    });
  }

  private async send(answer: Response, res: ExpressResponse) {
    res.status(answer.status);
    answer.headers.forEach((value, name) => res.setHeader(name, value));
    if (!answer.body) {
      res.end();
      return;
    }
    // Rejects if Claude hangs up before the end, which needs no action here.
    await pipeline(Readable.fromWeb(answer.body as ReadableStream), res).catch(
      () => undefined,
    );
  }
}
