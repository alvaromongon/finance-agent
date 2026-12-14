#!/usr/bin/env bash
# Example SessionStart hook: installs the Finance Agent engine at a pinned tag.
# Copy it to .claude/hooks/install-engine.sh in your data repository and register it as a
# SessionStart hook (docs/routine-runner.md). Change ENGINE_REF to upgrade the engine.
#
# A failing SessionStart hook does not stop the Claude Code session. So a failed install leaves no
# node_modules in ENGINE_DIR, and the routine prompts check for it before doing anything.
set -euo pipefail

ENGINE_REPOSITORY="${ENGINE_REPOSITORY:-https://github.com/alvaromongon/finance-agent.git}"
ENGINE_REF="${ENGINE_REF:-v0.3.0}"
ENGINE_DIR="${ENGINE_DIR:-$HOME/finance-agent-engine}"

# Whatever an earlier session installed must not pass for this one.
rm -rf "$ENGINE_DIR/node_modules"

status=0
git ls-remote --exit-code "$ENGINE_REPOSITORY" "refs/tags/$ENGINE_REF" >/dev/null || status=$?
if [ "$status" -eq 2 ]; then
  echo "install-engine: ENGINE_REF '$ENGINE_REF' is not a tag of $ENGINE_REPOSITORY. Set it to a release tag." >&2
  exit 1
elif [ "$status" -ne 0 ]; then
  echo "install-engine: cannot read $ENGINE_REPOSITORY" >&2
  exit "$status"
fi

if [ -d "$ENGINE_DIR/.git" ]; then
  git -C "$ENGINE_DIR" remote set-url origin "$ENGINE_REPOSITORY"
  git -C "$ENGINE_DIR" fetch --force --depth 1 origin "refs/tags/$ENGINE_REF:refs/tags/$ENGINE_REF"
  git -C "$ENGINE_DIR" checkout --force "refs/tags/$ENGINE_REF"
else
  git clone --depth 1 --branch "$ENGINE_REF" "$ENGINE_REPOSITORY" "$ENGINE_DIR"
fi

cd "$ENGINE_DIR"
node -e '
  const range = require("./package.json").engines.node;
  const minimum = /^>=(\d+)$/.exec(range)?.[1];
  if (minimum && Number(process.versions.node.split(".")[0]) >= Number(minimum)) process.exit(0);
  console.error(`install-engine: the engine needs Node ${range}; this environment has ${process.version}`);
  process.exit(1);
'
npm ci --no-audit --no-fund || {
  rm -rf node_modules
  echo "install-engine: npm ci failed" >&2
  exit 1
}
echo "Finance Agent engine $ENGINE_REF installed in $ENGINE_DIR"
