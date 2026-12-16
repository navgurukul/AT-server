#!/usr/bin/env bash
# One-time setup for STUB staging. Run it from a laptop as someone with AWS admin rights and
# admin rights on the GitHub repos (gh logged in). Safe to run again: finished steps are skipped.
#
#   AWS_PROFILE=<your admin profile> bash deploy/aws/setup-staging.sh
#
# It creates:
#   - a deploy role that GitHub Actions in navgurukul/AT-server (environment "staging") can use,
#     allowed only to run the "Stub-DeployBackend" command on the STUB server
#   - that command: an SSM document that runs /opt/stub/deploy.sh with a commit SHA
#   - DNS: stub-staging-api.navgurukul.org -> the STUB server
#   - a small private Postgres for staging (stub-staging) that only the STUB server can reach
#   - the GitHub environment "staging" (deploys only from main) and the workflow's settings
#   - an Amplify build of the frontend's dev branch, pointed at the staging API
# Production is not touched.
set -euo pipefail

REGION=ap-south-1
BACKEND_REPO=navgurukul/AT-server
FRONTEND_REPO=navgurukul/stub
SERVER_HOSTNAME=navtrack.navgurukul.org        # an existing STUB API name, used to find the server
STAGING_HOST=stub-staging-api.navgurukul.org
ZONE=navgurukul.org
AMPLIFY_APP_NAME=stub                          # the Amplify app that serves stub.navgurukul.org
FRONTEND_BRANCH=dev                            # frontend branch that staging shows
DOC_NAME=Stub-DeployBackend
ROLE_NAME=stub-github-deploy-staging
DB_ID=stub-staging
DB_NAME=stub_staging
DB_USER=stubadmin
DB_SG_NAME=stub-staging-db
DB_URL_PARAM=/stub/staging/database-url

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
aws() { command aws --region "$REGION" "$@"; }
step() { printf '\n==> %s\n' "$*"; }

for cmd in aws gh dig openssl; do
  command -v "$cmd" >/dev/null || { echo "$cmd is required" >&2; exit 1; }
done
gh auth status >/dev/null 2>&1 || { echo "Log in to GitHub first: gh auth login" >&2; exit 1; }

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
echo "AWS account $ACCOUNT_ID, region $REGION"

step "Finding the STUB server"
SERVER_IP=$(dig +short "$SERVER_HOSTNAME" | tail -n1)
read -r INSTANCE_ID VPC_ID SERVER_SG < <(aws ec2 describe-instances \
  --filters "Name=ip-address,Values=$SERVER_IP" "Name=instance-state-name,Values=running" \
  --query 'Reservations[0].Instances[0].[InstanceId,VpcId,SecurityGroups[0].GroupId]' --output text)
[[ "$INSTANCE_ID" == i-* ]] || { echo "No running instance has the address $SERVER_IP" >&2; exit 1; }
echo "$INSTANCE_ID ($SERVER_IP) in $VPC_ID"

step "Let AWS trust GitHub Actions sign-ins (OIDC provider)"
OIDC_ARN="arn:aws:iam::$ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
if aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$OIDC_ARN" >/dev/null 2>&1; then
  echo "already there"
else
  aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com \
    --client-id-list sts.amazonaws.com \
    --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1 >/dev/null
  echo "created"
fi

step "Deploy role $ROLE_NAME"
TRUST=$(cat <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
  "Principal":{"Federated":"$OIDC_ARN"},
  "Action":"sts:AssumeRoleWithWebIdentity",
  "Condition":{"StringEquals":{
    "token.actions.githubusercontent.com:aud":"sts.amazonaws.com",
    "token.actions.githubusercontent.com:sub":"repo:$BACKEND_REPO:environment:staging"}}}]}
EOF
)
if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE_NAME" --policy-document "$TRUST"
  echo "already there (trust rule refreshed)"
else
  aws iam create-role --role-name "$ROLE_NAME" --assume-role-policy-document "$TRUST" \
    --description "GitHub Actions in $BACKEND_REPO, environment staging: deploy STUB staging" >/dev/null
  echo "created"
