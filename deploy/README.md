# Deploying the STUB backend

| | Dev | Production |
| --- | --- | --- |
| Website | https://dev.d10jbadpr8255t.amplifyapp.com | https://stub.navgurukul.org |
| API | https://navtrack.navgurukul.org | https://stub-api.navgurukul.org |
| Deployed by | every merge into `main`, automatically | hand, from a `prod_release` branch |

## Dev

Merge into `main`, then watch Actions, "Deploy backend to Dev". Green means Dev runs that commit.
To deploy again without a merge, use "Run workflow" there.

The new version is started next to the running one first. If it does not start, Dev keeps the old
version and the run turns red.

- **Do not start Dev by hand on the server any more.** The next deploy would replace it anyway.
- **Dev sends nothing and runs no daily jobs:** `CRON_ENABLED` and `OUTBOUND_ENABLED` are `false` in
  `/opt/stub/dev.env` on the server. To test one of them, set it to `true` there and deploy again.
  Both are on unless set to `false`, so production behaves as before.
- **Database changes are applied automatically on Dev.** Add a numbered SQL file to `drizzle/`; each
  one runs once, before the new version takes over, so it must also work for the version still
  running. In production, run `npm run db:apply` by hand before deploying (`-- --list` only shows
  what is waiting).
- **The 2027 leave policy is already on.** `LEAVE_POLICY_2027_FROM` in `/opt/stub/dev.env` starts it
  on 1 December 2026, and each deploy runs the leave policy job. Production starts on 1 January 2027.
- **Go back to an earlier version:** revert the commit on `main`. In a hurry, on the server:
  `sudo /opt/stub/deploy.sh dev <full commit sha>`.

## Leave Policy 2027 in production

1. Take an RDS snapshot.
2. Run `npm run db:apply` against the production database. It changes no one's leave.
3. Deploy the `prod_release` branch before 1 January 2027. Leave `LEAVE_POLICY_2027_FROM` unset.
4. As an admin, open `GET /api/v1/leave-allocation/policy/preview`. It shows what will change and who
   will be skipped, and changes nothing. Fix missing employment types in the PnC sheet.
5. The job runs at 00:10 on 1 January, and every night after that. Everyone's 2026 balances are kept
   in `leave_balance_closings`.

The rules (days, who gets what, comp-off) are in `src/common/leave-policy` and
`src/modules/leaves/rules`. Run `npm test` after changing them.

**Unused 2026 casual leave** lapses unless `LEAVE_CASUAL_CARRY_DAYS` is set in the server's settings.
With `5`, up to 5 days move into privilege leave (intern leave for interns). It can also be set after
1 January: the next nightly run moves the days.

**Every later 1 January** the same job closes the old year: up to 30 days of unused privilege leave
move on, the rest is listed for PnC to pay out, and wellness and special leave start again. Preview
it at `GET /api/v1/leave-allocation/policy/preview?on=2028-01-01`. The result is kept in
`leave_balance_closings` (`carried_hours`, `paid_out_hours`).

Done by hand: paying someone for privilege leave they asked to cash out, and refused privilege leave
that may go above 30 days.

**Leave that needs both PnC and the manager:** wedding and election leave to begin with. Switch it on
or off for a leave type with
`UPDATE leave_types SET needs_pnc_approval = true WHERE name = 'Exam Leave';`.

To run the tests that need a database, point `TEST_DATABASE_URL` at an empty Postgres on your own
computer. They delete everything in it.

## One-time setup

Until this is done, the workflow skips itself. Open AWS CloudShell in region ap-south-1 as an admin
and run:

    git clone -q https://github.com/navgurukul/AT-server.git && bash AT-server/deploy/aws/setup-dev.sh

It does not change the running Dev or production. If it ends with `gh` commands, run those as a
repo admin. Then start the first deploy with "Run workflow".

## What is where

| Piece | Where |
| --- | --- |
| Workflow | `.github/workflows/deploy-dev.yml` |
| Deploy command (SSM document `Stub-DeployBackend`) | `deploy/aws/ssm-deploy-document.json`. It accepts only `dev` and a full commit SHA, so GitHub cannot run anything else on the server. |
| Build-and-run script | `deploy/server/deploy.sh`, installed as `/opt/stub/deploy.sh`. Runs container `stub-dev`. |
| Settings and secrets | `/opt/stub/dev.env`, on the server only |
