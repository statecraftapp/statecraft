# Deploy a team server

Run a shared Statecraft server on **Railway**, **Render**, **Fly.io**, or any
Linux host with **Docker Compose**.

The first person to sign up becomes the server admin. After that, people need an
email invite or a join link to create an account. To let your whole company sign
up without one, set `SIGN_UP_EMAILS` (for example `@yourcompany.com`). To
connect the command line, run `statecraft login --server <editor URL>`.

[`../.env.example`](../.env.example) lists every setting, including email,
sign-in with GitHub, Google or GitLab, and the GitHub App.

## Platforms

### Railway (one click, no custom domain)

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/statecraft)

Provisions the `statecraft` server (with a persistent `/data` volume) and the
isolated `canvas` origin (`canvas-proxy/`) on two `*.up.railway.app` HTTPS
domains. For manual or custom-domain setups, see
[`railway/README.md`](railway/README.md).

### Render (one click + custom domain)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/statecraftapp/statecraft)

[`../render.yaml`](../render.yaml) provisions the prebuilt container and a
persistent `/data` disk; enter `STATECRAFT_DOMAIN` during setup, then attach
`editor.<your domain>` and `canvas.<your domain>` under **Settings -> Custom
Domains** in Render.

### Fly.io (no custom domain)

[`../fly.toml`](../fly.toml) runs one Machine with a persistent `/data` volume
and exposes the editor on `https://<app>.fly.dev` and the sandboxed canvas on
`https://<app>.fly.dev:8443`. Port `8443` needs a dedicated IPv4 address on Fly.
Some company networks block port `8443`, so people on them cannot see the
canvas. Add a custom domain if that happens.

```sh
fly launch --from https://github.com/statecraftapp/statecraft --ha=false
fly ips allocate-v4 --yes
# Optional: let anyone at your company sign up without an invite
fly secrets set SIGN_UP_EMAILS=@yourcompany.com
```

### Docker Compose (your own server and domain)

1. Point 2 DNS names at the server: `editor` and `canvas` (for example
   `editor.statecraft.yourcompany.com` and `canvas.statecraft.yourcompany.com`).
   No wildcard DNS record is needed.
2. Download the repository with
   `git clone https://github.com/statecraftapp/statecraft && cd statecraft`.
3. Copy the settings file with `cp .env.example .env`.
4. Set `STATECRAFT_DOMAIN` in `.env`.
5. Run `docker compose up -d`.
6. Run `docker compose logs statecraft` and look for lines that start with
   `Setup check:`. Each one names a setting to fix.
7. Open `https://editor.<your domain>` and create an account. The first account
   is the server admin.

If something else already handles HTTPS on your server, remove the `caddy`
service from `docker-compose.yml` (`Caddyfile` is in this folder). Then send
both names to port `8080` of the `statecraft` container. The container must be
able to open its own editor address, because sign-in depends on it.

## Private git servers and GitHub App

A team server can import from git servers inside your network, over https or
http and on any port. Settings for your own git servers:

- `GITLAB_URL`: the GitLab that GitLab sign-in uses, if it is not `gitlab.com`.
- `GITHUB_URL` and `GITHUB_API_URL`: your GitHub Enterprise Server.
- `STATECRAFT_BLOCK_PRIVATE_HOSTS=true`: stop imports from reaching private
  addresses.

On a team server, a GitHub App installation serves everyone on the server, not
only the person who installed it. Each token it gives is limited to one
repository.

## Usage limits

A team server limits what each person can use. Settings for the limits:

- `STATECRAFT_IMAGE_UPLOADS_PER_HOUR` and `STATECRAFT_IMAGE_UPLOADS_PER_DAY`:
  images each person can add to the canvas. The defaults are `60` and `300`.
- `STATECRAFT_COMMENT_NOTIFICATIONS_PER_HOUR` and
  `STATECRAFT_COMMENT_NOTIFICATIONS_PER_DAY`: comments that send notifications.
  The defaults are `60` and `300`.
- `STATECRAFT_BUNDLE_JS_MAX_MB`, `STATECRAFT_BUNDLE_CSS_MAX_MB` and
  `STATECRAFT_BUNDLE_TOTAL_MAX_MB`: the largest design system bundle. The
  defaults are `30`, `16` and `40`.

The desktop app on its own has none of these limits.

## Trace from a web address

Trace can copy a page from its web address or from pasted HTML. Copying from a
web address needs Chromium. The released image does not include it, so on a team
server Trace says Chromium is missing, and pasting HTML still works.

To include Chromium, build the image from the `Dockerfile` in the repository
root with the `WITH_CHROMIUM` build argument:

```sh
docker build --build-arg WITH_CHROMIUM=1 -t statecraft-with-chromium .
```

Then run that image in place of `ghcr.io/statecraftapp/statecraft`. With Docker
Compose, change the `statecraft` service's `image:` to the `build:` block below,
then run `docker compose build statecraft` and `docker compose up -d`:

```yaml
build:
  context: .
  args:
    WITH_CHROMIUM: "1"
```

In Local mode, Trace uses the Google Chrome installed on the Mac.

## Check a running server

- The first account on the server opens **Server setup** (`/server`) after it
  signs in. Server admins also find it in the workspace menu. It shows which
  settings are set up, with the URLs to paste into GitHub, Google, GitLab and
  Figma. Add more admins with `ADMIN_EMAILS`.
- The server logs a `Setup check:` line for each problem it finds when it
  starts. Examples are a missing setting, an email server it cannot reach, or an
  address that does not point at it.
- `/healthz` answers `ok` while the server accepts requests. Platforms use it to
  restart a stuck server.
- `/healthz?deep=1` also checks the database, the worker that runs imports, and
  the folder relay. It answers `503` and names the part that is down.

## Back up and upgrade

Everything is in the `/data` volume: the database, uploaded files and
`secrets.json`. Back them up together. Without `secrets.json`, the server cannot
read the tokens it has stored.

To back up with Docker Compose:

```sh
docker compose stop statecraft
docker compose cp statecraft:/data ./statecraft-backup-$(date +%F)
docker compose start statecraft
```

On Railway, Render and Fly, use the platform's volume snapshots.

The deploy files use the `ghcr.io/statecraftapp/statecraft:2` image, which moves
to each 2.x release. To upgrade, back up, then pull the new image and restart
(`docker compose pull && docker compose up -d`). The server updates its database
on start.

Version 2.0 uses a new database. A server's 1.x data does not carry over to 2.x:
a 1.x server that moves to `:2` starts with an empty database. To keep 1.x data,
stay on `ghcr.io/statecraftapp/statecraft:1.1.2`.

Read the [release notes](https://github.com/statecraftapp/statecraft/releases)
before moving to a new release: **1.1.0** requires repositories to declare their
package manager in `statecraft.yaml` (`install.packageManager`) or
`package.json` (`packageManager`) instead of guessing from lockfiles, reads Node
versions only from `node:` in `statecraft.yaml` (never `.nvmrc` or `engines`),
and removes the `node-version` and `package-manager` inputs from the `publish`
and `pr-review` GitHub Actions. To stay on one release, use its full tag, such
as `ghcr.io/statecraftapp/statecraft:2.0.2`.
