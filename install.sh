#!/usr/bin/env bash
# Builds Scarloop from this folder and installs it for you. It needs Node.js 22+, Rust and tar, asks for no sign-in, and
# contacts only npm and crates.io (for the open source packages).
#   ./install.sh [--prefix <dir>] [--bin-dir <dir>]
set -euo pipefail
cd "$(dirname "$0")"
say() { printf '%s\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || { say "install.sh: $2" >&2; exit 3; }; }
need node "Node.js 22 or newer is needed: https://nodejs.org"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { say "install.sh: Node.js 22 or newer is needed (found $(node --version))" >&2; exit 3; }
need npm "npm is needed (it comes with Node.js)"
need cargo "Rust is needed to build the locked box for commands: https://rustup.rs"
need tar "tar is needed"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
say "1 of 3: getting the packages"
npm ci --ignore-scripts --no-audit --no-fund
say "2 of 3: building (a few minutes the first time)"
node packages/scarloop-cli/scripts/release.mjs --out "$OUT" --cargo
say "3 of 3: installing"
bash "$OUT/install.sh" --from "$OUT" "$@"
say "Done. Next: scarloop connect <address of a model server>, then scarloop in your project. See README.md."
