# Server Architecture

This folder contains the dockerized services installed onto a server.

The main architectural idea is:

- keep one small, easy-to-boot HTTP surface for installation and operational checks
- keep long-running chain watchers and worker processes out of that edge layer
- avoid exploding the stack into many tiny services

Today, `router` is that bootable edge service. `bot` is the main long-running worker daemon.

## Current Runtime Topology

The stack currently consists of:

- `nginx`
- `router`
- `bot`
- `argon-miner`
- `bitcoin-node`
- `bitcoin-data` as an optional helper image

At a high level:

- `nginx` is the HTTPS gateway into the stack
- `router` is the first HTTP surface we can depend on during startup
- `bot` is the always-on background process
- `argon-miner` and `bitcoin-node` are the local chain services

## Why Router Exists

The router is not just an application API. It is also the operational entrypoint for the server.

That matters because the installer needs something simple it can talk to while the rest of the stack is still booting or syncing. The router is a good fit for that because it:

- boots quickly
- exposes basic HTTP endpoints
- can report on the state of internal services
- acts as the authenticated policy layer for the nginx gateway

Because of that, using the router for policy and narrow HTTP entrypoints makes sense.

## Why Bot Exists

The bot is already more than a bidding process. It is the main long-running daemon in the stack.

Today it already owns:

- mining block sync
- mining history
- block watching
- the websocket/http API used by the app
- bidding execution
- persistent worker state under `/data`

So conceptually, the bot is the right home for stateful background services that:

- poll chain state
- watch blocks continuously
- maintain queues
- reconcile submitted transactions
- recover in-progress work after restart

## Current Responsibilities

### Router

Current router responsibilities:

- provide a stable bootstrap HTTP surface
- expose basic Argon and Bitcoin status over HTTP
- support installer and service readiness checks
- hold lightweight server-side application state
- serve invite/bootstrap style flows
- own treasury invite and bitcoin lock coupon records

### Bot

Current bot responsibilities:

- run the mining sync pipeline
- persist mining worker state
- expose bot state/history/bids over its service API
- run the autobidder
- own long-running worker-style runtime behavior
- own delegated bitcoin lock relay execution and recovery

Important nuance:

- the bot is always deployed and started in docker
- today it still assumes bidding rules exist at startup, so it is not yet a perfectly clean dormant multi-service daemon

## Intended Direction

The architecture we want is not "one new service per feature." It is:

- `router` as the bootable edge and policy layer behind nginx
- `bot` as the internal daemon that hosts long-running worker services

That means the likely future shape is:

### Router as operational edge/policy

Router should be the place for:

- bootstrap and health endpoints
- stable external HTTP entrypoints
- authenticated routing
- lightweight policy decisions
- user, invite, and permission ownership
- treasury invite and bitcoin lock coupon ownership
- proxying requests to internal worker services

### Bot as multi-service worker daemon

Bot should grow from "mining bot" into "server worker daemon."

That means it can reasonably host multiple internal worker-style services, for example:

- mining services
- transaction relay services
- chain polling and reconciliation services
- other long-running operational jobs

The important rule is that these are daemon-like responsibilities, not public edge responsibilities.

## What Belongs Where

As a rule of thumb:

### Put it on `router` if it is mostly:

- easy-to-boot HTTP
- installation/readiness/status reporting
- authentication or authorization
- request validation or policy enforcement
- light persistence around users, access, or configuration
- treasury invite or coupon lifecycle state
- proxying to an internal service

### Put it on `bot` if it is mostly:

- a long-running watcher
- queue management
- retry/recovery logic
- transaction reconciliation
- chain polling
- stateful background execution
- work that should survive process restart and resume safely
- delegated transaction execution after router-side policy checks

## Persistence Direction

We likely want two different persistence styles in this stack.

### Router persistence

Router is a good home for lighter application state, such as:

- profiles
- invites
- bitcoin lock coupons
- access and permission state
- lightweight router auth and session records

### Bot persistence

The installer moves bidding rules into `config/bidding/biddingRules.json`. Only that directory is writable in the bot container; key files and the image remain read-only. The original `config/biddingRules.json` path becomes a relative symlink so existing desktop uploads and downloads continue to reach the same rules. The directory mount allows the bot API to replace rules atomically.

Bot already persists worker state under `/data`.

For more execution-oriented services, a relational store in the bot is likely a better fit than ad hoc JSON files. Worker domains that have:

