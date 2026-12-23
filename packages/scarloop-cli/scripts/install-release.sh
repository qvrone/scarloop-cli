#!/usr/bin/env bash
# The one-command installer for a scarloop release (P8). Shipped beside each release as install.sh:
#   curl -fsSL https://<release>/install.sh | bash -s -- --from https://<release>
#   bash install.sh --from <release folder>          (a release built on this computer)
# It downloads latest.json and this platform's tarball, checks the tarball's SHA-256 against the manifest (and
# against --sha256 when you pin one you got another way) BEFORE opening it, then hands the checked release to its
# own finalize step, which installs it side by side under $SCARLOOP_HOME/versions/<v>, points $SCARLOOP_HOME/bin at it
# (the CLI and the Rust sandbox runner) and reads the install back. A mismatch installs nothing.
set -euo pipefail

FROM="${SCARLOOP_RELEASE_URL:-}"
PREFIX="${SCARLOOP_HOME:-$HOME/.scarloop}"
BIN_DIR="$HOME/.local/bin"
PIN=""
die() { echo "install.sh: $2" >&2; exit "$1"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --sha256) PIN="$2"; shift 2 ;;
    *) die 2 "usage: install.sh --from <https://release | folder> [--sha256 HEX] [--prefix DIR] [--bin-dir DIR]" ;;
  esac
done
[ -n "$FROM" ] || die 2 "no release source: pass --from <https://release or folder> or set SCARLOOP_RELEASE_URL"
case "$FROM" in
  https://*) ;;
  file://*) FROM="$(cd "${FROM#file://}" && pwd)" || die 2 "no release folder at $FROM" ;;
  *://*) die 2 "a release source must be https://, file:// or a folder" ;;
  *) FROM="$(cd "$FROM" && pwd)" || die 2 "no release folder at $FROM" ;;
esac

command -v node >/dev/null 2>&1 || die 3 "scarloop needs Node.js 22 or newer on PATH"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || die 3 "scarloop needs Node.js 22 or newer (found $(node --version))"
command -v tar >/dev/null 2>&1 || die 3 "scarloop's installer needs tar"

case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) die 3 "no scarloop release for $(uname -s)" ;; esac
case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=x64 ;; *) die 3 "no scarloop release for $(uname -m)" ;; esac
KEY="$OS-$ARCH"

TMP="$(mktemp -d)"
STAGE=""
cleanup() { rm -rf "$TMP"; [ -z "$STAGE" ] || rm -rf "$STAGE"; }
trap cleanup EXIT

fetch() {
  case "$FROM" in
    https://*) curl -fsSL --proto '=https' --tlsv1.2 --max-filesize "$3" "$FROM/$1" -o "$2" || die 7 "could not download $1" ;;
    *) [ -f "$FROM/$1" ] || die 7 "the release has no $1"; cp "$FROM/$1" "$2" ;;
  esac
}

fetch latest.json "$TMP/latest.json" 65536
# The manifest is read with the same rules as src/release.mjs parseManifest (that code is not trusted until checked).
read -r VERSION FILE SHA BYTES < <(node - "$TMP/latest.json" "$KEY" <<'EOF'
const [file, key] = process.argv.slice(2);
const fail = (m) => { process.stderr.write('install.sh: ' + m + '\n'); process.exit(6); };
let m; try { m = JSON.parse(require('node:fs').readFileSync(file, 'utf8')); } catch { fail('the release manifest is not JSON'); }
if (m?.schema !== 'qvrone.release@1' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(m.version ?? '')) fail('the release manifest is not a qvrone.release@1 manifest');
const a = m.artifacts?.[key];
if (!a) fail('release ' + m.version + ' has nothing for ' + key);
if (a.file !== 'scarloop-' + m.version + '-' + key + '.tar.gz' || !/^[0-9a-f]{64}$/.test(a.sha256 ?? '') || !Number.isSafeInteger(a.bytes) || a.bytes <= 0 || a.bytes > 268435456) fail('the release manifest has a malformed artifact');
process.stdout.write([m.version, a.file, a.sha256, a.bytes].join(' ') + '\n');
EOF
) || die 6 "the release manifest was refused; nothing installed"
[ -n "${VERSION:-}" ] || die 6 "the release manifest was refused; nothing installed"
if [ -n "$PIN" ] && [ "$PIN" != "$SHA" ]; then
  die 6 "the release says sha256 $SHA but you pinned $PIN; nothing installed"
fi

fetch "$FILE" "$TMP/$FILE" "$BYTES"
GOT="$(node -e 'const h=require("node:crypto").createHash("sha256");h.update(require("node:fs").readFileSync(process.argv[1]));console.log(h.digest("hex"))' "$TMP/$FILE")"
if [ "$GOT" != "$SHA" ]; then
  die 6 "checksum mismatch for $FILE (expected $SHA, got $GOT); nothing installed"
fi
echo "install.sh: $FILE sha256 $SHA checked"

# Only a checked archive is opened. No absolute or .. paths.
if tar -tzf "$TMP/$FILE" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then die 6 "the release archive has a path outside its folder; nothing installed"; fi
mkdir -p "$PREFIX/versions"
STAGE="$(mktemp -d "$PREFIX/versions/.stage-XXXXXX")"
tar -xzf "$TMP/$FILE" -C "$STAGE" || die 6 "the release archive did not extract; nothing installed"

OUT="$(node "$STAGE/src/release.mjs" finalize --prefix "$PREFIX" --bin-dir "$BIN_DIR" --stage "$STAGE" --version "$VERSION" --sha256 "$SHA" --source "$FROM")" && STATUS=0 || STATUS=$?
echo "$OUT" | tail -1 | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{let r;try{r=JSON.parse(s)}catch{r={ok:false,message:"the release could not install itself"}};process.stdout.write(r.ok?"scarloop "+r.version+" installed and read back: "+process.argv[1]+"/bin/scarloop, sandbox "+process.argv[1]+"/bin/scarloop-sandbox\n":"install.sh: "+r.message+"\n")})' "$PREFIX"
[ "$STATUS" -eq 0 ] || exit 5
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "add $BIN_DIR to your PATH to run scarloop" ;; esac
