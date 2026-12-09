# syntax=docker/dockerfile:1

# Build: compiles DS Bot's frontend (`app/ui/dist`) and installs `app/`'s Electron-free
# production runtime (`@deepseek-ai/dsh*`, `dsbot-engine`, `ds-bot`).
# Build context is the repository root:
#   docker build -f docker/Dockerfile -t ds-bot:local .
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS build

ARG NPM_REGISTRY=https://registry.npmjs.org/

RUN corepack enable \
    && npm config set registry "$NPM_REGISTRY" --global

COPY ds-bot/ /src/ds-bot/
COPY app/ /src/app/

RUN cd /src/ds-bot \
    && mkdir -p /opt/ds-bot \
    && npm pack --pack-destination /opt/ds-bot \
    && mv /opt/ds-bot/ds-bot-*.tgz /opt/ds-bot/ds-bot.tgz \
    && npm ci --omit=dev --no-fund --no-audit

RUN cd /src/app \
    && npm ci --no-fund --no-audit \
    && npm run build \
    && npm prune --omit=dev \
    && rm -rf node_modules/ds-bot \
    && mkdir -p node_modules/ds-bot \
    && tar -C /src/ds-bot --exclude='test' -cf - . | tar -C node_modules/ds-bot -xf -

FROM ${NODE_IMAGE}

ARG INSTALL_CHROMIUM=0

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash git curl ca-certificates \
        python3 python3-pip python3-venv \
        build-essential jq ripgrep unzip zip ffmpeg less procps gosu \
        $( [ "$INSTALL_CHROMIUM" = "1" ] && echo "chromium" || true ) \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable

COPY --from=build /opt/ds-bot/ds-bot.tgz /opt/ds-bot/ds-bot.tgz
COPY --from=build /src/ds-bot /opt/ds-bot/ds-bot
COPY --from=build /src/app/package.json /opt/ds-bot/app/package.json
COPY --from=build /src/app/src /opt/ds-bot/app/src
COPY --from=build /src/app/engine /opt/ds-bot/app/engine
COPY --from=build /src/app/assets /opt/ds-bot/app/assets
COPY --from=build /src/app/ui/dist /opt/ds-bot/app/ui/dist
COPY --from=build /src/app/node_modules /opt/ds-bot/app/node_modules

# Persisted profiles from earlier images may still refer to legacy archive paths.
RUN ln -s /opt/ds-bot/ds-bot.tgz /tmp/ds-bot.tgz \
    && chmod 0755 /opt/ds-bot/ds-bot/bin/ds-bot-cli.mjs \
    && ln -s /opt/ds-bot/ds-bot/bin/ds-bot-cli.mjs /usr/local/bin/ds-bot

COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --chmod=0755 docker/migrate-web-profile.mjs /opt/ds-bot/migrate-web-profile.mjs
COPY docker/docker.patch.yml /opt/ds-bot/docker.patch.yml

ENV DSH_HOME=/data \
    DS_BOT_HOME=/data \
    DS_BOT_DOCKER=1 \
    DS_BOT_ENGINE_ROOT=/opt/ds-bot/app \
    DSH_PERMISSION_MODE=danger-full-access

WORKDIR /workspace
EXPOSE 3080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.DSH_LISTEN_PORT || 3080) + '/').then(r => process.exit([200, 401].includes(r.status) ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

LABEL org.opencontainers.image.title="DS Bot" \
      org.opencontainers.image.description="A team of long-lived Bots on DeepSeek Harness, served by ds-bot serve --ui web" \
      org.opencontainers.image.source="https://github.com/Fei-Craft/DS-Bot" \
      org.opencontainers.image.licenses="Apache-2.0"
