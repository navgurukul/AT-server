import 'reflect-metadata';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';
import {
  INestApplication,
  Module,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';

import { DatabaseService } from '../src/database/database.service';
import { AuthService } from '../src/modules/auth/auth.service';
import { ConnectorConfig } from '../src/modules/claude-connector/connector.config';
import { ConnectorTokens } from '../src/modules/claude-connector/connector-tokens.service';
import { McpController } from '../src/modules/claude-connector/mcp.controller';
import { OAuthController } from '../src/modules/claude-connector/oauth.controller';
import { TrackerService } from '../src/modules/claude-connector/tracker.service';

// The whole sign-in as Claude does it, over HTTP. Google, the database and the tracker are stand-ins.

const CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

const asha = {
  id: 7,
  orgId: 1,
  email: 'asha@example.org',
  name: 'Asha',
  roles: ['employee'],
  permissions: ['timesheet:edit:self'],
};
let access = true;

const auth = {
  login: async () => ({ accessToken: 'website token', user: asha }),
  loadActiveUser: async () => {
    if (!access) {
      throw new UnauthorizedException('Account suspended');
    }
    return asha;
  },
};

/** Stands in for the auth_blacklisted_tokens table: rows are unique by token. */
const used = new Map<string, Date>();
const database = {
  connection: {
    insert: () => ({
      values: (row: { token: string; createdAt: Date }) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (used.has(row.token)) {
              return [];
            }
            used.set(row.token, row.createdAt);
            return [{ id: 1 }];
          },
        }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: (condition: { queryChunks: { value?: unknown }[] }) => ({
          limit: async () => {
            const token = condition.queryChunks
              .map((chunk) => chunk.value)
              .find((value) => typeof value === 'string') as string;
            return used.has(token) ? [{ usedAt: used.get(token) }] : [];
          },
        }),
      }),
    }),
  },
};

const settings: Record<string, string> = {
  CLAUDE_CONNECTOR_API_URL: 'https://api.example.org',
  CLAUDE_CONNECTOR_SITE_URL: 'https://site.example.org',
  GOOGLE_CLIENT_ID: 'google-client',
  JWT_REFRESH_SECRET: 'website-secret',
};

@Module({
  imports: [JwtModule.register({})],
  controllers: [OAuthController, McpController],
  providers: [
    ConnectorConfig,
    ConnectorTokens,
    {
      provide: ConfigService,
      useValue: { getOrThrow: (name: string) => settings[name] },
    },
    { provide: DatabaseService, useValue: database },
    { provide: AuthService, useValue: auth },
    {
      provide: TrackerService,
      useValue: {
        getTracker: async (user: typeof asha) => ({ name: user.name }),
      },
    },
  ],
})
class TestModule {}

let app: INestApplication;
let base: string;
const jwt = new JwtService({});

before(async () => {
  app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
after(() => app.close());

const send = (path: string, init?: RequestInit) =>
  fetch(base + path, { redirect: 'manual', ...init });
const sendJson = (path: string, body: unknown, headers = {}) =>
  send(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

async function openApprovalPage(over: Record<string, string> = {}) {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'abc',
    resource: 'https://api.example.org/api/v1/mcp',
    ...over,
  });
  const response = await send(`/oauth/authorize?${query}`);
  return new URL(response.headers.get('location') ?? 'none:');
}

async function approve() {
  const page = await openApprovalPage();
  const request = page.searchParams.get('request') as string;
  const { jti } = jwt.decode<{ jti: string }>(request);
  const credential = jwt.sign({ nonce: jti }, { secret: 'google' });
  const response = await sendJson('/oauth/approve', { request, credential });
  const { redirect_to } = (await response.json()) as { redirect_to: string };
  return new URL(redirect_to);
}

async function exchange(form: Record<string, string>) {
  const response = await send('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: CLIENT, ...form }),
  });
  return { status: response.status, body: (await response.json()) as any };
}

const redeem = (code: string, over: Record<string, string> = {}) =>
  exchange({
    grant_type: 'authorization_code',
    code,
    redirect_uri: CALLBACK,
    code_verifier: VERIFIER,
    ...over,
  });

async function connect() {
  const back = await approve();
  const code = back.searchParams.get('code') as string;
  return { code, ...(await redeem(code)).body };
}

const refresh = (refresh_token: string) =>
  exchange({ grant_type: 'refresh_token', refresh_token });

