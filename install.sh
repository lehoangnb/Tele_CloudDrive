#!/usr/bin/env bash
# Installs or updates CloudDrive as a systemd service, without Docker.
#   sudo ./install.sh                         install, or update an existing install
#   sudo PORT=9000 DATA_DIR=/mnt/hdd/drive ./install.sh
#   sudo ./install.sh --uninstall             remove the program, keep the data
set -euo pipefail

APP=/opt/clouddrive
ENV_FILE=/etc/clouddrive.env
UNIT=/etc/systemd/system/clouddrive.service
NODE_MAJOR=24
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

say() { printf '\033[1;33m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Run with sudo: sudo ./install.sh"
command -v systemctl >/dev/null || die "systemd is required. Use Docker on this system instead."

if [ "${1:-}" = --uninstall ]; then
  data="$(sed -n 's/^DATA_DIR=//p' "$ENV_FILE" 2>/dev/null || true)"
  systemctl disable --now clouddrive 2>/dev/null || true
  rm -rf "$UNIT" "$APP" /usr/local/bin/clouddrive
  systemctl daemon-reload
  say "Removed. Your files are still in ${data:-the data folder} and settings in $ENV_FILE."
  exit 0
fi
[ -z "${1:-}" ] || die "Unknown option: $1"

node_ok() { "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)' 2>/dev/null; }

# Node.js: a private copy is used unless the system already has a recent one outside /root and /home.
find_node() {
  local n
  if [ -x "$APP/node/bin/node" ] && node_ok "$APP/node/bin/node"; then NODE="$APP/node/bin/node"; return; fi
  n="$(command -v node || true)"
  if [ -n "$n" ]; then
    n="$(readlink -f "$n")"
    case "$n" in /root/*|/home/*) ;; *) if node_ok "$n"; then NODE="$n"; return; fi ;; esac
  fi
  install_node
}

install_node() {
  local arch base file tmp
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) die "No Node.js build for $(uname -m). Install Node.js 22.19 or newer, then run this again." ;;
  esac
  for tool in curl tar xz sha256sum; do command -v "$tool" >/dev/null || die "Please install '$tool' first (Debian/Ubuntu: apt install curl xz-utils)."; done
  base="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  tmp="$(mktemp -d)"
  say "Downloading Node.js $NODE_MAJOR for $arch"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/sums"
  file="$(grep -o "node-v[0-9.]*-linux-$arch.tar.xz" "$tmp/sums" | head -1)"
  curl -fL --progress-bar "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" sums | sha256sum -c --quiet) || die "Node.js download is corrupt. Try again."
  rm -rf "$APP/node"
  mkdir -p "$APP/node"
  tar -xJf "$tmp/$file" -C "$APP/node" --strip-components=1
  rm -rf "$tmp"
  NODE="$APP/node/bin/node"
}

mkdir -p "$APP"
find_node
say "Using Node.js $("$NODE" -v)"

if [ -f "$SRC/package.json" ] && [ -d "$SRC/server" ]; then
  say "Building CloudDrive"
  build="$(mktemp -d)"
  tar -C "$SRC" --exclude=./node_modules --exclude=./dist --exclude=./data --exclude=./.git -cf - . | tar -C "$build" -xf -
  (cd "$build" && export PATH="$(dirname "$NODE"):$PATH" && export npm_config_update_notifier=false && npm ci --no-audit --no-fund --loglevel=error && npm run build --silent)
  DIST="$build/dist"
elif [ -f "$SRC/dist/server.cjs" ]; then
  DIST="$SRC/dist"
else
  die "CloudDrive source not found next to install.sh"
fi

id clouddrive >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin clouddrive

if [ ! -f "$ENV_FILE" ]; then
  say "Writing $ENV_FILE"
  umask 077
  {
    echo "# CloudDrive settings. Apply changes with: sudo systemctl restart clouddrive"
    echo "PORT=${PORT:-8080}"
    echo "DATA_DIR=${DATA_DIR:-/var/lib/clouddrive}"
    echo "# 127.0.0.1 when a reverse proxy on this machine serves CloudDrive"
    echo "HOST=${HOST:-0.0.0.0}"
    echo "TRUST_PROXY=${TRUST_PROXY:-0}"
    for v in ADMIN_USERNAME ADMIN_PASSWORD TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID TELEGRAM_PROXY TELEGRAM_API_BASE; do
      [ -z "${!v:-}" ] || echo "$v=${!v}"
    done
  } > "$ENV_FILE"
  umask 022
fi
data="$(sed -n 's/^DATA_DIR=//p' "$ENV_FILE")"
port="$(sed -n 's/^PORT=//p' "$ENV_FILE")"
[ -n "$data" ] && [ -n "$port" ] || die "$ENV_FILE must set DATA_DIR and PORT"
mkdir -p "$data"
chown clouddrive:clouddrive "$data"
chmod 700 "$data"

say "Installing to $APP"
systemctl stop clouddrive 2>/dev/null || true
rm -rf "$APP/app"
cp -r "$DIST" "$APP/app"
[ -z "${build:-}" ] || rm -rf "$build"
chmod -R a+rX "$APP"
sed -e "s|@NODE@|$NODE|" -e "s|@DATA@|$data|" "$SRC/deploy/clouddrive.service" > "$UNIT"
case "$data" in /home/*|/root/*) sed -i 's/^ProtectHome=true/ProtectHome=false/' "$UNIT" ;; esac

cat > /usr/local/bin/clouddrive <<EOF
#!/bin/sh
# clouddrive reset-password <user> | backup-db <file> | version
[ "\$(id -u)" = 0 ] || exec sudo "\$0" "\$@"
set -a; . $ENV_FILE; set +a
exec $NODE --disable-warning=ExperimentalWarning $APP/app/server.cjs "\${@:-version}"
EOF
chmod 755 /usr/local/bin/clouddrive

systemctl daemon-reload
systemctl enable --quiet clouddrive
systemctl start clouddrive

for _ in $(seq 1 30); do
  if "$NODE" -e "fetch('http://127.0.0.1:$port/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    say "CloudDrive is running: http://${ip:-localhost}:$port"
    echo "    Files:    $data"
    echo "    Settings: $ENV_FILE"
    echo "    Logs:     journalctl -u clouddrive -f"
    exit 0
  fi
  sleep 1
done
die "The service did not start. Check: journalctl -u clouddrive -n 50"
