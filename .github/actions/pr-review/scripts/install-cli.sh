#!/usr/bin/env bash
# NOTE: keep `.github/actions/{publish,pr-review}/scripts/install-cli.sh` in sync.
#
# Download the `statecraft` CLI binary onto the runner, verify its SHA-256
# checksum against `SHA256SUMS.txt` from the release, and put it on PATH.
# Published on `statecraftapp/statecraft` GitHub releases by `release.yml`.
#
# Resolved version: the `STATECRAFT_CLI_VERSION` env var if set, else `latest`.

set -euo pipefail

VERSION="${STATECRAFT_CLI_VERSION:-latest}"
DEST_DIR="${RUNNER_TEMP:-/tmp}/statecraft-cli"
mkdir -p "$DEST_DIR"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)              ASSET="statecraft-linux-x86_64.tar.gz" ;;
  Linux-aarch64|Linux-arm64) ASSET="statecraft-linux-arm64.tar.gz" ;;
  Darwin-arm64)              ASSET="statecraft-darwin-arm64.tar.gz" ;;
  Darwin-x86_64)             ASSET="statecraft-darwin-x64.tar.gz" ;;
  *)
    echo "Unsupported runner platform: $(uname -s)-$(uname -m)" >&2
    exit 1
    ;;
esac

if [[ "$VERSION" == "latest" ]]; then
  BASE_URL="https://github.com/statecraftapp/statecraft/releases/latest/download"
else
  BASE_URL="https://github.com/statecraftapp/statecraft/releases/download/v${VERSION#v}"
fi

echo "Downloading statecraft CLI ($VERSION) from $BASE_URL/$ASSET"
curl -fsSL -o "$DEST_DIR/$ASSET" "$BASE_URL/$ASSET"
curl -fsSL -o "$DEST_DIR/SHA256SUMS.txt" "$BASE_URL/SHA256SUMS.txt"

EXPECTED_SHA="$(awk -v asset="$ASSET" '$2 == asset || $2 == ("*" asset) { print $1; exit }' "$DEST_DIR/SHA256SUMS.txt")"
if [[ -z "$EXPECTED_SHA" ]]; then
  echo "Checksum entry for $ASSET not found in SHA256SUMS.txt" >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "$DEST_DIR/$ASSET" | awk '{ print $1 }')"
else
  ACTUAL_SHA="$(shasum -a 256 "$DEST_DIR/$ASSET" | awk '{ print $1 }')"
fi
if [[ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]]; then
  echo "SHA-256 mismatch for $ASSET (expected $EXPECTED_SHA, got $ACTUAL_SHA)" >&2
  exit 1
fi

# CI actions need only the CLI binary, not the bundled `local/` stack.
tar -xzf "$DEST_DIR/$ASSET" -C "$DEST_DIR" statecraft
rm -f "$DEST_DIR/$ASSET" "$DEST_DIR/SHA256SUMS.txt"
chmod +x "$DEST_DIR/statecraft"

# Verify it runs (catches arch/glibc mismatches before the install step).
"$DEST_DIR/statecraft" --version

# Persist on PATH for subsequent steps in this job. GitHub Actions uses
# GITHUB_PATH; non-GitHub runners (e.g. GitLab CI) read stdout.
if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "$DEST_DIR" >>"$GITHUB_PATH"
fi
echo "$DEST_DIR"
