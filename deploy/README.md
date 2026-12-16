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
- **Go back to an earlier version:** revert the commit on `main`. In a hurry, on the server:
  `sudo /opt/stub/deploy.sh dev <full commit sha>`.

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
