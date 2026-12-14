#!/usr/bin/env bash
# Example: switches your data repository between API mode and handoff mode, so only one of them runs
# (docs/routine-runner.md, "Switching modes"). Copy it to your data repository; it needs the GitHub CLI (gh),
# signed in. The routines in claude.ai are not touched: pause or resume them by hand.
#
# Usage: [REPO=owner/name] switch-mode.sh api|handoff   (REPO defaults to the current repository)
set -euo pipefail

api="heartbeat-eu.yml heartbeat-us.yml monday-briefing.yml screening.yml"
handoff="heartbeat-eu-handoff.yml heartbeat-us-handoff.yml email-relay.yml"
both="inbox.yml"

case "${1:-}" in
  api) off="$handoff" on="$api $both" reminder="Pause the routines in claude.ai." ;;
  handoff) off="$api" on="$handoff $both" reminder="Resume the routines in claude.ai." ;;
  *)
    echo "usage: [REPO=owner/name] $0 api|handoff" >&2
    exit 2
    ;;
esac

repo="${REPO:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
# One "<file> <state>" line per workflow of the repository.
installed="$(gh workflow list --repo "$repo" --all --limit 200 --json path,state \
  --jq '.[] | "\(.path | split("/") | last) \(.state)"')"

# switch enable|disable <file>: only if the workflow is installed and not already that way.
switch() {
  local state
  state="$(awk -v file="$2" '$1 == file { print $2 }' <<<"$installed")"
  if [ -z "$state" ]; then
    echo "$2: not installed, skipped"
  elif { [ "$1" = enable ] && [ "$state" != active ]; } || { [ "$1" = disable ] && [ "$state" = active ]; }; then
    gh workflow "$1" "$2" --repo "$repo"
    echo "$2: ${1}d"
  fi
}

# Disable first, so the two modes are never enabled at once.
for file in $off; do switch disable "$file"; done
for file in $on; do switch enable "$file"; done
echo "$reminder"
