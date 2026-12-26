# Deploy Statecraft on Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/statecraft)

Statecraft needs two distinct browser origins: one for the **editor** (which
also serves the backend API, HTTP actions, Yjs sync, and `/relay` WebSocket) and one for
the sandboxed **canvas** (which also serves public `/p/...` share links).

Click **Deploy on Railway** above to provision both origins and a persistent
`/data` volume in one click with no custom domain required, or configure a
project manually below.

## Option A: Zero custom domain (`*.up.railway.app`)

Railway assigns one `*.up.railway.app` domain per service. Run two services in
the same Railway project from `statecraftapp/statecraft`:

1. **`statecraft` service** (root directory `/`, uses root `railway.json`,
   which runs the released image):
   - Attach a **Volume** mounted at `/data`.
   - Enable **Public Networking** (port `8080`) so Railway generates a
     `*.up.railway.app` domain.
   - Set environment variables:
     ```env
     PORT=8080
     STATECRAFT_EDITOR_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
     STATECRAFT_CANVAS_URL=https://${{canvas.RAILWAY_PUBLIC_DOMAIN}}
     # Optional: let anyone at your company sign up without an invite
     # SIGN_UP_EMAILS=@yourcompany.com
     # Optional: use your own GitLab or GitHub Enterprise Server
     # GITLAB_URL=https://gitlab.yourcompany.com
     # GITHUB_URL=https://github.yourcompany.com
     # GITHUB_API_URL=https://github.yourcompany.com/api/v3
     # Optional: stop imports from reaching private addresses
     # STATECRAFT_BLOCK_PRIVATE_HOSTS=true
     # Optional: allow larger design system bundles (in MB). .env.example
     # lists the other limits.
     # STATECRAFT_BUNDLE_JS_MAX_MB=30
     # STATECRAFT_BUNDLE_TOTAL_MAX_MB=40
     ```

2. **`canvas` service** (root directory `/deploy/canvas-proxy`, uses
   `deploy/canvas-proxy/railway.json`):
   - Stateless 15 MB `caddy:2-alpine` gateway; needs no volume.
   - Enable **Public Networking** (port `8080`) so Railway generates a second
     `*.up.railway.app` domain.
   - Set environment variables:
     ```env
     PORT=8080
     STATECRAFT_UPSTREAM=http://${{statecraft.RAILWAY_PRIVATE_DOMAIN}}:${{statecraft.PORT}}
     # Optional: match STATECRAFT_BUNDLE_*_MAX_MB if raised above 40
     # STATECRAFT_MAX_BODY_SIZE=40MB
     ```

Open `https://<statecraft-domain>.up.railway.app` once both services report
healthy.

## Option B: Custom domain (single service)

If you have your own domain, you only need the **`statecraft`** service:

1. Deploy `statecraftapp/statecraft` (root directory `/`) with a **Volume**
   mounted at `/data`.
2. In **Settings -> Public Networking**, add two custom domains pointing to
   port `8080`: `editor.statecraft.yourcompany.com` and
   `canvas.statecraft.yourcompany.com`.
3. Set `STATECRAFT_DOMAIN=statecraft.yourcompany.com` in **Variables**.