fi
POLICY=$(cat <<EOF
{"Version":"2012-10-17","Statement":[
  {"Sid":"RunOnlyTheDeployCommandOnlyOnTheStubServer","Effect":"Allow","Action":"ssm:SendCommand",
   "Resource":["arn:aws:ssm:$REGION:$ACCOUNT_ID:document/$DOC_NAME",
               "arn:aws:ec2:$REGION:$ACCOUNT_ID:instance/$INSTANCE_ID"]},
  {"Sid":"ReadDeployResults","Effect":"Allow",
   "Action":["ssm:GetCommandInvocation","ssm:ListCommandInvocations"],"Resource":"*"}]}
EOF
)
aws iam put-role-policy --role-name "$ROLE_NAME" --policy-name deploy-staging --policy-document "$POLICY"
ROLE_ARN="arn:aws:iam::$ACCOUNT_ID:role/$ROLE_NAME"

step "Deploy command $DOC_NAME (SSM document)"
DOC_FILE="$HERE/ssm-deploy-document.json"
if aws ssm describe-document --name "$DOC_NAME" >/dev/null 2>&1; then
  if version=$(aws ssm update-document --name "$DOC_NAME" --content "file://$DOC_FILE" \
       --document-format JSON --document-version '$LATEST' \
       --query DocumentDescription.DocumentVersion --output text 2>/dev/null); then
    aws ssm update-document-default-version --name "$DOC_NAME" --document-version "$version" >/dev/null
    echo "updated to version $version"
  else
    echo "already up to date"
  fi
else
  aws ssm create-document --name "$DOC_NAME" --document-type Command --document-format JSON \
    --content "file://$DOC_FILE" >/dev/null
  echo "created"
fi

step "DNS: $STAGING_HOST -> $SERVER_IP"
ZONE_ID=$(aws route53 list-hosted-zones-by-name --dns-name "$ZONE" \
  --query "HostedZones[?Name=='$ZONE.' && Config.PrivateZone==\`false\`].Id | [0]" --output text)
aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch "$(cat <<EOF
{"Comment":"STUB staging API","Changes":[{"Action":"UPSERT","ResourceRecordSet":{
  "Name":"$STAGING_HOST","Type":"A","TTL":300,"ResourceRecords":[{"Value":"$SERVER_IP"}]}}]}
EOF
)" >/dev/null
echo "done"

step "Staging database $DB_ID (private; only the STUB server can reach it)"
DB_SG=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=$DB_SG_NAME" "Name=vpc-id,Values=$VPC_ID" \
  --query 'SecurityGroups[0].GroupId' --output text)
if [ "$DB_SG" = "None" ]; then
  DB_SG=$(aws ec2 create-security-group --group-name "$DB_SG_NAME" --vpc-id "$VPC_ID" \
    --description "STUB staging Postgres, reachable only from the STUB server" --query GroupId --output text)
  aws ec2 authorize-security-group-ingress --group-id "$DB_SG" --ip-permissions \
    "IpProtocol=tcp,FromPort=5432,ToPort=5432,UserIdGroupPairs=[{GroupId=$SERVER_SG,Description=STUB server}]" >/dev/null
  echo "firewall group $DB_SG created"
fi
if aws rds describe-db-instances --db-instance-identifier "$DB_ID" >/dev/null 2>&1; then
  echo "database already there"
  DB_URL=$(aws ssm get-parameter --name "$DB_URL_PARAM" --with-decryption \
    --query Parameter.Value --output text 2>/dev/null || echo "(not found in Parameter Store)")
