#!/bin/sh
# Runs `ds-bot serve --ui web` as the node user, migrating legacy `/data/profiles/web`
# volumes once (with a `/data/profiles/web.bak-<timestamp>` backup) before startup.
set -eu

PUID=${PUID:-1000}
PGID=${PGID:-1000}
groupmod -o -g "$PGID" node
usermod -o -u "$PUID" node

mkdir -p /data
node /opt/ds-bot/migrate-web-profile.mjs /data

# Restore release dependency tree if a dev container left a source-mount link on ds-bot profile.
PROFILE=/data/profiles/ds-bot
if [ -f "$PROFILE/package.json.release" ]; then
  cp "$PROFILE/package.json.release" "$PROFILE/package.json"
  if [ -f "$PROFILE/pnpm-lock.yaml.release" ]; then
    cp "$PROFILE/pnpm-lock.yaml.release" "$PROFILE/pnpm-lock.yaml"
  else
    rm -f "$PROFILE/pnpm-lock.yaml"
  fi
  rm -rf "$PROFILE/node_modules/ds-bot"
  mkdir -p "$PROFILE/node_modules"
  if [ -d "$PROFILE/ds-bot.release" ]; then
    mv "$PROFILE/ds-bot.release" "$PROFILE/node_modules/ds-bot"
  else
    cp -a /opt/ds-bot/ds-bot "$PROFILE/node_modules/ds-bot"
  fi
  rm -f "$PROFILE/package.json.release" "$PROFILE/pnpm-lock.yaml.release"
fi

# Existing profiles and restored backups can belong to a previous PUID/PGID.
# Do not follow links into workspace shares or descend into other filesystems.
find -P /data -xdev \( ! -uid "$PUID" -o ! -gid "$PGID" \) \
  -exec chown -h node:node -- {} +

mkdir -p /workspace
# Only claim an empty /workspace; a populated share keeps its owners.
if [ -z "$(ls -A /workspace)" ]; then
  chown node:node /workspace
fi

HOST=${DSH_HOST:-0.0.0.0}
LISTEN_PORT=${DSH_LISTEN_PORT:-3080}
if [ "$HOST" = "0.0.0.0" ]; then
  HOST=$(hostname -i 2>/dev/null | awk '{print $1}')
  HOST=${HOST:-127.0.0.1}
fi
case "$LISTEN_PORT" in
  ''|*[!0-9]*) echo "entrypoint: DSH_LISTEN_PORT must be a port number (got '$LISTEN_PORT')" >&2; exit 1 ;;
esac

EXTRA_TRUSTED=""
if [ -n "${DSH_TRUSTED_HOST:-}" ]; then
  EXTRA_TRUSTED="$DSH_TRUSTED_HOST"
fi

if [ -n "$EXTRA_TRUSTED" ]; then
  set -- ds-bot serve --home /data --ui web --patch /opt/ds-bot/docker.patch.yml --host "$HOST" --port "$LISTEN_PORT" --trusted-hosts "$EXTRA_TRUSTED" "$@"
else
  set -- ds-bot serve --home /data --ui web --patch /opt/ds-bot/docker.patch.yml --host "$HOST" --port "$LISTEN_PORT" "$@"
fi

export HOME=/home/node
cd /workspace
exec gosu node "$@"
