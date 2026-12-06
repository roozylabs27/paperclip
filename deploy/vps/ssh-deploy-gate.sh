#!/usr/bin/env bash
# Forced command for the GitHub Actions deploy key on the RoozyLabs VPS. Install a copy outside the repository
# (/opt/ohh-i-see/deploy/ssh-deploy-gate.sh) so a deploy cannot rewrite its own gate, and reference it from
# authorized_keys:
#
#   command="/opt/ohh-i-see/deploy/ssh-deploy-gate.sh",restrict ssh-ed25519 AAAA... github-actions-paperclip
#
# The only accepted command is "deploy-paperclip <40-hex commit>", and the commit must be on origin/roozy-main.
set -euo pipefail

REPO_DIR=/opt/ohh-i-see/paperclip
BRANCH=roozy-main

if [[ "${SSH_ORIGINAL_COMMAND:-}" =~ ^deploy-paperclip\ ([0-9a-f]{40})$ ]]; then
  sha=${BASH_REMATCH[1]}
else
  echo "refused: only 'deploy-paperclip <commit>' is allowed" >&2
  exit 1
fi

git -C "$REPO_DIR" fetch --quiet origin "$BRANCH"
if ! git -C "$REPO_DIR" merge-base --is-ancestor "$sha" "origin/$BRANCH"; then
  echo "refused: $sha is not on origin/$BRANCH" >&2
  exit 1
fi
# The clone is a deploy copy: local edits are discarded, untracked files (node_modules) stay.
git -C "$REPO_DIR" checkout --quiet --force --detach "$sha"

# stdin (registry user and token) passes through to the deploy script.
exec "$REPO_DIR/deploy/vps/deploy.sh" "$sha"
