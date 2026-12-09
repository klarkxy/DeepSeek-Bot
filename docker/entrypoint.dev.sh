#!/bin/sh
# Run `ds-bot serve --ui web` from the mounted checkout with dev-supervisor reloads.
set -eu

PUID=${PUID:-1000}
PGID=${PGID:-1000}
groupmod -o -g "$PGID" node
usermod -o -u "$PUID" node

mkdir -p /data
node /opt/ds-bot/migrate-web-profile.mjs /data

find -P /data -xdev \( ! -uid "$PUID" -o ! -gid "$PGID" \) \
  -exec chown -h node:node -- {} +

if [ ! -d /app/ds-bot/node_modules/esbuild ]; then
  mkdir -p /app/ds-bot/node_modules
  cp -a /opt/ds-bot-deps/node_modules/. /app/ds-bot/node_modules/
fi

mkdir -p /workspace
if [ -z "$(ls -A /workspace)" ]; then
  chown node:node /workspace
fi

HOST=${DSH_HOST:-0.0.0.0}
LISTEN_PORT=${DSH_LISTEN_PORT:-3080}
case "$HOST" in
  0.0.0.0|127.0.0.1) ;;
  *) echo "entrypoint: DSH_HOST must be 0.0.0.0 or 127.0.0.1 (got '$HOST')" >&2; exit 1 ;;
esac
if [ "$HOST" = "0.0.0.0" ]; then
  HOST=$(hostname -i 2>/dev/null | awk '{print $1}')
  HOST=${HOST:-127.0.0.1}
fi
case "$LISTEN_PORT" in
  ''|*[!0-9]*) echo "entrypoint: DSH_LISTEN_PORT must be a port number (got '$LISTEN_PORT')" >&2; exit 1 ;;
esac

if [ -n "${DSH_TRUSTED_HOST:-}" ]; then
  set -- ds-bot serve --home /data --ui web --patch /opt/ds-bot/docker.patch.yml --host "$HOST" --port "$LISTEN_PORT" --trusted-hosts "$DSH_TRUSTED_HOST" "$@"
else
  set -- ds-bot serve --home /data --ui web --patch /opt/ds-bot/docker.patch.yml --host "$HOST" --port "$LISTEN_PORT" "$@"
fi

export HOME=/home/node
cd /workspace
exec gosu node /opt/ds-bot/dev-supervisor.mjs "$@"
