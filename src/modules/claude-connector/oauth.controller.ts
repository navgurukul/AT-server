import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiExcludeController } from '@nestjs/swagger';
import { randomBytes } from 'node:crypto';
import { Response } from 'express';

import { AuthService } from '../auth/auth.service';
import { Public } from '../auth/decorators/public.decorator';
import { LoginDto } from '../auth/dto/login.dto';
import {
  approvalPage,
  approvalPageHeaders,
  messagePage,
} from './approval-page';
import {
  ConnectorConfig,
  isAllowedCallback,
  isAllowedClient,
  REGISTERED_CLIENT_ID,
  TRACKER_SCOPE,
} from './connector.config';
import { ConnectorTokens, OAuthError } from './connector-tokens.service';

type Params = Record<string, unknown>;

const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** The whole request travels in the approval page's address, which has to stay under 8 KB. */
const MAX_STATE_LENGTH = 4000;

function text(params: Params, name: string): string | undefined {
  const value = params?.[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Sign-in for the Claude connector: how Claude finds out where to sign in, the page where a person
 * approves, and the exchange of that approval for tokens. See docs/claude-connector.md.
 */
@ApiExcludeController()
@Public()
@Controller()
export class OAuthController {
  constructor(
    private readonly config: ConnectorConfig,
    private readonly tokens: ConnectorTokens,
    private readonly authService: AuthService,
    private readonly jwt: JwtService,
  ) {}

  @Get([
    '.well-known/oauth-protected-resource',
    '.well-known/oauth-protected-resource/api/v1/mcp',
  ])
  resourceMetadata() {
    return {
      resource: this.config.mcpUrl,
      authorization_servers: [this.config.issuer],
      scopes_supported: [TRACKER_SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'STUB activity tracker',
    };
  }

  @Get('.well-known/oauth-authorization-server')
  serverMetadata() {
    return {
      issuer: this.config.issuer,
      authorization_endpoint: `${this.config.oauthUrl}/authorize`,
      token_endpoint: `${this.config.oauthUrl}/token`,
      registration_endpoint: `${this.config.oauthUrl}/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: [TRACKER_SCOPE, 'offline_access'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  @Post('oauth/register')
  @HttpCode(201)
  register(@Body() body: Params) {
    const callbacks = Array.isArray(body?.redirect_uris)
      ? body.redirect_uris
      : [];
    if (callbacks.length === 0 || !callbacks.every(isAllowedCallback)) {
      throw new OAuthError(
        'invalid_redirect_uri',
        'Only Claude can connect to STUB.',
      );
    }
    return {
      client_id: REGISTERED_CLIENT_ID,
      client_name: 'Claude',
      redirect_uris: callbacks,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  @Get('oauth/authorize')
  async authorize(@Query() query: Params, @Res() res: Response) {
    const clientId = text(query, 'client_id');
    const redirectUri = text(query, 'redirect_uri');
    if (!isAllowedClient(clientId) || !isAllowedCallback(redirectUri)) {
      return this.sendPage(
        res,
        400,
        messagePage(
          'This link did not come from Claude',
          'To connect Claude to STUB, open Connectors in Claude and choose Connect next to STUB.',
        ),
      );
    }

    const state = text(query, 'state');
    const codeChallenge = text(query, 'code_challenge') ?? '';
    const refuse = (error: string, description: string) =>
      res.redirect(
        this.callbackUrl(redirectUri, {
          error,
          error_description: description,
          state,
        }),
      );

    if (text(query, 'response_type') !== 'code') {
      return refuse(
        'unsupported_response_type',
        'Only response_type=code is supported.',
      );
    }
    if (
      !S256_CHALLENGE.test(codeChallenge) ||
      text(query, 'code_challenge_method') !== 'S256'
    ) {
      return refuse('invalid_request', 'PKCE with S256 is required.');
    }
    if (!this.isOurResource(text(query, 'resource'))) {
      return refuse('invalid_target', 'This server only covers STUB.');
    }
    if ((state?.length ?? 0) > MAX_STATE_LENGTH) {
      return refuse('invalid_request', 'The state is too long.');
    }

    const request = await this.tokens.signRequest({
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      state,
    });
    return res.redirect(`${this.config.approvalUrl}?request=${request}`);
  }

  @Get('oauth/approve')
  async showApprovalPage(@Query() query: Params, @Res() res: Response) {
    const requestToken = text(query, 'request') ?? '';
    const request = await this.tokens
      .readRequest(requestToken)
      .catch(() => null);
    if (!request) {
      return this.sendPage(
        res,
        400,
        messagePage(
          'This page has expired',
          'Go back to Claude and choose Connect next to STUB again.',
        ),
      );
    }

    const scriptNonce = randomBytes(16).toString('base64');
    return this.sendPage(
      res,
      200,
      approvalPage({
        scriptNonce,
        googleClientId: this.config.googleClientId,
        signInNonce: request.jti,
        requestToken,
        redirectUri: request.redirect_uri,
        cancelUrl: this.callbackUrl(request.redirect_uri, {
          error: 'access_denied',
          state: request.state,
        }),
      }),
      scriptNonce,
    );
  }

  @Post('oauth/approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async approve(@Body() body: Params) {
    const request = await this.tokens
      .readRequest(text(body, 'request') ?? '')
      .catch(() => {
        throw new BadRequestException(
          'This page has expired. Go back to Claude and choose Connect again.',
        );
      });

    const idToken = text(body, 'credential') ?? '';
    const googleClaims = this.jwt.decode<{ nonce?: string } | null>(idToken);
    if (googleClaims?.nonce !== request.jti) {
      throw new BadRequestException(
        'This Google sign-in was not made on this page. Please try again.',
      );
    }

    // Same checks and first-login setup as the website. The website tokens it returns are dropped.
    const { user } = await this.authService.login({ idToken } as LoginDto);
    if (!user.permissions.includes('timesheet:edit:self')) {
      throw new ForbiddenException(
        'Your STUB account is not allowed to fill the tracker.',
      );
    }

    return {
      redirect_to: this.callbackUrl(request.redirect_uri, {
        code: await this.tokens.issueCode(user, request),
        state: request.state,
      }),
    };
  }

  @Post('oauth/token')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  token(@Body() body: Params) {
    const clientId = text(body, 'client_id');
    if (!clientId) {
      throw new OAuthError('invalid_client', 'client_id is missing.', 401);
    }
    if (!this.isOurResource(text(body, 'resource'))) {
      throw new OAuthError('invalid_target', 'This server only covers STUB.');
    }

    switch (text(body, 'grant_type')) {
      case 'authorization_code': {
        const code = text(body, 'code');
        const redirectUri = text(body, 'redirect_uri');
        const codeVerifier = text(body, 'code_verifier') ?? '';
        if (!code || !redirectUri || !CODE_VERIFIER.test(codeVerifier)) {
          throw new OAuthError(
            'invalid_request',
            'code, redirect_uri and code_verifier are required.',
          );
        }
        return this.tokens.redeemCode({
          code,
          clientId,
          redirectUri,
          codeVerifier,
        });
      }
      case 'refresh_token': {
        const refreshToken = text(body, 'refresh_token');
        if (!refreshToken) {
          throw new OAuthError('invalid_request', 'refresh_token is required.');
        }
        return this.tokens.refresh({ refreshToken, clientId });
      }
      default:
        throw new OAuthError(
          'unsupported_grant_type',
          'Use authorization_code or refresh_token.',
        );
    }
  }

  /** `iss` tells Claude which server answered, so an answer cannot be passed off as another's. */
  private callbackUrl(
    redirectUri: string,
    params: Record<string, string | undefined>,
  ): string {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries({
      ...params,
      iss: this.config.issuer,
    })) {
      if (value !== undefined) {
        url.searchParams.set(name, value);
      }
    }
    return url.toString();
  }

  private isOurResource(resource: string | undefined): boolean {
    return !resource || resource.replace(/\/$/, '') === this.config.mcpUrl;
  }

  private sendPage(
    res: Response,
    status: number,
    html: string,
    scriptNonce = randomBytes(16).toString('base64'),
  ) {
    return res.status(status).set(approvalPageHeaders(scriptNonce)).send(html);
  }
}
