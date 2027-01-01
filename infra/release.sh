#!/bin/bash
# Releases one image to Cloud Run, checks it, and gives traffic back to the earlier
# revision when a step fails. deploy.yml runs it after CI passed on the commit.
#   COMMIT      the commit the image was built from
#   IMAGE       the image, tagged with its commit
#   REGION      the Cloud Run region
#   RUNTIME_SA  the service account the service runs as
# It runs in a clone with the full history. gcloud is signed in and has its project set.
set -euo pipefail
: "${COMMIT:?}" "${IMAGE:?}" "${REGION:?}" "${RUNTIME_SA:?}"
SERVICE=sifter

describe() { gcloud run services describe "$SERVICE" --region="$REGION" --format=json --quiet; }

# Which revisions have traffic, in the form that --to-revisions takes: "name=100".
traffic_of() {
  jq -r '[.status.traffic[]? | select((.percent // 0) > 0) | "\(.revisionName)=\(.percent)"] | join(",")' <<<"$1"
}

# True when the image that serves now was built from a later commit than this one.
serves_newer_commit() {
  local revision image deployed
  revision=$(jq -r '[.status.traffic[]? | select((.percent // 0) > 0)] | max_by(.percent).revisionName // empty' <<<"$1")
  [ -n "$revision" ] || return 1
  image=$(gcloud run revisions describe "$revision" --region="$REGION" --format='value(spec.containers[0].image)' --quiet) || exit 1
  deployed=$(git rev-parse --quiet --verify "${image##*:}^{commit}") || return 1
  [ "$deployed" != "$COMMIT" ] && git merge-base --is-ancestor "$COMMIT" "$deployed"
}

# Cloud Run starts the new revision and asks it for /health (the startup probe). The command
# fails, and the revision gets no traffic, unless it answers. Cloud Run asks from inside, so
# the service stays private and the deploy account needs no right to call it. The probe also runs
# at each cold start, so it asks every second.
deploy() {
  gcloud run deploy "$SERVICE" --region="$REGION" --image="$IMAGE" \
    --service-account="$RUNTIME_SA" \
    --min-instances=0 --max-instances=2 --memory=512Mi --timeout=300 \
    --startup-probe=httpGet.path=/health,httpGet.port=8080,periodSeconds=1,timeoutSeconds=1,failureThreshold=240 \
    --update-labels="managed-by=github-actions,commit-sha=$COMMIT" --quiet
}

# A roll-back pins traffic to a revision, so each release points it at the newest one again.
promote() { gcloud run services update-traffic "$SERVICE" --region="$REGION" --to-latest --quiet; }

# The revision just made is ready and has all the traffic.
check() {
  local now created ready
  now=$(describe) || return 1
  created=$(jq -r .status.latestCreatedRevisionName <<<"$now")
  ready=$(jq -r .status.latestReadyRevisionName <<<"$now")
  echo "Newest revision: $created. Newest ready revision: $ready. Traffic: $(traffic_of "$now")."
  [ "$created" = "$ready" ] && [ "$(traffic_of "$now")" = "$created=100" ]
}

# Gives traffic back to what served before, unless it never moved.
restore() {
  local now
  if [ -z "$before" ]; then
    echo "::error::The first release failed, and there is no earlier revision to go back to."
  elif now=$(describe) && [ "$(traffic_of "$now")" = "$before" ]; then
    echo "::error::The release failed. The earlier revision still serves ($before)."
  elif gcloud run services update-traffic "$SERVICE" --region="$REGION" --to-revisions="$before" --quiet; then
    echo "::error::The release failed. The earlier revision serves again ($before)."
  else
    echo "::error::The release failed, and the script could not give traffic back to $before. Check the service now."
  fi
}

before=""
# On its own line, so a failure to read stops the script instead of looking like "no service yet".
found=$(gcloud run services list --region="$REGION" --filter="metadata.name=$SERVICE" --format='value(metadata.name)' --quiet)
if [ -n "$found" ]; then
  service=$(describe)
  before=$(traffic_of "$service")
  if serves_newer_commit "$service"; then
    echo "::notice::A newer commit already serves ($before), so $COMMIT isn't deployed."
    exit 0
  fi
fi
echo "Serving before the release: ${before:-nothing}"

if deploy && promote && check; then
  echo "Released $COMMIT."
else
  restore
  exit 1
fi
