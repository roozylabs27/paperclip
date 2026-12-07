# Deploy to the RoozyLabs VPS

A push to `roozy-main` runs `.github/workflows/deploy-vps.yml`:

1. A GitHub runner builds the `vps` stage (`production` plus the video tools for the Scene Builder agent) of the `Dockerfile` and pushes
   `ghcr.io/roozylabs27/paperclip:<commit>` and `:roozy-main`.
2. A second job connects to the VPS over SSH with a key that can run one command only:
   `ssh-deploy-gate.sh` checks that the commit is on `origin/roozy-main`, checks it out in
   `/opt/ohh-i-see/paperclip`, and runs `deploy.sh`.
3. `deploy.sh` pulls the image, starts the `ohh-paperclip` container with `compose.yaml`, and waits up to five
   minutes for `http://127.0.0.1:3100/api/health`. If the check fails, the job fails and prints the container log.

## Network and access

- The board is at `https://space.roozylabs.com`. Cloudflare Access stands in front of it, then the shared Caddy
  gateway (`caddy_gateway` on the `proxy_net` network) proxies to `ohh-paperclip:3100`.
- Paperclip runs in `authenticated` mode with `public` exposure: every board user signs in, and
  `PAPERCLIP_PUBLIC_URL` is the domain above. In this mode local stdio MCP connections are refused unless
  `PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST` is set.
- `ohh-internal` holds the database (`ohh-paperclip-db`) and the production worker, which calls
  `http://ohh-paperclip:3100`. `deploy.sh` creates the network and connects the database to it.
- Docker publishes port 3100 on `127.0.0.1` only, for the health check and SSH tunnels.
- OpenClaw is not on the VPS yet. When it moves, Paperclip reaches it from the container network, not from the host
  loopback.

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
- `/opt/ohh-i-see/paperclip.env`, mode 600, holds `DATABASE_URL` with the host `ohh-paperclip-db:5432` (`deploy.sh`
  refuses any other host) and `PAPERCLIP_AGENT_JWT_SECRET`, which also signs board sessions. During the trial it
  sets `HEARTBEAT_SCHEDULER_ENABLED=false`. After the first board user has claimed the board, add
  `PAPERCLIP_AUTH_DISABLE_SIGN_UP=true`. The deployment mode and public URL come from `compose.yaml`.
- The `proxy_net` network of the shared Caddy gateway, with a site block for the domain:
  `space.roozylabs.com { reverse_proxy ohh-paperclip:3100 }`.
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

- The container runs the image's Claude CLI with the host `~/.claude` and `~/.claude.json` mounted at `/paperclip`,
  the home the server process gets from gosu. Agents that use it need a Claude login on the VPS first, and
  `~/.claude.json` must exist before the container starts, or Docker creates a directory in its place.
- Agents and their connected-tool MCP gateway reach the API at `PAPERCLIP_API_URL` (`http://127.0.0.1:3100`, inside
  the container). Cloudflare Access sits in front of the public URL, so it cannot serve server-to-server calls.
- Port 3100 must be free or held by `ohh-paperclip`. `deploy.sh` stops if another server answers there.
- The first start in `authenticated` mode prints a one-time `/board-claim/<token>?code=<code>` URL in the container
  log. Sign up on the domain, then open that URL to become the board admin.
- The image build takes a long time on a GitHub runner (Rust runner, TypeScript, UI). The registry cache
  `:buildcache-vps` shortens later builds.
