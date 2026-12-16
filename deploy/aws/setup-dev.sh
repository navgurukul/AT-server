#!/usr/bin/env bash
# One-time setup: after this, every merge into main updates Dev (https://navtrack.navgurukul.org).
#
# Run it in AWS CloudShell (region ap-south-1) as someone with AWS admin rights:
#   git clone -q https://github.com/navgurukul/AT-server.git && bash AT-server/deploy/aws/setup-dev.sh
# It also works on a laptop: AWS_PROFILE=<admin profile> bash deploy/aws/setup-dev.sh
#
# It does three things. Production is not touched, and Dev keeps running as it is until the
# first deploy. Safe to run again.
#   1. Server: finds the running Dev container, saves its settings, installs the deploy script
#      (deploy/server/install.sh).
#   2. AWS: a role that GitHub Actions in this repo (environment "dev") can use. All it can do is
#      run the "Stub-DeployBackend" command on the STUB server.
#   3. GitHub: the environment "dev" (deploys only from main) and the workflow's settings. This
#      needs gh, logged in as a repo admin. Without it, the script prints the commands to run.
set -euo pipefail

REGION=ap-south-1
REPO=navgurukul/AT-server
DEV_HOST=navtrack.navgurukul.org
DOC_NAME=Stub-DeployBackend
ROLE_NAME=stub-github-deploy-dev

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
aws() { command aws --region "$REGION" --no-cli-pager "$@"; }
step() { printf '\n==> %s\n' "$*"; }
for cmd in aws python3; do
  command -v "$cmd" >/dev/null || { echo "$cmd is required" >&2; exit 1; }
done

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
SERVER_IP=$(python3 -c 'import socket,sys; print(socket.gethostbyname(sys.argv[1]))' "$DEV_HOST")
INSTANCE_ID=$(aws ec2 describe-instances \
  --filters "Name=ip-address,Values=$SERVER_IP" "Name=instance-state-name,Values=running" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)
[[ "$INSTANCE_ID" == i-* ]] || { echo "No running server in this AWS account has the address of $DEV_HOST" >&2; exit 1; }

step "1. Preparing the server ($INSTANCE_ID)"
PARAMETERS=$(REPO="$REPO" python3 -c '
import json, os
print(json.dumps({"commands": [
    "set -eu",
    "export HOME=/root",
    "install -d -m 700 /opt/stub",
    "[ -d /opt/stub/src/.git ] || git clone -q https://github.com/%s.git /opt/stub/src" % os.environ["REPO"],
    "git -C /opt/stub/src fetch -q origin main",
    "git -C /opt/stub/src checkout -q --force --detach FETCH_HEAD",
    "bash /opt/stub/src/deploy/server/install.sh",
]}))')
COMMAND_ID=$(aws ssm send-command --instance-ids "$INSTANCE_ID" --document-name AWS-RunShellScript \
  --comment "STUB: prepare Dev deploys" --parameters "$PARAMETERS" --query Command.CommandId --output text)
STATUS=Pending
for _ in $(seq 1 60); do
  sleep 5
  STATUS=$(aws ssm get-command-invocation --command-id "$COMMAND_ID" --instance-id "$INSTANCE_ID" \
    --query Status --output text 2>/dev/null || echo Pending)
  case "$STATUS" in Success|Failed|Cancelled|TimedOut|Undeliverable|Terminated) break ;; esac
done
aws ssm get-command-invocation --command-id "$COMMAND_ID" --instance-id "$INSTANCE_ID" \
  --query '[StandardOutputContent,StandardErrorContent]' --output text
[ "$STATUS" = Success ] || { echo "The server step ended as '$STATUS'. Nothing else was set up." >&2; exit 1; }

step "2. Letting GitHub Actions deploy to Dev"
OIDC_ARN="arn:aws:iam::$ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
if aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$OIDC_ARN" >/dev/null 2>&1; then
  echo "AWS already trusts GitHub sign-ins"
else
  aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com \
    --client-id-list sts.amazonaws.com \
    --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1 >/dev/null
  echo "AWS now trusts GitHub sign-ins"
fi

TRUST=$(cat <<JSON
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
  "Principal":{"Federated":"$OIDC_ARN"},
  "Action":"sts:AssumeRoleWithWebIdentity",
  "Condition":{"StringEquals":{
    "token.actions.githubusercontent.com:aud":"sts.amazonaws.com",
    "token.actions.githubusercontent.com:sub":"repo:$REPO:environment:dev"}}}]}
JSON
)
POLICY=$(cat <<JSON
{"Version":"2012-10-17","Statement":[
  {"Sid":"RunOnlyTheDeployCommandOnlyOnTheStubServer","Effect":"Allow","Action":"ssm:SendCommand",
   "Resource":["arn:aws:ssm:$REGION:$ACCOUNT_ID:document/$DOC_NAME",
               "arn:aws:ec2:$REGION:$ACCOUNT_ID:instance/$INSTANCE_ID"]},
  {"Sid":"ReadDeployResults","Effect":"Allow","Action":"ssm:GetCommandInvocation","Resource":"*"}]}
JSON
)
if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE_NAME" --policy-document "$TRUST"
else
  aws iam create-role --role-name "$ROLE_NAME" --assume-role-policy-document "$TRUST" \
    --description "GitHub Actions in $REPO, environment dev: deploy STUB Dev" >/dev/null
fi
aws iam put-role-policy --role-name "$ROLE_NAME" --policy-name deploy-dev --policy-document "$POLICY"
ROLE_ARN="arn:aws:iam::$ACCOUNT_ID:role/$ROLE_NAME"
echo "role $ROLE_NAME is ready"

DOC_FILE="$HERE/ssm-deploy-document.json"
if aws ssm describe-document --name "$DOC_NAME" >/dev/null 2>&1; then
  if version=$(aws ssm update-document --name "$DOC_NAME" --content "file://$DOC_FILE" \
       --document-format JSON --document-version '$LATEST' \
       --query DocumentDescription.DocumentVersion --output text 2>/dev/null); then
    aws ssm update-document-default-version --name "$DOC_NAME" --document-version "$version" >/dev/null
  fi
else
  aws ssm create-document --name "$DOC_NAME" --document-type Command --document-format JSON \
    --content "file://$DOC_FILE" >/dev/null
fi
echo "command $DOC_NAME is ready"

step "3. GitHub settings"
if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
  gh api -X PUT "repos/$REPO/environments/dev" --silent --input - \
    <<<'{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
  gh api -X POST "repos/$REPO/environments/dev/deployment-branch-policies" \
    -f name=main -f type=branch --silent 2>/dev/null || true   # already there on re-runs
  gh variable set STUB_SERVER_INSTANCE_ID --repo "$REPO" --body "$INSTANCE_ID"
  gh variable set AWS_DEPLOY_ROLE_ARN     --repo "$REPO" --body "$ROLE_ARN"
  echo "Done. The next merge into main updates Dev. To deploy now: GitHub > Actions >"
  echo "\"Deploy backend to Dev\" > Run workflow."
else
  cat <<TXT
gh is not available here, so one step is left. Run this where gh is logged in as a repo admin
(or give these lines to Claude Code):

  gh api -X PUT repos/$REPO/environments/dev --silent --input - <<<'{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
  gh api -X POST repos/$REPO/environments/dev/deployment-branch-policies -f name=main -f type=branch --silent
  gh variable set STUB_SERVER_INSTANCE_ID --repo $REPO --body $INSTANCE_ID
  gh variable set AWS_DEPLOY_ROLE_ARN --repo $REPO --body $ROLE_ARN
TXT
fi
