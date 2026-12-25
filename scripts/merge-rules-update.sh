#!/usr/bin/env bash
# Merges the pull request that the Sync Global Rules workflow opened, after CI
# passes on it. GitHub starts no pull_request checks for a pull request that a
# workflow opened, so this starts CI on the branch and waits for the result.
#
# Needs GITHUB_REPOSITORY and a GH_TOKEN with contents, pull-requests and
# actions write access. POLL_SECONDS and MAX_POLLS shorten the wait in tests.
set -euo pipefail

repo=$GITHUB_REPOSITORY
branch=chore/sync-global-rules
file=.claude/rules/intellisdlc-global.md

pr=$(gh api "repos/$repo/pulls?state=open&base=main&head=${repo%%/*}:$branch" --jq '.[0] | select(.) | "\(.number) \(.head.sha)"')
if [ -z "$pr" ]; then
  echo "No open rules update."
  exit 0
fi
read -r number sha <<<"$pr"

# Nobody reviews this pull request, so it may change the generated file only.
changed=$(gh api "repos/$repo/pulls/$number/files" --jq '.[].filename')
if [ "$changed" != "$file" ]; then
  echo "::error::Pull request $number changes more than $file. Review it by hand."
  exit 1
fi

runs="repos/$repo/actions/workflows/ci.yml/runs?event=workflow_dispatch&head_sha=$sha"
before=$(gh api "$runs" --jq '[.workflow_runs[].id] | max // 0')
gh api -X POST "repos/$repo/actions/workflows/ci.yml/dispatches" -f ref="$branch"

result=
for _ in $(seq "${MAX_POLLS:-80}"); do
  sleep "${POLL_SECONDS:-15}"
  result=$(gh api "$runs" --jq "[.workflow_runs[] | select(.id > $before)] | max_by(.id) | select(.status == \"completed\") | .conclusion")
  [ -z "$result" ] || break
done
if [ "$result" != success ]; then
  echo "::error::CI on pull request $number ended with '${result:-no result in time}'. It stays open."
  exit 1
fi

# `sha` makes GitHub refuse the merge if the branch moved after CI ran.
gh api -X PUT "repos/$repo/pulls/$number/merge" -f merge_method=rebase -f sha="$sha" --jq .message
