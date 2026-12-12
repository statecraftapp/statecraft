# Deploy a team server

- `railway/`: deploy on Railway. See [railway/README.md](railway/README.md).
- `canvas-proxy/`: the second address Railway needs for the canvas.

## Trace from a web address

Trace can copy a page from its web address or from pasted HTML. Copying from a web address needs Chromium. The released image does not include it, so on a team server Trace says Chromium is missing, and pasting HTML still works.

To include Chromium, build the image from the `Dockerfile` in the repository root with the `WITH_CHROMIUM` build argument:

```sh
docker build --build-arg WITH_CHROMIUM=1 -t statecraft-with-chromium .
```

Then run that image in place of `ghcr.io/statecraftapp/statecraft`. With Docker Compose, change the `statecraft` service's `build: .` to the lines below, then run `docker compose build statecraft` and `docker compose up -d`:

```yaml
build:
  context: .
  args:
    WITH_CHROMIUM: "1"
```

In Local mode, Trace uses the Google Chrome installed on the Mac.
