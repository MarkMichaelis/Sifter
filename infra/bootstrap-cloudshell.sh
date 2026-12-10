#!/bin/bash
# One-time bootstrap from Google Cloud Shell: creates the Google Cloud resources, deploys
# the first revision and adds the settings file. Later deploys run from GitHub Actions
# (deploy.yml) on every merge to main. Safe to run again.
# Usage: bash bootstrap-cloudshell.sh [project-id] [region]
# The mailbox it manages is the Google account Cloud Shell is signed in as.
set -euo pipefail
PROJECT=${1:-sifter-mail}; REGION=${2:-us-west1}
MAILBOX=$(gcloud config get-value account 2>/dev/null)
gcloud config set project "$PROJECT" >/dev/null
echo "Mailbox: $MAILBOX"

echo "== 1/7 PowerShell"
# Cloud Shell has a 'pwsh' stub that only prints install advice, so test that it runs.
PWSH=/opt/microsoft/powershell/7/pwsh
if ! "$PWSH" -NoProfile -Command 1 >/dev/null 2>&1; then
  sudo apt-get update -qq && sudo apt-get install -y -qq wget >/dev/null
  wget -q "https://packages.microsoft.com/config/ubuntu/$(. /etc/os-release && echo "$VERSION_ID")/packages-microsoft-prod.deb"
  sudo dpkg -i packages-microsoft-prod.deb >/dev/null && rm packages-microsoft-prod.deb
  sudo apt-get update -qq && sudo apt-get install -y -qq powershell >/dev/null
fi
"$PWSH" -NoProfile -Command '$PSVersionTable.PSVersion.ToString()'

echo "== 2/7 Get the code"
if [ -d ~/Sifter/.git ]; then git -C ~/Sifter fetch -q origin main && git -C ~/Sifter checkout -q main && git -C ~/Sifter reset -q --hard origin/main
else git clone -q https://github.com/MarkMichaelis/Sifter.git ~/Sifter; fi
cd ~/Sifter; SHA=$(git rev-parse --short HEAD)

echo "== 3/7 Create the Google Cloud resources"
"$PWSH" ./infra/Setup-GoogleCloud.ps1 -ProjectId "$PROJECT" -GitHubRepository MarkMichaelis/Sifter -Region "$REGION"

echo "== 4/7 Build and deploy the service (a few minutes)"
IMAGE="$REGION-docker.pkg.dev/$PROJECT/sifter/service:$SHA"
gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet >/dev/null
docker build -q -t "$IMAGE" .
docker push -q "$IMAGE"
gcloud run deploy sifter --region "$REGION" --image "$IMAGE" --no-allow-unauthenticated \
  --service-account "sifter-runtime@$PROJECT.iam.gserviceaccount.com" \
  --min-instances 0 --max-instances 2 --memory 512Mi --timeout 300 --quiet

echo "== 5/7 Pick a Gemini model that answers"
TOKEN=$(gcloud auth print-access-token); MODEL=""
for m in gemini-3.5-flash gemini-3-flash gemini-2.5-flash; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    "https://aiplatform.googleapis.com/v1/projects/$PROJECT/locations/global/publishers/google/models/$m:generateContent" \
    -d '{"contents":[{"role":"user","parts":[{"text":"Say OK"}]}]}')
  echo "  $m -> $code"; if [ "$code" = 200 ]; then MODEL=$m; break; fi
done
[ -n "$MODEL" ] || { echo "No Gemini model answered. Stop here and tell Claude."; exit 1; }

echo "== 6/7 Settings file and connections"
CFG=~/sifter-config.json
printf '{"projectId":"%s","ai":{"provider":"gemini","model":"%s","location":"global"},"accounts":[{"address":"%s"}]}\n' "$PROJECT" "$MODEL" "$MAILBOX" > "$CFG"
gcloud secrets versions add sifter-config --data-file="$CFG" >/dev/null
"$PWSH" ./infra/Setup-GoogleCloud.ps1 -ProjectId "$PROJECT" -GitHubRepository MarkMichaelis/Sifter -Region "$REGION" -AfterDeploy

echo "== 7/7 Health check"
URL=$(gcloud run services describe sifter --region "$REGION" --format 'value(status.url)')
curl -s -H "Authorization: Bearer $(gcloud auth print-identity-token)" "$URL/health" || true
echo
echo "CLIENT ID for the Admin console: $(gcloud iam service-accounts describe sifter-runtime@$PROJECT.iam.gserviceaccount.com --format 'value(oauth2ClientId)')"
echo "SIFTER DEPLOYED OK"
