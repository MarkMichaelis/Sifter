#!/usr/bin/env bash
# Merges the pull request that the Sync Global Rules workflow opened, after CI
# passes on it. On a pull request that a workflow opened, GitHub runs the
# pull_request checks only after a person approves them, so this starts CI on the
# branch and waits for the result.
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

# A pull request left over from an earlier day can hold rules that were taken
# back since. The generated file is a header plus the deployed rules.
raw='Accept: application/vnd.github.raw+json'
deployed=$(gh api -H "$raw" "repos/IntelliTect-Samples/IntelliSDLC.ai/contents/GLOBAL-INSTRUCTIONS.md?ref=deployed")
proposed=$(gh api -H "$raw" "repos/$repo/contents/$file?ref=$sha")
if [ -z "$deployed" ] || [[ "$proposed" != *"$deployed" ]]; then
  echo "::warning::Pull request $number does not hold the rules deployed now. It stays open."
  exit 0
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
