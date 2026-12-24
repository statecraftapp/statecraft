#!/usr/bin/env bash
# Work out the Node version and package manager to set up on the runner, from
# what the repo declares and nothing else:
#
# - Node: the `node:` block in statecraft.yaml. With no block the build uses
#   the runner's Node, and `node-version` is empty.
# - Package manager: `install.packageManager` in statecraft.yaml, or the
#   `packageManager` field in the install folder's package.json.
#
# These are the places the Statecraft desktop app and CLI read, so every
# build uses the same tools. `.nvmrc`, `engines.node` and lockfiles are never
# read. `read-toolchain.cjs` does the work.
#
# Writes 3 lines to $GITHUB_OUTPUT:
#   node-version=…   passed to actions/setup-node. Empty means the runner's Node.
#   pkg-manager=…    pnpm, npm or yarn. Empty when `install.installCommand`
#                    installs the packages and nothing declares a package manager.
#   pnpm-version=…   passed to pnpm/action-setup when pkg-manager is pnpm.
#
# Environment:
#   STATECRAFT_REPO_ROOT   the checkout. Defaults to the working folder.
#   INPUT_MANIFEST         statecraft.yaml's path in the checkout. Defaults to
#                          `statecraft.yaml`.
#
# Each action has its own copy of this script and of read-toolchain.cjs,
# because each action is mirrored to a repository of its own. Keep the
# copies the same: a test checks that they are.

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node "$script_dir/read-toolchain.cjs" "${STATECRAFT_REPO_ROOT:-$PWD}" "${INPUT_MANIFEST:-statecraft.yaml}"
