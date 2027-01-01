#!/bin/bash
# Releases one image to Sifter's Cloud Run services: the worker, and then the public ones (for
# signing in, and for MCP), when the setup script made them. For each, it deploys the image, checks it, and gives
# traffic back to the earlier revision when a step fails. deploy.yml runs it after CI passed on
# the commit.
#   COMMIT      the commit the image was built from
#   IMAGE       the image, tagged with its commit
#   REGION      the Cloud Run region
#   RUNTIME_SA  the service account the worker runs as
# It runs in a clone with the full history. gcloud is signed in and has its project set.
set -euo pipefail
: "${COMMIT:?}" "${IMAGE:?}" "${REGION:?}" "${RUNTIME_SA:?}"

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
  if [ "$SERVICE" != sifter ]; then
    # The setup script set everything else of a public service, and a deploy keeps it.
    gcloud run deploy "$SERVICE" --region="$REGION" --image="$IMAGE" \
      --update-labels="managed-by=github-actions,commit-sha=$COMMIT" --quiet
    return
  fi
  gcloud run deploy "$SERVICE" --region="$REGION" --image="$IMAGE" \
    --service-account="$RUNTIME_SA" \
    --min-instances=0 --max-instances=2 --memory=512Mi --timeout=300 \
    --startup-probe=httpGet.path=/health,httpGet.port=8080,periodSeconds=1,timeoutSeconds=1,failureThreshold=240 \
    --update-labels="managed-by=github-actions,commit-sha=$COMMIT" --quiet
}

# A roll-back pins traffic to a revision, so each release points it at the newest one again.
promote() { gcloud run services update-traffic "$SERVICE" --region="$REGION" --to-latest --quiet; }

# The revision just made has all the traffic, which Cloud Run gives only to a ready one.
check() {
  local now created
  now=$(describe) || return 1
  created=$(jq -r .status.latestCreatedRevisionName <<<"$now")
  echo "Newest revision: $created. Traffic: $(traffic_of "$now")."
  [ "$(traffic_of "$now")" = "$created=100" ]
}

# Gives traffic back to what served before, unless it never moved.
restore() {
  local now
  if [ -z "$before" ]; then
    echo "::error::The first release of $SERVICE failed, and there is no earlier revision to go back to."
  elif now=$(describe) && [ "$(traffic_of "$now")" = "$before" ]; then
    echo "::error::The release of $SERVICE failed. The earlier revision still serves ($before)."
  elif gcloud run services update-traffic "$SERVICE" --region="$REGION" --to-revisions="$before" --quiet; then
    echo "::error::The release of $SERVICE failed. The earlier revision serves again ($before), and keeps the traffic until the next release that succeeds."
  else
    echo "::error::The release of $SERVICE failed, and the script could not give traffic back to $before. Check the service now."
  fi
}

unreadable() {
  echo "::error::Couldn't read what $SERVICE serves now, so it keeps its version."
  exit 1
}

release() {
  local found service
  SERVICE=$1
  before=""
  # A failure to read must stop the script instead of looking like "no service yet".
  found=$(gcloud run services list --region="$REGION" --filter="metadata.name=$SERVICE" --format='value(metadata.name)' --quiet) || unreadable
  if [ -n "$found" ]; then
    service=$(describe) || unreadable
    before=$(traffic_of "$service")
    if serves_newer_commit "$service"; then
      echo "::notice::A newer commit already serves $SERVICE ($before), so $COMMIT isn't deployed."
      return
    fi
  elif [ "$SERVICE" != sifter ]; then
    echo "There is no $SERVICE service, so what it offers is off."
    return
  fi
  echo "$SERVICE serves before the release: ${before:-nothing}"

  if deploy && promote && check; then
    echo "Released $COMMIT to $SERVICE."
  else
    restore
    exit 1
  fi
}

# The worker first: when one fails, those after it keep their version too.
release sifter
release sifter-connect
release sifter-mcp
