#!/usr/bin/env bash
# Regenerate the precompiled CSS for the Tailwind-PLUGIN-based built-in design
# systems (HeroUI, Konsta). These libraries' real styling comes from a Tailwind
# plugin, which the canvas's Tailwind Play CDN can't run — so we precompile the
# plugin's output to a static stylesheet and ship it under public/builtin-css/,
# referenced from each DS YAML's `stylesheets:` (see backend/builtin/gallery/
# heroUi.ts + konstaUi.ts).
#
# The heavy libraries are installed EPHEMERALLY in a tmp dir so they don't bloat
# the repo's node_modules / devDependencies. Re-run after bumping a pinned
# version in the corresponding builtin YAML. Output is committed (public/
# builtin-css/ is NOT gitignored, unlike the shadcn-owned public/builtin-bundles/
# which a build empties).
#
# Usage: bash scripts/regen-plugin-css.sh
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$REPO/public/builtin-css"
mkdir -p "$OUT"
TW=tailwindcss@3.4.17

build_one() {
  local name="$1" pkg="$2" content="$3" configbody="$4"
  local dir="/tmp/sc-plugin-css-$name"
  echo ">> $name: installing $pkg (ephemeral)…"
  rm -rf "$dir"; mkdir -p "$dir"; cd "$dir"
  npm init -y >/dev/null 2>&1
  npm i -D "$TW" "$pkg" >/dev/null 2>&1
  printf '%s\n' "$configbody" > tailwind.config.cjs
  printf '@tailwind base;\n@tailwind components;\n@tailwind utilities;\n' > input.css
  npx tailwindcss -c tailwind.config.cjs -i input.css -o "$OUT/$name.css" --minify
  echo ">> $name: wrote $OUT/$name.css ($(wc -c < "$OUT/$name.css") bytes)"
}

# HeroUI — the heroui() plugin; scan @heroui/theme/dist for the component classes.
build_one heroui "@heroui/react@2.8.6" "" '
const { heroui } = require("@heroui/react");
module.exports = {
  content: ["./node_modules/**/@heroui/theme/dist/**/*.{js,mjs}"],
  darkMode: "class",
  plugins: [heroui()],
};'

# Konsta — the konstaConfig() wrapper; scan konsta/react + konsta/config.
build_one konsta "konsta@3.1.4" "" '
const konstaConfig = require("konsta/config");
module.exports = konstaConfig({
  content: ["./node_modules/konsta/**/*.{js,mjs,jsx}"],
  darkMode: "class",
});'

echo "Done. Commit the updated files under public/builtin-css/."
