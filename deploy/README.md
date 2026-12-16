# Staging

Every push to `main` deploys that commit to `https://stub-staging-api.navgurukul.org`.
The staging frontend is an Amplify build of the `stub` repo's `dev` branch, pointed at that API.

- Production is not touched: it is still deployed by hand from the `prod_release` branches.
  When this code reaches production, it behaves as before, because both switches below are on
  unless they are set to `false`.
- Staging has its own small database, filled with STUB's test data from Dev. It never holds
  production data: the copy script refuses any source except the `dev` database.
- Staging never runs the daily jobs and never sends Slack, Discord, email or Google Sheets updates
  (`CRON_ENABLED=false` and `OUTBOUND_ENABLED=false`).

## Deploy

Merge into `main`. Watch it under Actions, "Deploy backend to staging". To redeploy without a
new merge, use "Run workflow" there. If the new version fails its health check, the previous
one is put back.

## Refresh staging data from Dev

On the server, through Session Manager: `sudo /opt/stub/refresh-staging-db.sh`.
It replaces everything in staging with a fresh copy of STUB's tables from Dev, and only reads Dev.
Afterwards it clears the projects' Slack and Discord links in staging.

## One-time setup (about an hour)

Until this is done, the workflow skips itself.

1. On a laptop with AWS admin rights and `gh` logged in:
   `AWS_PROFILE=<admin profile> bash deploy/aws/setup-staging.sh`
2. On the server, through Session Manager:

       sudo git clone https://github.com/navgurukul/AT-server.git /opt/stub/src
       sudo bash /opt/stub/src/deploy/server/install.sh
       sudo nano /opt/stub/staging.env        # set DATABASE_URL to the value step 1 printed
       sudo /opt/stub/refresh-staging-db.sh

3. In the Google Cloud console (APIs & Services, Credentials), open the STUB sign-in client and add the
   staging frontend URL that step 1 printed to "Authorized JavaScript origins".
4. First deploy: Actions, "Deploy backend to staging", Run workflow.

## What is where

| Piece | Where |
| --- | --- |
| Workflow | `.github/workflows/deploy-staging.yml` |
| Deploy command (SSM document `Stub-DeployBackend`) | `deploy/aws/ssm-deploy-document.json`. It accepts only the environment `staging` and a full commit SHA, so the GitHub role cannot run anything else on the server. |
| Build-and-run script | `deploy/server/deploy.sh`, installed as `/opt/stub/deploy.sh`. Container `stub-staging` on `127.0.0.1:9910`, behind nginx. |
| Settings and secrets | `/opt/stub/staging.env`, on the server only |
| Staging database | RDS instance `stub-staging`; its URL is in Parameter Store as `/stub/staging/database-url` |
