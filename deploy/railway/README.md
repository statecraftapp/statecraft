# Deploy Statecraft on Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/statecraft)

Statecraft needs two distinct browser origins: one for the **editor** (which
also serves the Convex API, HTTP actions and `/relay` WebSocket) and one for
the sandboxed **canvas** (which also serves public `/p/...` share links).

Click **Deploy on Railway** above to provision both origins and a persistent
`/data` volume in one click with no custom domain required, or configure a
project manually below.

## Option A: Zero custom domain (`*.up.railway.app`)

Railway assigns one `*.up.railway.app` domain per service. Run two services in
the same Railway project from `statecraftapp/statecraft`:

1. **`statecraft` service** (root directory `/`, uses root `railway.json`):
   - Attach a **Volume** mounted at `/data`.
   - Enable **Public Networking** (port `8080`) so Railway generates a
     `*.up.railway.app` domain.
   - Set environment variables:
     ```env
     PORT=8080
     STATECRAFT_EDITOR_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
     STATECRAFT_CANVAS_URL=https://${{canvas.RAILWAY_PUBLIC_DOMAIN}}
     # Optional: restrict sign-ups to specific emails or @domains
     # SIGN_UP_EMAILS=@example.com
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
     ```

Open `https://<statecraft-domain>.up.railway.app` once both services report
healthy.

### Publishing a one-click "Deploy on Railway" button

To turn the two-service setup above into a public one-click button:

1. Create a Railway project with the `statecraft` and `canvas` services wired
   using the reference variables above (leave `SIGN_UP_EMAILS` and
   `ANTHROPIC_API_KEY` as optional template prompts).
2. In Railway **Project Settings -> Convert to Template** (or **Workspace
   Settings -> Templates -> New Template**), publish the template and copy its
   template URL (`https://railway.com/new/template/<TEMPLATE_ID>`).
3. Add the badge to `README.md`:
   ```markdown
   [![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template/<TEMPLATE_ID>)
   ```

## Option B: Custom domain (single service)

If you have your own domain, you only need the **`statecraft`** service:

1. Deploy `statecraftapp/statecraft` (root directory `/`) with a **Volume**
   mounted at `/data`.
2. In **Settings -> Public Networking**, add two custom domains pointing to
   port `8080`: `editor.statecraft.example.com` and
   `canvas.statecraft.example.com`.
3. Set `STATECRAFT_DOMAIN=statecraft.example.com` and
   `SIGN_UP_EMAILS=@example.com` in **Variables**.
