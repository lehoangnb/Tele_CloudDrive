#!/bin/sh
# Runs CloudDrive as PUID:PGID (default 1000:1000) so files on the host belong to a normal user.
set -e
umask 077
if [ "$(id -u)" = 0 ]; then
  owner="${PUID:-1000}:${PGID:-1000}"
  mkdir -p "$DATA_DIR"
  if [ "$(stat -c %u:%g "$DATA_DIR")" != "$owner" ]; then
    chown -R "$owner" "$DATA_DIR"
  fi
  if [ -n "$TELEGRAM_CACHE_DIR" ]; then
    # Memory or a disk, which Docker may have created for root. Only the folder CloudDrive uses in it changes hands.
    (umask 022 && mkdir -p "$TELEGRAM_CACHE_DIR")
    mkdir -p "$TELEGRAM_CACHE_DIR/clouddrive-cache"
    chown -R "$owner" "$TELEGRAM_CACHE_DIR/clouddrive-cache"
  fi
  exec su-exec "$owner" node --disable-warning=ExperimentalWarning /app/server.cjs "$@"
fi
exec node --disable-warning=ExperimentalWarning /app/server.cjs "$@"
