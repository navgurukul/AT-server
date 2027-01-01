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
the day already has, and the project's channel gets its usual post at 9 AM. A saved entry cannot be changed
or deleted from Slack. An admin does that on the website, and people who have Claude can correct their own
entry there until 7 AM the next day.

## Set it up

It needs a small Slack app of its own. Do not add this to NavG: an app has one address for button presses
and one for messages, and another service already answers messages sent to NavG.

1. Put this code live. Nothing changes yet: without the two values from step 5, the address answers 404.
2. Type `/stub` in a Slack message box. If another app already has that command, rename that one first,
   because Slack runs only the one that was installed last.
3. Open <https://api.slack.com/apps>, choose Create New App, From a manifest, and pick the NavGurukul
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

4. Install it to the workspace. A workspace admin may have to approve it. Until step 5 is done, `/stub` shows
   an error to anyone who types it.
5. Put two values in the server's `.env` and deploy again, or run `docker compose up -d app`. A plain
   `docker compose restart` does not read new values.

   | Setting | Where it is in the Slack app |
   | --- | --- |
   | `STUB_SLACK_SIGNING_SECRET` | Basic Information, Signing Secret |
   | `STUB_SLACK_BOT_TOKEN` | OAuth & Permissions, Bot User OAuth Token. It is there after step 4 |

6. Try it with one real account, on a phone too. Fill in real work for today, because the project's channel
   gets it at 9 AM and only an admin can delete it. Go up to the lifeline box for a past day and press Cancel,
   and try `/stub` with a `&` in the text. If everybody is told that STUB could not find a confirmed email,
   Slack is not sending `is_email_confirmed`.

To switch it off later, remove the two values, deploy again, and delete the app in Slack, or `/stub` stays in
the list and shows an error.

The app cannot read messages or post in channels. It can only answer the person who typed `/stub`, and only
they see that. Slack lets it look up the workspace's members and their emails, and it uses that only for the
same person.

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

**Saving once.** The form remembers how many hours the day had and what the project's entry will be after
saving. If the day changed before Save, nothing is saved and the person sees the day as it is now. If the
project's entry is exactly what this save would have made, Save was pressed twice, so the person just sees
that it is saved. When the project already had the same words, that cannot be told apart, so the person sees
the day and decides.

**Slow moments.** Slack waits three seconds for an answer. A save that takes longer shows "Saving…" and then
the result. If the form was closed, the result comes as a private message, which Slack allows for 30 minutes
after `/stub`.

## If something goes wrong

| What you see | Why |
| --- | --- |
| "STUB has no account for ..." | The email on the Slack profile is not the one in STUB |
| "could not find a confirmed NavGurukul email" | The Slack account has no confirmed email, or is from another organisation |
| "Your STUB account is not set up yet" | That person has never signed in on the website |
| "STUB is missing some of your details" | A new joiner whose joining date or employment type is not in STUB yet |
| "/stub failed with the error ...", or Slack's own error on Next or Save | The server is down, in maintenance, or has the wrong signing secret |
| "STUB could not open the form", for everybody | See the server's log for Slack's reason. Slack refuses a form above 250,000 characters, which is about 2,000 active projects |
| "STUB had a problem", "is not answering" or "could not confirm" | See the server's log. Each step writes one `SlackForm` line with the user id and outcome, never what was written |
