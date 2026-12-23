#!/usr/bin/env bash
# Native installer for the scarloop CLI (DESIGN D1, D2).
# Each version is copied side by side into $PREFIX/versions/<version>. An installed
# version is never overwritten, and the launcher is swapped by renaming a temp link.
set -euo pipefail

PREFIX="${SCARLOOP_HOME:-${HOME}/.scarloop}"
BIN_DIR="${HOME}/.local/bin"
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    *) echo "usage: install.sh [--prefix DIR] [--bin-dir DIR]" >&2; exit 2 ;;
  esac
done

SRC="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require('$SRC/package.json').version")"
DEST="$PREFIX/versions/$VERSION"

# Every part package.json "files" declares (bin, src, dist), plus package.json itself.
PARTS="$(node -p "require('$SRC/package.json').files.join(' ')") package.json"

# The sandbox runner that `scarloop run shell.run` needs, from a release build next to this checkout: the Cargo workspace
# target first, then the crate's own target (older layout).
RUNNER_SRC=""
for cand in "$SRC/../../target/release/scarloop-sandbox" "$SRC/../../crates/scarloop-sandbox/target/release/scarloop-sandbox"; do
  if [ -x "$cand" ]; then RUNNER_SRC="$cand"; break; fi
done

if [ -e "$DEST" ]; then
  for part in $PARTS; do
    # The version's bin/ also holds the runner, which the checkout's bin/ does not.
    if ! diff -r -q -x scarloop-sandbox "$SRC/$part" "$DEST/$part" >/dev/null 2>&1; then
      echo "install.sh: $DEST already exists with different content; refusing to overwrite" >&2
      exit 4
    fi
  done
else
  # In a repo checkout, rebuild the bundle so it matches the sources; elsewhere it must ship prebuilt.
  if [ -e "$SRC/../../node_modules/esbuild" ]; then
    node "$SRC/scripts/build-runtime.mjs" >/dev/null
  fi
  if [ ! -f "$SRC/dist/runtime.mjs" ]; then
    echo "install.sh: $SRC/dist/runtime.mjs is missing and cannot be built here; nothing installed" >&2
    exit 5
  fi
  mkdir -p "$PREFIX/versions"
  STAGE="$(mktemp -d "$PREFIX/versions/.stage.XXXXXX")"
  # Each part keeps its relative path (knowledge/router lands at $STAGE/knowledge/router, not $STAGE/router).
  for part in $PARTS; do mkdir -p "$STAGE/$(dirname "$part")"; cp -R "$SRC/$part" "$STAGE/$part"; done
  # The Rust engines go inside the version, in the checkout's layout, so the installed bundle finds them.
  PLAT="$(node -p 'process.platform + "-" + process.arch')"
  for rel in "crates/scarloop-index/index.cjs" "crates/scarloop-index/scarloop-index.$PLAT.node" "crates/scarloop-logic/scarloop-logic.$PLAT.node"; do
    if [ -f "$SRC/../../$rel" ]; then
      mkdir -p "$STAGE/$(dirname "$rel")"
      cp "$SRC/../../$rel" "$STAGE/$rel"
    else
      case "$rel" in
        crates/scarloop-logic/*) echo "install.sh: no $SRC/../../$rel (build it: node crates/scarloop-logic/build-addon.cjs); chain questions will answer \"unknown\" until it is installed" >&2 ;;
        *) echo "install.sh: no $SRC/../../$rel (build it: node crates/scarloop-index/build-addon.cjs); code.search will refuse until it is installed" >&2 ;;
      esac
    fi
  done
  if [ -n "$RUNNER_SRC" ]; then
    cp "$RUNNER_SRC" "$STAGE/bin/scarloop-sandbox"
    chmod 755 "$STAGE/bin/scarloop-sandbox"
  fi
  if ! node --input-type=module -e 'const [m, s] = process.argv.slice(1); const { writeNativeManifest } = await import(m); writeNativeManifest(s);' "file://$SRC/src/native.mjs" "$STAGE"; then
    rm -rf "$STAGE"
    echo "install.sh: native.json could not be written; nothing installed" >&2
    exit 5
  fi
  # The runtime's native dependencies go inside the version, so it runs with nothing outside it.
  if ! node "$SRC/scripts/stage-deps.mjs" "$SRC" "$STAGE" \
    || ! (cd "$STAGE" && env -u NODE_PATH node --input-type=module -e "await import('./dist/runtime.mjs')"); then
    rm -rf "$STAGE"
    echo "install.sh: the staged harness runtime does not load; nothing installed" >&2
    exit 5
  fi
  mv "$STAGE" "$DEST"
fi

# $PREFIX/current -> versions/<v> (DESIGN D2). The launcher goes through `current`,
# so the version can change in one place. `ln -sfn` replaces the link itself: a plain
# `mv` onto a link to a directory would move the new link inside that directory.
# This swap is NOT atomic; a launch in the few microseconds of the swap can fail.
ln -sfn "versions/$VERSION" "$PREFIX/current"

# The runner (RUNNER_SRC, found above) is also placed at $PREFIX/bin/scarloop-sandbox. Without it shell.run refuses to
# run anything (fail closed).
if [ -n "$RUNNER_SRC" ]; then
  mkdir -p "$PREFIX/bin"
  cp "$RUNNER_SRC" "$PREFIX/bin/.scarloop-sandbox.$$"
  mv -f "$PREFIX/bin/.scarloop-sandbox.$$" "$PREFIX/bin/scarloop-sandbox"
else
  echo "install.sh: no sandbox runner build found (cargo build --release -p scarloop-sandbox in the repo); scarloop run shell.run will refuse until it is installed to $PREFIX/bin/scarloop-sandbox" >&2
fi

mkdir -p "$BIN_DIR"
TMP_LINK="$BIN_DIR/.scarloop.$$"
ln -s "$PREFIX/current/bin/scarloop.mjs" "$TMP_LINK"
mv -f "$TMP_LINK" "$BIN_DIR/scarloop"
echo "scarloop $VERSION installed: $BIN_DIR/scarloop -> $PREFIX/current/bin/scarloop.mjs -> versions/$VERSION"
