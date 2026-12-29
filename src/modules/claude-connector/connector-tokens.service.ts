import {
  HttpException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { DatabaseService } from '../../database/database.service';
import { authBlacklistedTokensTable } from '../../db/schema';
import { AuthService } from '../auth/auth.service';
import { ConnectorConfig, TRACKER_SCOPE } from './connector.config';

const MINUTE = 60;
const DAY = 24 * 60 * MINUTE;

const LIFETIME_SECONDS = {
  request: 10 * MINUTE,
  code: 2 * MINUTE,
  access: 60 * MINUTE,
  refresh: 30 * DAY,
};
type TokenKind = keyof typeof LIFETIME_SECONDS;

/**
 * A refresh token works once. If Claude never received the answer it asks again with the same
 * token, so a repeat within this time is accepted; a later one is treated as theft.
 */
const REFRESH_REPEAT_MS = 60 * 1000;

interface StandardClaims {
  jti: string;
  exp: number;
}

/** What Claude asked for, carried through the approval page. */
export interface ApprovalRequest {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state?: string;
}

/** One approval by one person. Every token that follows from it carries the same grant id. */
interface Grant {
  sub: string;
  person: string;
  client_id: string;
  grant: string;
}

type CodeClaims = Grant &
  Pick<ApprovalRequest, 'redirect_uri' | 'code_challenge'>;

/** Error in the shape OAuth clients expect. */
export class OAuthError extends HttpException {
  constructor(error: string, description: string, status = 400) {
    super({ error, error_description: description }, status);
  }
}

function invalidGrant(): OAuthError {
  return new OAuthError(
    'invalid_grant',
    'This connection to STUB is not valid any more. Connect again.',
  );
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

/**
 * Sign-in codes and tokens for the Claude connector.
 *
 * They are signed with their own keys, so a connector token never works on the website's API and a
 * website token never works here. Only used-up codes and refresh tokens are stored, in the existing
 * auth_blacklisted_tokens table.
 */
@Injectable()
export class ConnectorTokens {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConnectorConfig,
    private readonly database: DatabaseService,
    private readonly authService: AuthService,
  ) {}

  signRequest(request: ApprovalRequest): Promise<string> {
    return this.sign('request', request);
  }

  readRequest(token: string): Promise<ApprovalRequest & StandardClaims> {
    return this.verify<ApprovalRequest>('request', token);
  }

  issueCode(
    user: { id: number; email: string },
    request: ApprovalRequest,
  ): Promise<string> {
    const claims: CodeClaims = {
      sub: String(user.id),
      person: this.personKey(user.email),
      client_id: request.client_id,
      redirect_uri: request.redirect_uri,
      code_challenge: request.code_challenge,
      grant: randomUUID(),
    };
    return this.sign('code', claims);
  }

  async redeemCode(params: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
  }) {
    const claims = await this.orInvalidGrant(
      this.verify<CodeClaims>('code', params.code),
    );
    if (
      claims.client_id !== params.clientId ||
      claims.redirect_uri !== params.redirectUri ||
      claims.code_challenge !== sha256(params.codeVerifier)
    ) {
      throw invalidGrant();
    }
    await this.orInvalidGrant(this.loadUser(claims));
    if (!(await this.markUsed('code', claims))) {
      await this.revokeGrant(claims);
      throw invalidGrant();
    }
    return this.issueTokens(claims);
  }

  async refresh(params: { refreshToken: string; clientId: string }) {
    const claims = await this.orInvalidGrant(
      this.verify<Grant>('refresh', params.refreshToken),
    );
    if (claims.client_id !== params.clientId) {
      throw invalidGrant();
    }
    await this.orInvalidGrant(this.loadUser(claims));
    if (!(await this.markUsed('refresh', claims))) {
      const firstUse = await this.findUsed('refresh', claims.jti);
      const age = Date.now() - (firstUse?.usedAt?.getTime() ?? 0);
      if (age > REFRESH_REPEAT_MS) {
        await this.revokeGrant(claims);
        throw invalidGrant();
      }
    }
    return this.issueTokens(claims);
  }

  /** The person behind an access token, with their access, roles and permissions as of right now. */
  async authenticate(
    accessToken: string,
  ): Promise<{ user: AuthenticatedUser; clientId: string; expiresAt: number }> {
    const claims = await this.verify<Grant>('access', accessToken);
    return {
      user: await this.loadUser(claims),
      clientId: claims.client_id,
      expiresAt: claims.exp,
    };
  }

  private async issueTokens({ sub, person, client_id, grant }: Grant) {
    const claims: Grant = { sub, person, client_id, grant };
    return {
      access_token: await this.sign('access', claims),
      token_type: 'Bearer',
      expires_in: LIFETIME_SECONDS.access,
      refresh_token: await this.sign('refresh', claims),
      scope: TRACKER_SCOPE,
    };
  }

  /**
   * User ids differ between STUB's databases, so a token also names the person it was made for.
   * The address is hashed because codes and tokens pass through URLs and other systems.
   */
  private personKey(email: string): string {
    return sha256(email.toLowerCase());
  }

  private async loadUser(claims: Grant): Promise<AuthenticatedUser> {
    if (await this.findUsed('grant', claims.grant)) {
      throw new UnauthorizedException('This connection has ended');
    }
    const user = await this.authService.loadActiveUser(Number(claims.sub));
    if (this.personKey(user.email) !== claims.person) {
      throw new UnauthorizedException('This token was made for somebody else');
    }
    return user;
  }

  /**
   * Only a real "no" ends the connection. A fault such as the database being away surfaces as a
   * 500, so Claude tries again later instead of asking the person to connect again.
   */
  private async orInvalidGrant<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      throw error instanceof UnauthorizedException ? invalidGrant() : error;
    }
  }

  /** True the first time, false if it was used before. */
  private async markUsed(
    kind: 'code' | 'refresh',
    claims: Grant & StandardClaims,
  ): Promise<boolean> {
    return this.remember(
      kind,
      claims.jti,
      Number(claims.sub),
      new Date(claims.exp * 1000),
    );
  }

  /** Ends every token that came from this approval. */
  private async revokeGrant(claims: Grant): Promise<void> {
    await this.remember(
      'grant',
      claims.grant,
      Number(claims.sub),
      new Date(Date.now() + LIFETIME_SECONDS.refresh * 1000),
    );
  }

  private async remember(
    kind: 'code' | 'refresh' | 'grant',
    id: string,
    userId: number,
    expiresAt: Date,
  ): Promise<boolean> {
    const rows = await this.database.connection
      .insert(authBlacklistedTokensTable)
      .values({
        token: `connector_${kind}:${id}`,
        tokenType: `connector_${kind}`,
        userId,
        expiresAt,
        createdAt: new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: authBlacklistedTokensTable.id });
    return rows.length > 0;
  }

  private async findUsed(kind: 'refresh' | 'grant', id: string) {
    const [row] = await this.database.connection
      .select({ usedAt: authBlacklistedTokensTable.createdAt })
      .from(authBlacklistedTokensTable)
      .where(eq(authBlacklistedTokensTable.token, `connector_${kind}:${id}`))
      .limit(1);
    return row;
  }

  private sign(kind: TokenKind, claims: object): Promise<string> {
    return this.jwt.signAsync(claims, {
      secret: this.key(kind),
      algorithm: 'HS256',
      expiresIn: LIFETIME_SECONDS[kind],
      issuer: this.config.issuer,
      audience: this.config.mcpUrl,
      jwtid: randomUUID(),
    });
  }

  private async verify<T extends object>(
    kind: TokenKind,
    token: string,
  ): Promise<T & StandardClaims> {
    try {
      return await this.jwt.verifyAsync<T & StandardClaims>(token, {
        secret: this.key(kind),
        algorithms: ['HS256'],
        issuer: this.config.issuer,
        audience: this.config.mcpUrl,
      });
    } catch {
      throw new UnauthorizedException('This token is not valid or has expired');
    }
  }

  private key(kind: TokenKind): string {
    return createHmac('sha256', this.config.signingSecret)
      .update(`claude-connector:${kind}`)
      .digest('hex');
  }
}