else
  PG_VERSION=$(aws rds describe-db-engine-versions --engine postgres --engine-version 16 --default-only \
    --query 'DBEngineVersions[0].EngineVersion' --output text)
  DB_PASSWORD=$(openssl rand -hex 24)
  aws rds create-db-instance --db-instance-identifier "$DB_ID" \
    --engine postgres --engine-version "$PG_VERSION" --db-instance-class db.t4g.micro \
    --allocated-storage 20 --storage-type gp3 --storage-encrypted \
    --master-username "$DB_USER" --master-user-password "$DB_PASSWORD" --db-name "$DB_NAME" \
    --vpc-security-group-ids "$DB_SG" --db-subnet-group-name default --no-publicly-accessible \
    --backup-retention-period 1 --no-multi-az --no-deletion-protection --copy-tags-to-snapshot \
    --tags Key=project,Value=stub Key=environment,Value=staging >/dev/null
  echo "creating Postgres $PG_VERSION; this takes about 10 minutes..."
  aws rds wait db-instance-available --db-instance-identifier "$DB_ID"
  ENDPOINT=$(aws rds describe-db-instances --db-instance-identifier "$DB_ID" \
    --query 'DBInstances[0].Endpoint.Address' --output text)
  DB_URL="postgres://$DB_USER:$DB_PASSWORD@$ENDPOINT:5432/$DB_NAME?sslmode=require"
  aws ssm put-parameter --name "$DB_URL_PARAM" --type SecureString --value "$DB_URL" --overwrite >/dev/null
  echo "ready; its URL is kept in Parameter Store as $DB_URL_PARAM"
fi

step "GitHub environment 'staging' in $BACKEND_REPO"
gh api -X PUT "repos/$BACKEND_REPO/environments/staging" --silent --input - \
  <<<'{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
gh api -X POST "repos/$BACKEND_REPO/environments/staging/deployment-branch-policies" \
  -f name=main -f type=branch --silent 2>/dev/null || true   # already there on re-runs
# Repository-level, so the workflow can see them before the job starts (it skips itself until they exist).
gh variable set AWS_DEPLOY_ROLE_ARN     --repo "$BACKEND_REPO" --body "$ROLE_ARN"
gh variable set STUB_SERVER_INSTANCE_ID --repo "$BACKEND_REPO" --body "$INSTANCE_ID"
gh variable set STAGING_API_HOST        --repo "$BACKEND_REPO" --body "$STAGING_HOST"
echo "only main can deploy to staging; workflow settings saved"

step "Frontend: Amplify build of $FRONTEND_REPO '$FRONTEND_BRANCH' in the '$AMPLIFY_APP_NAME' app"
APP_ID=$(aws amplify list-apps --no-paginate --max-results 100 \
  --query "apps[?name=='$AMPLIFY_APP_NAME'].appId | [0]" --output text)
if aws amplify get-branch --app-id "$APP_ID" --branch-name "$FRONTEND_BRANCH" >/dev/null 2>&1; then
  echo "Amplify branch already there"
else
  aws amplify create-branch --app-id "$APP_ID" --branch-name "$FRONTEND_BRANCH" --stage BETA --enable-auto-build \
    --environment-variables "NEXT_PUBLIC_API_BASE_URL=https://$STAGING_HOST/api,BACKEND_PROXY_TARGET=https://$STAGING_HOST" >/dev/null
  aws amplify start-job --app-id "$APP_ID" --branch-name "$FRONTEND_BRANCH" --job-type RELEASE >/dev/null
  echo "created; first build started"
fi
FRONTEND_URL="https://$FRONTEND_BRANCH.$APP_ID.amplifyapp.com"

cat <<EOF

==> AWS and GitHub are ready. Three things left:

1. On the server, through Session Manager (EC2 console > $INSTANCE_ID > Connect > Session Manager):
     sudo git clone https://github.com/$BACKEND_REPO.git /opt/stub/src
     sudo bash /opt/stub/src/deploy/server/install.sh
     sudo nano /opt/stub/staging.env        # set DATABASE_URL to the value below
     sudo /opt/stub/refresh-staging-db.sh   # copies Dev's STUB test data into staging

   Staging DATABASE_URL (also kept in Parameter Store as $DB_URL_PARAM):
     $DB_URL

2. Google Cloud console > APIs & Services > Credentials > the STUB sign-in client:
   add $FRONTEND_URL to "Authorized JavaScript origins".

3. Deploy: every merge into main now deploys staging. For the first one, without a new merge:
   GitHub > $BACKEND_REPO > Actions > "Deploy backend to staging" > Run workflow (on main).
   Then open $FRONTEND_URL
EOF
