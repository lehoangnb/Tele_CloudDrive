#!/usr/bin/env bash
# Installs or updates CloudDrive as a systemd service, without Docker.
#   sudo ./install.sh                         install (asks for the settings), or update an existing install
#   sudo PORT=9000 DATA_DIR=/mnt/hdd/drive ./install.sh      settings given this way are not asked
#   sudo ./install.sh --uninstall             remove the program, keep the data
# In the project this builds from source. `npm run build` makes release/install.sh, a copy with the built app attached.
set -euo pipefail

APP=/opt/clouddrive
ENV_FILE=/etc/clouddrive.env
UNIT=/etc/systemd/system/clouddrive.service
NODE_MAJOR=24
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF="$SRC/$(basename "${BASH_SOURCE[0]}")"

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

# Each check prints what is wrong with a value, or nothing when it is fine.
check_port() {
  if ! [[ $1 =~ ^[1-9][0-9]{0,4}$ ]] || [ "$1" -gt 65535 ]; then echo "Enter a number from 1 to 65535."
  elif (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; then echo "Port $1 is already in use."; fi
}
check_data_dir() {
  if ! [[ $1 =~ ^/[[:alnum:]._/@+-]+$ ]]; then echo "Enter a full path such as /mnt/hdd/clouddrive, without spaces or special characters."; return; fi
  case "$1/" in "$APP"/*) echo "$APP holds the program and is replaced on updates. Choose another folder."; return ;; esac
  if [ -e "$1" ] && [ ! -d "$1" ]; then echo "$1 is not a folder."
  # The folder becomes private to CloudDrive, so never take over one that is used for something else.
  elif [ -d "$1" ] && [ ! -f "$1/clouddrive.db" ] && [ -n "$(ls -A "$1" | grep -vx 'lost+found')" ]; then
    echo "$1 already contains other files. Choose an empty or new folder, such as ${1%/}/clouddrive. To use the files in $1, add it after installing under Administration > External folders."
  fi
}
check_username() { [[ $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$ ]] || echo "Use 3-32 letters, digits, dots, dashes or underscores, starting with a letter or digit."; }
check_password() { if [ "${#1}" -lt 8 ] || [ "${#1}" -gt 200 ]; then echo "Use 8 to 200 characters."; fi; }

# ask VAR "Question" default check: a value already in the environment is used without asking.
ask() {
  local value="${!1:-}" error
  if [ -n "$value" ] || [ -z "$interactive" ]; then
    value="${value:-$3}"
    error="$("$4" "$value" || true)"
    [ -z "$error" ] || die "$1: $error"
  else
    while :; do
      read -rp "$2 [$3]: " value || die "Cancelled."
      value="${value:-$3}"
      error="$("$4" "$value" || true)"
      [ -n "$error" ] || break
      echo "  $error"
    done
  fi
  printf -v "$1" %s "$value"
}

ask_password() {
  local again error
  while :; do
    IFS= read -rsp "Admin password (8+ characters, hidden while typing): " ADMIN_PASSWORD || die "Cancelled."
    echo
    error="$(check_password "$ADMIN_PASSWORD")"
    if [ -n "$error" ]; then echo "  $error"; continue; fi
    IFS= read -rsp "Repeat the password: " again || die "Cancelled."
    echo
    [ "$ADMIN_PASSWORD" != "$again" ] || break
    echo "  The passwords do not match."
  done
}

ask_settings() {
  local answer interactive=
  if [ -t 0 ]; then
    interactive=1
    say "CloudDrive settings. Press Enter to accept the value in brackets."
  fi
  ask PORT "Port" 8080 check_port
  ask DATA_DIR "Folder for files and database" /var/lib/clouddrive check_data_dir
  if [ -n "$interactive" ] && [ -z "${HOST:-}${TRUST_PROXY:-}" ]; then
    while :; do
      read -rp "Is it served only through a reverse proxy (nginx, Caddy...) on this machine? [y/N]: " answer || die "Cancelled."
      case "$answer" in
        [Yy]|[Yy]es) HOST=127.0.0.1 TRUST_PROXY=1; break ;;
        ""|[Nn]|[Nn]o) break ;;
      esac
    done
  fi
  if [ -f "$DATA_DIR/clouddrive.db" ]; then
    say "Found existing data in $DATA_DIR. Its accounts are kept."
    ADMIN_USERNAME= ADMIN_PASSWORD=
  elif [ -n "$interactive" ] || [ -n "${ADMIN_USERNAME:-}${ADMIN_PASSWORD:-}" ]; then
    ask ADMIN_USERNAME "Admin username" admin check_username
    if [ -n "$interactive" ] && [ -z "${ADMIN_PASSWORD:-}" ]; then ask_password; fi
    answer="$(check_password "${ADMIN_PASSWORD:-}")"
    [ -z "$answer" ] || die "ADMIN_PASSWORD: $answer"
  fi
}

# Double quotes with these escapes mean the same to systemd and to the shell.
quote() { printf '"%s"' "$(printf %s "$1" | sed 's/[\\"`$]/\\&/g')"; }

new_install=
if [ -f "$ENV_FILE" ]; then
  say "Updating. Settings stay as they are in $ENV_FILE"
else
  new_install=1
  ask_settings
fi

mkdir -p "$APP"
find_node
say "Using Node.js $("$NODE" -v)"

# Line where the attached archive starts; empty in the plain script.
marker="$(grep -anm1 '^__ARCHIVE__$' "$SELF" | cut -d: -f1 || true)"
if [ -n "$marker" ]; then
  say "Unpacking CloudDrive"
  build="$(mktemp -d)"
  tail -n "+$((marker + 1))" "$SELF" | tar -xzf - -C "$build" --no-same-owner --no-same-permissions || die "install.sh is damaged. Copy it again."
  SRC="$build"
  DIST="$build/dist"
elif [ -f "$SRC/package.json" ] && [ -d "$SRC/server" ]; then
  say "Building CloudDrive"
  build="$(mktemp -d)"
  tar -C "$SRC" --exclude=./node_modules --exclude=./dist --exclude=./release --exclude=./data --exclude=./.git -cf - . | tar -C "$build" -xf -
  (cd "$build" && export PATH="$(dirname "$NODE"):$PATH" && export npm_config_update_notifier=false && npm ci --no-audit --no-fund --loglevel=error && node build.mjs)
  DIST="$build/dist"
elif [ -f "$SRC/dist/server.cjs" ]; then
  DIST="$SRC/dist"
else
  die "CloudDrive source not found next to install.sh. To install from one file, use release/install.sh made by npm run build"
fi

id clouddrive >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin clouddrive

if [ -n "$new_install" ]; then
  say "Writing $ENV_FILE"
  umask 077
  {
    echo "# CloudDrive settings. Apply changes with: sudo systemctl restart clouddrive"
    echo "PORT=$PORT"
    echo "DATA_DIR=$DATA_DIR"
    echo "# 127.0.0.1 when a reverse proxy on this machine serves CloudDrive"
    echo "HOST=${HOST:-0.0.0.0}"
    echo "TRUST_PROXY=${TRUST_PROXY:-0}"
    for v in ADMIN_USERNAME ADMIN_PASSWORD TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID TELEGRAM_PROXY TELEGRAM_API_BASE TELEGRAM_MTPROTO TELEGRAM_API_ID TELEGRAM_API_HASH; do
      [ -z "${!v:-}" ] || echo "$v=$(quote "${!v}")"
    done
  } > "$ENV_FILE"
  umask 022
fi
data="$(sed -n 's/^DATA_DIR=//p' "$ENV_FILE")"
port="$(sed -n 's/^PORT=//p' "$ENV_FILE")"
host="$(sed -n 's/^HOST=//p' "$ENV_FILE")"
[ -n "$data" ] && [ -n "$port" ] || die "$ENV_FILE must set DATA_DIR and PORT"
had_data=; [ ! -f "$data/clouddrive.db" ] || had_data=1
mkdir -p "$data"
chown clouddrive:clouddrive "$data"
chmod 700 "$data"
if ! runuser -u clouddrive -- test -w "$data"; then
  [ -z "$new_install" ] || rm -f "$ENV_FILE" # so the next run asks again
  die "The clouddrive user cannot reach $data because a parent folder is private. Choose a folder outside home folders."
fi

say "Installing to $APP"
systemctl stop clouddrive 2>/dev/null || true
rm -rf "$APP/app"
cp -r "$DIST" "$APP/app"
chmod -R a+rX "$APP"
sed -e "s|@NODE@|$NODE|" -e "s|@DATA@|$data|" "$SRC/deploy/clouddrive.service" > "$UNIT"
[ -z "${build:-}" ] || rm -rf "$build"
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
    # The account now exists in the database, so its password need not stay in a file.
    sed -i -e '/^ADMIN_USERNAME=/d' -e '/^ADMIN_PASSWORD=/d' "$ENV_FILE"
    if [ "$host" = 127.0.0.1 ]; then say "CloudDrive is running. Point your reverse proxy at http://127.0.0.1:$port"
    else say "CloudDrive is running: http://${ip:-localhost}:$port"; fi
    if [ -n "${ADMIN_PASSWORD:-}" ] && [ -n "$new_install" ]; then echo "    Sign in:  $ADMIN_USERNAME"
    elif [ -n "$new_install" ] && [ -z "$had_data" ]; then echo "    Open it now and create the admin account: the first visitor gets to do it."; fi
    echo "    Files:    $data"
    echo "    Settings: $ENV_FILE"
    echo "    Logs:     journalctl -u clouddrive -f"
    exit 0
  fi
  sleep 1
done
die "The service did not start. Check: journalctl -u clouddrive -n 50 (settings: $ENV_FILE)"
