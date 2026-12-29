#!/usr/bin/env node
// Renders Casks/statecraft.rb and Formula/statecraft.rb for
// statecraftapp/homebrew-tap from a release tag and its SHA256SUMS.txt.
//
// Enforces strict allowlist validation on version and SHA-256 digests so
// malformed release metadata can never inject Ruby into the tap, and refuses
// to downgrade an existing tap unless --allow-downgrade is explicitly passed.
//
// Usage:
//   node scripts/release/render-homebrew.mjs \
//     --version 3.5.0 \
//     --checksums SHA256SUMS.txt \
//     --tap-dir /path/to/homebrew-tap

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_RE = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function parseSemver(raw) {
  const cleaned = String(raw ?? '').replace(/^v/, '');
  const match = SEMVER_RE.exec(cleaned);
  if (!match) {
    throw new Error(`Invalid stable release version (expected X.Y.Z): ${JSON.stringify(raw)}`);
  }
  return {
    version: cleaned,
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
  };
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] - b.parts[i];
  }
  return 0;
}

export function parseChecksums(text) {
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) {
      throw new Error(`Unrecognized SHA256SUMS.txt line: ${JSON.stringify(rawLine)}`);
    }
    const digest = match[1].toLowerCase();
    const asset = match[2].trim();
    if (!SHA256_RE.test(digest)) {
      throw new Error(`Invalid SHA-256 digest for ${asset}: ${digest}`);
    }
    map.set(asset, digest);
  }
  return map;
}

function requireDigest(checksums, asset) {
  const digest = checksums.get(asset);
  if (!digest || !SHA256_RE.test(digest)) {
    throw new Error(`Missing or invalid SHA-256 digest for required asset: ${asset}`);
  }
  return digest;
}

export function renderCask(version, checksums) {
  const parsed = parseSemver(version);
  const arm64Sha = requireDigest(checksums, 'Statecraft-macos-arm64.dmg');
  const x64Sha = checksums.get('Statecraft-macos-x64.dmg');

  if (x64Sha) {
    if (!SHA256_RE.test(x64Sha)) {
      throw new Error(`Invalid SHA-256 digest for Statecraft-macos-x64.dmg: ${x64Sha}`);
    }
    return `cask "statecraft" do
  arch arm: "arm64", intel: "x64"

  version "${parsed.version}"
  sha256 arm:   "${arm64Sha}",
         intel: "${x64Sha}"

  url "https://github.com/statecraftapp/statecraft/releases/download/v#{version}/Statecraft-macos-#{arch}.dmg"
  name "Statecraft"
  desc "Local-first canvas for designing and reviewing real React and Vue user flows"
  homepage "https://statecraftapp.com/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :big_sur"
  conflicts_with formula: "statecraft"

  app "Statecraft.app"
  binary "#{appdir}/Statecraft.app/Contents/Resources/statecraft"

  uninstall quit: "app.statecraft.sync"

  # Intentionally omits ~/.statecraft (which stores local SQLite databases,
  # uploaded assets, and CLI auth/settings) and ~/Statecraft (synced projects).
  zap trash: [
    "~/Library/Caches/app.statecraft.sync",
    "~/Library/Logs/Statecraft",
    "~/Library/Preferences/app.statecraft.sync.plist",
    "~/Library/Saved Application State/app.statecraft.sync.savedState",
    "~/Library/WebKit/app.statecraft.sync",
  ]
end
`;
  }

  return `cask "statecraft" do
  version "${parsed.version}"
  sha256 "${arm64Sha}"

  url "https://github.com/statecraftapp/statecraft/releases/download/v#{version}/Statecraft-macos-arm64.dmg"
  name "Statecraft"
  desc "Local-first canvas for designing and reviewing real React and Vue user flows"
  homepage "https://statecraftapp.com/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :big_sur"
  conflicts_with formula: "statecraft"

  app "Statecraft.app"
  binary "#{appdir}/Statecraft.app/Contents/Resources/statecraft"

  uninstall quit: "app.statecraft.sync"

  # Intentionally omits ~/.statecraft (which stores local SQLite databases,
  # uploaded assets, and CLI auth/settings) and ~/Statecraft (synced projects).
  zap trash: [
    "~/Library/Caches/app.statecraft.sync",
    "~/Library/Logs/Statecraft",
    "~/Library/Preferences/app.statecraft.sync.plist",
    "~/Library/Saved Application State/app.statecraft.sync.savedState",
    "~/Library/WebKit/app.statecraft.sync",
  ]
end
`;
}

