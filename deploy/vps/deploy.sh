#!/usr/bin/env bash
# Pulls ghcr.io/roozylabs27/paperclip:<commit> and (re)starts the ohh-paperclip container, then waits for
# /api/health. Run by ssh-deploy-gate.sh with two lines on stdin: the registry user and a token that can read the
# package. The login lives in a temporary DOCKER_CONFIG that is removed on exit.
set -euo pipefail

sha=${1:?usage: deploy.sh <commit>}
image="ghcr.io/roozylabs27/paperclip:$sha"
compose_file="$(cd "$(dirname "$0")" && pwd)/compose.yaml"
env_file=/opt/ohh-i-see/paperclip.env
health_url=http://127.0.0.1:3100/api/health
health_wait_seconds=300

[ -f "$env_file" ] || { echo "missing $env_file (see deploy/vps/README.md)" >&2; exit 1; }

read -r registry_user
read -r registry_token
DOCKER_CONFIG=$(mktemp -d)
export DOCKER_CONFIG
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
printf '%s' "$registry_token" | docker login ghcr.io -u "$registry_user" --password-stdin >/dev/null
docker pull --quiet "$image"
docker logout ghcr.io >/dev/null 2>&1 || true

# Something else on port 3100 (the manual test server, say) would make the new container fail to bind.
if curl -fsS -o /dev/null "$health_url" 2>/dev/null \
  && [ -z "$(docker ps --quiet --filter name=^ohh-paperclip$)" ]; then
  echo "port 3100 is answering but not from the ohh-paperclip container; stop that server first" >&2
  exit 1
fi

export PAPERCLIP_IMAGE="$image" HOST_HOME="$HOME" HOST_UID="$(id -u)" HOST_GID="$(id -g)"
mkdir -p "$HOME/.claude" /opt/ohh-i-see/skills
docker compose -f "$compose_file" up -d

for ((waited = 0; waited < health_wait_seconds; waited += 5)); do
  if curl -fsS -o /dev/null "$health_url" 2>/dev/null; then
    echo "deployed $image (healthy after ${waited}s)"
    docker image prune --force >/dev/null
    exit 0
  fi
  sleep 5
done

echo "ohh-paperclip did not answer $health_url within ${health_wait_seconds}s; last log lines:" >&2
docker logs --tail 80 ohh-paperclip >&2 || true
exit 1
