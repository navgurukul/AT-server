# Fill STUB from Slack

For people who do not have Claude. Type `/stub` in any Slack channel or DM, fill the form, check it, and
save. Only you see the form.

1. `/stub` opens a form with the day, project, hours and what you did. Text typed after the command, such
   as `/stub Fixed the login page`, is already filled in.
2. **Next** shows exactly what will be saved, what the day already has, and the day's total.
3. **Save** adds it. An empty past day asks you to tick a box first, because it uses a lifeline.
4. **Fill another entry** opens the form again on the same day.

Slack does not run commands inside a thread, so type it in the channel itself.

The rules are the website's. Days that can no longer be filled are not in the list, hours are added to what
the day already has, and the project's channel gets its usual post at 9 AM. Correcting or deleting an entry
is done on the website.

## Set it up

It needs a small Slack app of its own. Do not add this to NavG: an app has one address for button presses
and one for messages, and another service already answers messages sent to NavG.

1. Open <https://api.slack.com/apps>, choose Create New App, From a manifest, and pick the NavGurukul
   workspace. Paste this:

   ```yaml
   display_information:
     name: STUB
     description: Fill your STUB tracker from Slack
   features:
     bot_user:
       display_name: STUB
       always_online: true
     slash_commands:
       - command: /stub
         url: https://stub-api.navgurukul.org/api/v1/slack
         description: Fill your STUB tracker
         usage_hint: "[what you did]"
         should_escape: false
   oauth_config:
     scopes:
       bot:
         - commands
         - users:read
         - users:read.email
   settings:
     interactivity:
       is_enabled: true
       request_url: https://stub-api.navgurukul.org/api/v1/slack
     org_deploy_enabled: false
     socket_mode_enabled: false
     token_rotation_enabled: false
   ```

2. Check that no other app in the workspace already uses `/stub`. Slack runs the one installed last.
3. Install it to the workspace. A workspace admin may have to approve it.
4. Put two values in the server's `.env` and restart the server:

   | Setting | Where it is in the Slack app |
   | --- | --- |
   | `STUB_SLACK_SIGNING_SECRET` | Basic Information, Signing Secret |
   | `STUB_SLACK_BOT_TOKEN` | OAuth & Permissions, Bot User OAuth Token |

Without both, the address answers 404 and nothing else changes, so the code can go live first. To switch
it off later, remove them and restart.

5. Try it once with a real account, on a phone too: an entry for today, a past day up to the lifeline box,
   and `/stub` with a `&` in the text. If everybody is told that STUB could not find a confirmed email, Slack
   is not sending `is_email_confirmed`.

The app cannot read or send messages. Slack lets it look up the workspace's members and their emails, and it
uses that only for the person who typed `/stub`.

## How it works

The code is in `src/modules/slack`.

| File | Job |
| --- | --- |
| `slack.controller.ts` | The address Slack calls. Checks the signature and answers within Slack's three seconds |
| `slack-signature.ts` | Checks that a request really comes from Slack |
| `slack-form.service.ts` | The steps: open, check, save |
| `slack-form.views.ts` | What the person sees |
| `slack-api.ts` | The calls made to Slack |

Reading, rules and saving go through `TrackerService`, which the Claude connector uses too, so a change to
STUB's rules reaches both.

**Who is filling.** The server asks Slack for the confirmed email of whoever typed the command, and uses
the STUB account with that email. People from other organisations in shared channels are refused. The
`slack_id` column is not used, because some ids in it are wrong or belong to two people. Access is checked
at every step, so somebody who leaves or is suspended is stopped at once.

**Saving once.** The form remembers how many hours the day had. If that changed before Save, nothing is
saved and the person sees the day as it is now. If that very entry is what was added, Save was pressed
twice, so the person just sees that it is saved. When the project already had the same words, that cannot be
told apart, so the person sees the day and decides.

**Slow moments.** Slack waits three seconds for an answer. A save that takes longer shows "Saving…" and then
the result, or a private message if the form was closed.

## If something goes wrong

| What you see | Why |
| --- | --- |
| "STUB has no account for ..." | The email on the Slack profile is not the one in STUB |
| "Your STUB account is not set up yet" | That person has never signed in on the website |
| "/stub failed with the error ..." | The server is down, in maintenance, or has the wrong signing secret |
| "STUB could not open the form", for everybody | See the server's log for Slack's reason. Slack refuses a form above 250,000 characters, which is about 2,000 active projects |
| "STUB had a problem" or "could not confirm" | See the server's log. Each step writes one `SlackForm` line with the user id and outcome, never what was written |
