# Deploy to the RoozyLabs VPS

A push to `roozy-main` runs `.github/workflows/deploy-vps.yml`:

1. A GitHub runner builds the `production` stage of the `Dockerfile` and pushes
   `ghcr.io/roozylabs27/paperclip:<commit>` and `:roozy-main`.
2. A second job connects to the VPS over SSH with a key that can run one command only:
   `ssh-deploy-gate.sh` checks that the commit is on `origin/roozy-main`, checks it out in
   `/opt/ohh-i-see/paperclip`, and runs `deploy.sh`.
3. `deploy.sh` pulls the image, starts the `ohh-paperclip` container with `compose.yaml`, and waits up to five
   minutes for `http://127.0.0.1:3100/api/health`. If the check fails, the job fails and prints the container log.

The repository is public, so the workflow never runs on a self-hosted runner and pull requests never trigger it.

Pull requests into `roozy-main` run `.github/workflows/roozy-pr-check.yml` instead. It runs the Dockerfile deps-stage
check, the ACPX profile check and checks on the deploy scripts and `compose.yaml`, then builds the same image
without pushing it. It does not run the upstream CI suite.

The upstream workflows that also trigger on pull requests are disabled in this fork's Actions settings, because they
call `paperclipai/paperclip/.github/workflows/pr-trusted.yml@master` and fail against the fork's Dockerfile:
`pr.yml`, `docker-runner-check.yml`, `runner-windows.yml` and `commitperclip-review.yml`. The files stay in the
repository so upstream merges do not conflict.

## One-time setup

On the VPS, as `roozylabs`:

- `/opt/ohh-i-see/paperclip` is a clone of this repository that `git fetch` can update (read-only deploy key).
- `/opt/ohh-i-see/paperclip.env`, mode 600, holds at least `DATABASE_URL`. During the trial it also sets
  `PAPERCLIP_DEPLOYMENT_MODE=local_trusted` and `HEARTBEAT_SCHEDULER_ENABLED=false`.
- A copy of `ssh-deploy-gate.sh` at `/opt/ohh-i-see/deploy/ssh-deploy-gate.sh`, outside the clone, so a deploy cannot
  change its own gate.
- The public half of the deploy key in `~/.ssh/authorized_keys`, behind the gate:
  `command="/opt/ohh-i-see/deploy/ssh-deploy-gate.sh",restrict ssh-ed25519 AAAA... github-actions-paperclip`

In the repository settings (Secrets and variables, then Actions), four secrets:

| Secret | Value |
|---|---|
| `VPS_HOST` | VPS address |
| `VPS_USER` | `roozylabs` |
| `VPS_SSH_KEY` | private half of the deploy key |
| `VPS_KNOWN_HOSTS` | `ssh-keyscan -t ed25519,ecdsa <host>`, compared with the host key you already trust |

## Limits

- The container runs the image's Claude CLI with `~/.claude` mounted from the host. Agents that use it need a
  Claude login on the VPS first.
- Port 3100 must be free or held by `ohh-paperclip`. `deploy.sh` stops if another server answers there.
- The image build takes a long time on a GitHub runner (Rust runner, TypeScript, UI). The registry cache
  `:buildcache-vps` shortens later builds.