- queues
- reservations
- retries
- in-flight job recovery
- transaction lifecycle state

will likely want sqlite in the bot data directory.

This does not mean all state should move into bot. It means worker state should live where the worker runs.

## Startup Model

The current and intended startup ladder is:

1. installer uploads config and server files
2. `router` becomes reachable first
3. `router` provides basic readiness and sync visibility
4. chain services come up and sync
5. `bot` starts and attaches to those services
6. router can proxy or report on internal worker state once bot is ready

This ordering is important and should be preserved.

## Treasury Coupon Boundary

For treasury flows, the split is:

- `router` owns treasury users, invites, permissions, and bitcoin lock coupon records
- `router` decides whether a coupon or invite can be used
- `bot` is the better home for any long-running bitcoin lock relay worker behavior

That means the coupon itself belongs with the invite and access model on `router`, while any queued or reconciled delegated transaction execution belongs with `bot`.

This keeps the user and permission source of truth in one place and avoids splitting coupon lifecycle ownership across services.

## Gateway Routing

This section describes the server bundle wiring.

Public host ports:

- `nginx` publishes `${GATEWAY_PORT:-443}:443` as the public HTTPS gateway
- `argon-miner` publishes only `${ARGON_P2P_PORT}:${ARGON_P2P_PORT}`
- `bitcoin-node` publishes only `${BITCOIN_P2P_PORT}:${BITCOIN_P2P_PORT}`

Internal Docker-network endpoints:

- `router` listens as `router:8080`
- `bot` listens as `bot:8080`
- `argon-miner` unsafe RPC listens as `argon-miner:9944`
- `argon-miner` safe RPC listens as `argon-miner:9945`
- Bitcoin RPC stays internal to the Docker network

nginx routes:

- `/auth/*` and `/` proxy to `router:8080`
- `/bot/*` requires `/auth/verify/bot`, then proxies websocket traffic to `bot:8080`
- `/substrate/*` requires `/auth/verify/substrate`, then proxies safe websocket traffic to `argon-miner:9945`

The bot uses `LOCAL_RPC_URL=ws://argon-miner:9944` because mining key registration still needs unsafe RPC methods such
as `author.insertKey` and `author.hasKey`. App traffic uses the nginx-routed safe RPC endpoint instead.

Certificate material is prepared before nginx starts and copied into `gateway/nginx-certs`, which compose mounts at
`/etc/nginx/certs`. Local development uses `yarn dev:gateway-certs` to generate the localhost certificate into that
folder. Production certificate provisioning keeps Certbot's account and renewal state in `gateway/letsencrypt` and
writes `fullchain.pem` and `privkey.pem` for nginx to serve.

When a script needs the router's host-local port, it should ask Docker for the selected mapping:

```sh
docker compose port router 8080
```

Leaving `ROUTER_PORT` unset, or setting it to `0`, lets Docker choose a free loopback port for local development and CI.
Set `ROUTER_PORT` only when local diagnostics need a stable host-local router port.

## Miner Container Permissions

The miner keeps the existing Compose UID/GID setting. The current installer leaves UID/GID unset, which selects root. All default Linux capabilities are dropped except `DAC_OVERRIDE`, which allows existing root installations to execute the image's owner/group-executable node binary and access host-owned data. File ownership stays unchanged.