export function renderFormula(version, checksums) {
  const parsed = parseSemver(version);
  const darwinArm64 = requireDigest(checksums, 'statecraft-darwin-arm64.tar.gz');
  const darwinX64 = requireDigest(checksums, 'statecraft-darwin-x64.tar.gz');
  const linuxArm64 = requireDigest(checksums, 'statecraft-linux-arm64.tar.gz');
  const linuxX64 = requireDigest(checksums, 'statecraft-linux-x86_64.tar.gz');

  return `class Statecraft < Formula
  desc "CLI and local sync daemon for Statecraft"
  homepage "https://statecraftapp.com/"
  version "${parsed.version}"
  license "MIT"

  livecheck do
    url "https://github.com/statecraftapp/statecraft/releases/latest"
    strategy :github_latest
  end

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/statecraftapp/statecraft/releases/download/v#{version}/statecraft-darwin-arm64.tar.gz"
      sha256 "${darwinArm64}"
    else
      url "https://github.com/statecraftapp/statecraft/releases/download/v#{version}/statecraft-darwin-x64.tar.gz"
      sha256 "${darwinX64}"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/statecraftapp/statecraft/releases/download/v#{version}/statecraft-linux-arm64.tar.gz"
      sha256 "${linuxArm64}"
    else
      url "https://github.com/statecraftapp/statecraft/releases/download/v#{version}/statecraft-linux-x86_64.tar.gz"
      sha256 "${linuxX64}"
    end
  end

  conflicts_with cask: "statecraft", because: "the Statecraft desktop app cask already bundles the \`statecraft\` CLI"

  def install
    libexec.install "statecraft", "local"
    bin.install_symlink libexec/"statecraft"
  end

  def caveats
    <<~EOS
      \`statecraft local start\` requires Node.js 22.13+ (22.13+, 24, or 26) on your PATH.
      On Linux, prebuilt binaries require glibc 2.35 or newer (Ubuntu 22.04+, Debian Bookworm+).

      If you want the macOS desktop app (which bundles both Node.js and the CLI), install the cask instead:
        brew install --cask statecraftapp/tap/statecraft
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/statecraft --version")
    assert_predicate libexec/"local/stack.mjs", :exist?
    assert_predicate libexec/"local/manifest.json", :exist?
    system bin/"statecraft", "local", "status"
  end
end
`;
}

export function extractExistingVersion(rbContent) {
  const match = /^\s*version\s+"([0-9]+\.[0-9]+\.[0-9]+)"/m.exec(rbContent);
  return match ? parseSemver(match[1]) : null;
}

export function updateTapDirectory({ version, checksumsText, tapDir, allowDowngrade = false }) {
  const next = parseSemver(version);
  const checksums = parseChecksums(checksumsText);
  const caskPath = path.join(tapDir, 'Casks', 'statecraft.rb');
  const formulaPath = path.join(tapDir, 'Formula', 'statecraft.rb');

  if (!allowDowngrade) {
    for (const existingPath of [caskPath, formulaPath]) {
      if (!fs.existsSync(existingPath)) continue;
      const current = extractExistingVersion(fs.readFileSync(existingPath, 'utf8'));
      if (current && compareSemver(next, current) < 0) {
        throw new Error(
          `Refusing to downgrade tap from ${current.version} to ${next.version} (pass --allow-downgrade to override).`,
        );
      }
    }
  }

  fs.mkdirSync(path.dirname(caskPath), { recursive: true });
  fs.mkdirSync(path.dirname(formulaPath), { recursive: true });
  fs.writeFileSync(caskPath, renderCask(next.version, checksums));
  fs.writeFileSync(formulaPath, renderFormula(next.version, checksums));
  return { version: next.version, caskPath, formulaPath };
}

function main(argv) {
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const version = getArg('--version');
  const checksumsFile = getArg('--checksums');
  const tapDir = getArg('--tap-dir');
  const allowDowngrade = argv.includes('--allow-downgrade');

  if (!version || !checksumsFile || !tapDir) {
    console.error(
      'Usage: node scripts/release/render-homebrew.mjs --version <X.Y.Z> --checksums <SHA256SUMS.txt> --tap-dir <dir> [--allow-downgrade]',
    );
    process.exit(2);
  }

  const checksumsText = fs.readFileSync(checksumsFile, 'utf8');
  const result = updateTapDirectory({ version, checksumsText, tapDir, allowDowngrade });
  console.log(`Updated Homebrew tap to v${result.version}: ${result.caskPath}, ${result.formulaPath}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2));
}
