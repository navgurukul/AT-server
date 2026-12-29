# Fill the STUB tracker from Claude

People can ask Claude to "fill my tracker for today". Claude looks at what is already logged, works out
the day from the conversation and the other tools the person has connected, and shows a draft. It saves
after the person says yes.

## Connect it

**Once for the organisation.** An owner of the Claude organisation opens
<https://claude.ai/admin-settings/connectors>, chooses Add > Custom > Web, enters this address and names
it `STUB`:

    https://stub-api.navgurukul.org/api/v1/mcp

**Once per person.** Open <https://claude.ai/customize/connectors>, choose Connect next to STUB, and sign
in with your NavGurukul Google account. People on their own Claude plan first add the address there
themselves.

A connector added in claude.ai also appears in Claude Code when you log in with the same account. To add
it to Claude Code only:

    claude mcp add --transport http --scope user stub https://stub-api.navgurukul.org/api/v1/mcp
    claude mcp login stub

Then ask: "Fill my STUB tracker for today."

## What Claude can do

| Tool | What it does |
| --- | --- |
| `get_my_tracker` | Reads your days, entries, leave days and lifelines for this salary cycle or the last one |
| `list_projects` | Lists active projects, with the ones you use most first |
| `save_tracker_day` | Adds hours to one day |
| `correct_tracker_entry` | Changes an entry that can still be edited |

It cannot see or change anyone else's tracker, see pay, apply for leave, delete entries or use admin
rights. Admins get no extra rights through Claude.

The website's rules apply: half-hour steps, 12 hours a day, the last 3 working days, lifelines, leave
days and the 7 AM cut-off. The project's Slack or Discord channel gets its usual post at 9 AM, with any
correction made before then. Two extra checks protect people:

- Claude has to say how many hours the day already has. If that is out of date, nothing is saved, so the
  same work is not added twice.
- An empty past day is saved only after the person agrees to use a lifeline.

## How it works

The code is in `src/modules/claude-connector`.

| File | Job |
| --- | --- |
| `mcp.controller.ts` | The address Claude calls. Checks the token on every call |
| `tracker-tools.ts` | The four tools and the instructions Claude reads |
| `tracker.service.ts`, `tracker.rules.ts` | What the tools do, through the existing `TimesheetsService` |
| `oauth.controller.ts`, `approval-page.ts` | Sign-in and the page where a person approves |
| `connector-tokens.service.ts` | Codes and tokens |

**Sign-in.** Claude opens the approval page, the person signs in with Google there, and Claude gets its
own tokens. The page is opened through the website (`/api/*` is forwarded to this server), because
Google allows sign-in on the website's address and not on the API's.

**Tokens.** An access token lasts one hour and a refresh token 30 days from its last use. They do not work
on the website's API, and website tokens do not work here. Every call loads the person again, so somebody
who leaves or is suspended loses access at once. Used codes and refresh tokens are kept in
`auth_blacklisted_tokens`.

**Disconnecting.** People disconnect in Claude. To end every connection, change `JWT_REFRESH_SECRET`;
this also signs everybody out of the website.

## Settings

Production needs none. Any other environment must set its own public addresses, or Claude cannot
connect to it:

| Setting | Default |
| --- | --- |
| `CLAUDE_CONNECTOR_API_URL` | `https://stub-api.navgurukul.org` |
| `CLAUDE_CONNECTOR_SITE_URL` | `https://stub.navgurukul.org` |

On your own computer set both to `http://localhost:3000`, use a local database, and add
`http://localhost:3000/api/v1/mcp` to Claude Code.

## If something goes wrong

| What you see | Why |
| --- | --- |
| "This page has expired" | The approval page is open for 10 minutes. Choose Connect again |
| "Please login using your Team ID" | That Google account is not in STUB. Use your NavGurukul account |
| Google sign-in does not load | A browser extension blocks it, or the website's address is no longer allowed for STUB's Google client |
| Claude asks to connect again | The connection was not used for 30 days, or access to STUB ended |

Each tool call writes one log line with the tool, the user id and the outcome. Descriptions, hours and
tokens are never logged.