The image filesystem is read-only, `/data` remains writable for the chain database, keystore, and P2P key, and `/tmp` provides temporary writable storage. No-new-privileges and [Docker's default seccomp profile](https://docs.docker.com/engine/security/seccomp/) remain enabled. Moving existing installations to a dedicated non-root user requires a separate permissions migration.

## Container Image Pins

Dockerfile base images, including the local VM in `local-machine/`, use immutable `tag@sha256:...` references. The digest pins the image content; the tag records the intended version. Pins use the multi-platform image index so Docker can select the host's architecture.

To refresh a base image pin, resolve its tag and update every Dockerfile that uses it:

```sh
docker buildx imagetools inspect node:24.22.1-slim --format '{{.Manifest.Digest}}'
```

Mainnet and testnet select a digest-pinned Argon miner through `ARGON_IMAGE` in their server environment files. `ARGON_VERSION` remains the readable version used by installer messages and qualification tools. `yarn mainchain:pin <release-tag>` resolves and updates both values together; this requires Docker Buildx and registry access, but does not require a running Docker daemon. Development environments continue selecting their local or commit-tagged miner images through `ARGON_VERSION`.

Bitcoin bootstrap snapshot images intentionally use `latest` so first installs receive the newest CI-generated snapshot. Their Dockerfile base is pinned independently. Locally built service images use the bundled source and pinned bases; a Compose image override would not pin those bases.

## Container Vulnerability Checks

The `Docker Security` workflow scans Linux AMD64 runtime images on release-branch pushes (`v[0-9]+.*`, matching release qualification), every Monday, and on manual dispatch. It builds router, bot, Bitcoin, nginx, Certbot, indexer, and Discord verifier images from the checkout, and scans the miner images pinned in both server network environment files. Indexer builds include its software bundle without regenerating chain-data seeds. Snapshot checks scan the pinned Debian base, since snapshot payloads are chain data rather than installed software. The local development VM and other architectures are outside this workflow.

Grype runs from an immutable image digest as a non-root user, without a Docker socket, with only the image archive mounted read-only. Each scan downloads a current vulnerability database. Fixable High or Critical vulnerabilities fail the check; fixable findings appear in the job summary and JSON artifacts, including when the scan fails. Summaries also show the image identity and default `USER`; Compose user overrides and privilege drops require runtime review. Scanner errors also fail the check. Unfixed vulnerabilities are excluded from this gate.

When a check fails, update the affected base-image digest, installed package, or application dependency and rerun it. Bundled JavaScript dependency coverage still relies on the existing dependency-review workflow; an image scan cannot reliably identify every dependency after bundling. These checks find known package vulnerabilities and do not validate container permissions or replace runtime tests.

To update the scanner, verify the intended `anchore/grype` release and replace both the version and digest in `.github/workflows/docker-security.yml`. Keep the digest pinned; update workflow action references with `gh actions-lock`.

## Fresh Server Notes

Typical local/manual flow:

```sh
# Install docker (modify as needed, e.g. sudo)
curl -fsSL get.docker.com | bash
usermod -aG docker $USER

# Optionally pre-seed bitcoin state
docker compose run --remove-orphans --pull=always bitcoin-data

# Start the stack
docker compose up -d

# Or choose a specific network env
docker compose --env-file=.env.testnet up -d

# Inspect progress
docker compose logs -f
docker compose logs -f router
docker compose logs -f bitcoin-node
docker compose logs -f argon-miner
docker compose logs -f bot

# Stop the stack
docker compose down
```

## Temporary production rollback

Before testing the SQLite backend on an existing JSON-based production server, close the desktop apps and wait for any installer to finish. Install both `scripts/server_backup.sh` and `scripts/server_rollback.sh` on the existing server first; this does not require upgrading its backend.

Run preparation and restore through the same SSH account. `sudo` uses that account's connection manifest while leaving root's separate manifest unchanged.

The original host needs the SQLite command-line tool for database snapshots. If it is not installed, install it before preparation:

```bash
sudo -n apt-get update
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y sqlite3
```

From the installed `server` directory:

```bash
sudo -n bash scripts/server_rollback.sh prepare
```

Preparation stops the bot, backs up its saved files, and restarts it if it was running. It uses `server_backup.sh create --cold`, which confirms the bot is stopped without requiring a clean shutdown or storage-completion log. Changes still in memory when the bot stops are not included. Ordinary application backups retain their shutdown checks.

It saves the application data, server/configuration files, certificates, installer logs/status and connection manifest in a private `backups/rollback-*` directory. Bitcoin and Argon chain databases remain in place. Keep the printed snapshot path; the files include private configuration and keys.

To return to that production version, close the test desktop, stop or wait for its installer, and run the script from the saved snapshot:

```bash
sudo -n bash /path/to/rollback-XXXXXXXX/server/scripts/server_rollback.sh restore /path/to/rollback-XXXXXXXX
```

Restore validates and stages the saved files, rebuilds the saved application source and checks the Argon image before stopping services. It then restores the original router database location and installer state, disables the test's maintenance timer, and recreates the originally running services. It waits for container health and bot readiness. Source builds may need registry/package access; a build failure leaves the running server untouched.

The original snapshot remains available for retry. Replaced test files are retained separately under `backups/after-test-*`. This restores application source/configuration/data, not identical image bytes or OS packages. It is intended for this test with unchanged Bitcoin/Argon node versions; the chain databases are neither copied nor rewound.