const callTool = (token?: string, headers = {}) =>
  sendJson(
    '/mcp',
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_my_tracker', arguments: {} },
    },
    {
      accept: 'application/json, text/event-stream',
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
  );

test('Claude connects and reads the tracker of the person who approved', async () => {
  const page = await openApprovalPage();
  // Opened on the website's address, because Google does not allow sign-in on the API's.
  assert.equal(
    page.origin + page.pathname,
    'https://site.example.org/api/api/v1/oauth/approve',
  );

  const back = await approve();
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get('state'), 'abc');
  assert.equal(back.searchParams.get('iss'), 'https://api.example.org');

  const { status, body } = await redeem(
    back.searchParams.get('code') as string,
  );
  assert.equal(status, 200);
  const answer = await callTool(body.access_token);
  assert.equal(answer.status, 200);
  assert.match(await answer.text(), /\\"name\\":\\"Asha\\"/);
});

test('without a token, Claude is told where to sign in', async () => {
  const answer = await callTool();
  assert.equal(answer.status, 401);
  assert.equal(
    answer.headers.get('www-authenticate'),
    'Bearer resource_metadata="https://api.example.org/.well-known/oauth-protected-resource/api/v1/mcp", scope="tracker"',
  );
});

test('a Google sign-in made for another page is refused', async () => {
  const page = await openApprovalPage();
  const credential = jwt.sign({ nonce: 'other' }, { secret: 'google' });
  const response = await sendJson('/oauth/approve', {
    request: page.searchParams.get('request'),
    credential,
  });
  assert.equal(response.status, 400);
});

test('a code sent to anyone but Claude is never made', async () => {
  const query = `client_id=${encodeURIComponent(CLIENT)}&redirect_uri=https://evil.example/cb`;
  const response = await send(`/oauth/authorize?${query}`);
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('location'), null);

  const registration = await sendJson('/oauth/register', {
    redirect_uris: [CALLBACK, 'https://evil.example/cb'],
  });
  assert.equal(registration.status, 400);
});

test('a code needs its own verifier, and using it twice ends the connection', async () => {
  const back = await approve();
  const code = back.searchParams.get('code') as string;
  assert.equal(
    (await redeem(code, { code_verifier: 'w'.repeat(43) })).body.error,
    'invalid_grant',
  );
  const { body } = await redeem(code);
  assert.equal((await callTool(body.access_token)).status, 200);

  assert.equal((await redeem(code)).body.error, 'invalid_grant');
  assert.equal((await callTool(body.access_token)).status, 401);
  assert.equal((await refresh(body.refresh_token)).body.error, 'invalid_grant');
});

test('a refresh token repeated at once is a lost answer, repeated later is theft', async () => {
  const first = await connect();
  const second = await refresh(first.refresh_token);
  assert.equal(second.status, 200);
  assert.equal((await refresh(first.refresh_token)).status, 200);

  for (const [token, usedAt] of used) {
    if (token.startsWith('connector_refresh:')) {
      used.set(token, new Date(usedAt.getTime() - 61_000));
    }
  }
  assert.equal(
    (await refresh(first.refresh_token)).body.error,
    'invalid_grant',
  );
  assert.equal((await callTool(second.body.access_token)).status, 401);
});

test('connector tokens and website tokens are not interchangeable', async () => {
  const { access_token, refresh_token } = await connect();
  const website = jwt.sign({ sub: '7' }, { secret: 'website-secret' });
  assert.equal((await callTool(website)).status, 401);
  assert.equal((await callTool(refresh_token)).status, 401);
  assert.equal((await refresh(access_token)).body.error, 'invalid_grant');
  for (const token of [access_token, refresh_token]) {
    assert.throws(() => jwt.verify(token, { secret: 'website-secret' }));
  }
});

test('losing access to STUB stops Claude at once', async () => {
  const { access_token, refresh_token } = await connect();
  access = false;
  try {
    assert.equal((await callTool(access_token)).status, 401);
    assert.equal((await refresh(refresh_token)).body.error, 'invalid_grant');
  } finally {
    access = true;
  }
});

test('pages of other sites cannot call the connector', async () => {
  const { access_token } = await connect();
  const call = (origin: string) => callTool(access_token, { origin });
  assert.equal((await call('https://evil.example')).status, 403);
  assert.equal((await call('https://claude.ai')).status, 200);
});
