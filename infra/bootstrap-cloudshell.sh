#!/bin/bash
# One-time bootstrap from Google Cloud Shell: creates the Google Cloud resources, deploys
# the first revision and adds the settings file. Later deploys run from GitHub Actions
# (deploy.yml) on every merge to main. Safe to run again: it keeps an existing settings file.
# It sets up the project Cloud Shell is open in, in region us-west1.
# The mailbox it manages is the Google Workspace account Cloud Shell is signed in as.
set -euo pipefail
PROJECT=$(gcloud config get-value project 2>/dev/null || true)
if [ -z "$PROJECT" ]; then
  echo "Open Cloud Shell in the project to set up (or run: gcloud config set project <project-id>), then run this again." >&2
  exit 1
fi
REGION=us-west1
REPOSITORY=MarkMichaelis/Sifter
MAILBOX=$(gcloud config get-value account 2>/dev/null || true)
if [ -z "$MAILBOX" ] || [[ "$MAILBOX" == *+* ]]; then
  echo "Cloud Shell must be signed in as the Workspace mailbox Sifter manages (no '+' in the address)." >&2
  exit 1
fi
echo "Project: $PROJECT  Region: $REGION  Mailbox: $MAILBOX"

echo "== 1/7 PowerShell"
# Cloud Shell has a 'pwsh' stub that only prints install advice, so test the real binary.
PWSH=/opt/microsoft/powershell/7/pwsh
if ! "$PWSH" -NoProfile -Command 1 >/dev/null 2>&1; then
  sudo apt-get update -qq
  sudo apt-get install -y -qq wget >/dev/null
  wget -q -O /tmp/packages-microsoft-prod.deb \
    "https://packages.microsoft.com/config/ubuntu/$(. /etc/os-release && echo "$VERSION_ID")/packages-microsoft-prod.deb"
  sudo dpkg -i /tmp/packages-microsoft-prod.deb >/dev/null
  rm -f /tmp/packages-microsoft-prod.deb
  sudo apt-get update -qq
  sudo apt-get install -y -qq powershell >/dev/null
fi
"$PWSH" -NoProfile -Command '$PSVersionTable.PSVersion.ToString()'

echo "== 2/7 Get the code"
if [ -d ~/Sifter/.git ]; then
  git -C ~/Sifter fetch -q origin main
  git -C ~/Sifter checkout -q main
  git -C ~/Sifter reset -q --hard origin/main
else
  git clone -q "https://github.com/$REPOSITORY.git" ~/Sifter
fi
cd ~/Sifter
SHA=$(git rev-parse --short HEAD)

echo "== 3/7 Create the Google Cloud resources"
"$PWSH" ./infra/Setup-GoogleCloud.ps1 -ProjectId "$PROJECT" -GitHubRepository "$REPOSITORY" -Region "$REGION"

echo "== 4/7 Build and deploy the service (a few minutes)"
IMAGE="$REGION-docker.pkg.dev/$PROJECT/sifter/service:$SHA"
gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet >/dev/null
docker build -q -t "$IMAGE" .
docker push -q "$IMAGE"
gcloud run deploy sifter --region "$REGION" --image "$IMAGE" --no-allow-unauthenticated \
  --service-account "sifter-runtime@$PROJECT.iam.gserviceaccount.com" \
  --min-instances 0 --max-instances 2 --memory 512Mi --timeout 300 --quiet

echo "== 5/7 Settings file"
VERSIONS=$(gcloud secrets versions list sifter-config --filter 'state=ENABLED' --format 'value(name)')
if [ -n "$VERSIONS" ]; then
  echo "  Keeping the existing settings file."
else
  TOKEN=$(gcloud auth print-access-token)
  MODEL=""
  for m in gemini-3.5-flash gemini-3-flash gemini-3-flash-preview gemini-2.5-flash; do
    code=$(curl -s -o /tmp/sifter-model.json -w '%{http_code}' -X POST \
      -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
      "https://aiplatform.googleapis.com/v1/projects/$PROJECT/locations/global/publishers/google/models/$m:generateContent" \
      -d '{"contents":[{"role":"user","parts":[{"text":"Say OK"}]}]}') || code=000
    echo "  $m -> $code"
    if [ "$code" = 200 ]; then MODEL=$m; break; fi
  done
  if [ -z "$MODEL" ]; then
    echo "No Gemini model answered on Vertex AI. Last response:" >&2
    cat /tmp/sifter-model.json >&2 || true
    echo "Run this script again, or add the settings file by hand (docs/hosting-setup.md, step 5)." >&2
    exit 1
  fi
  printf '{"projectId":"%s","ai":{"provider":"gemini","model":"%s","location":"global"},"accounts":[{"address":"%s"}]}\n' \
    "$PROJECT" "$MODEL" "$MAILBOX" | gcloud secrets versions add sifter-config --data-file=- >/dev/null
  echo "  Added a settings file with model $MODEL."
fi

echo "== 6/7 Connect notifications and the daily job"
"$PWSH" ./infra/Setup-GoogleCloud.ps1 -ProjectId "$PROJECT" -GitHubRepository "$REPOSITORY" -Region "$REGION" -AfterDeploy

echo "== 7/7 Health check"
URL=$(gcloud run services describe sifter --region "$REGION" --format 'value(status.url)')
code=000
for attempt in 1 2 3 4 5; do
  code=$(curl -s -o /tmp/sifter-health.json -w '%{http_code}' \
    -H "Authorization: Bearer $(gcloud auth print-identity-token)" "$URL/health") || code=000
  [ "$code" = 200 ] && break
  sleep 10
done
cat /tmp/sifter-health.json 2>/dev/null || true
echo
if [ "$code" != 200 ]; then
  echo "The service did not answer /health (HTTP $code). Check Cloud Run -> sifter -> Logs." >&2
  exit 1
fi
CLIENT_ID=$(gcloud iam service-accounts describe "sifter-runtime@$PROJECT.iam.gserviceaccount.com" --format 'value(oauth2ClientId)')
echo "CLIENT ID for the Admin console: $CLIENT_ID"
echo "SIFTER DEPLOYED OK"
