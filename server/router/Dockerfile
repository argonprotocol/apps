FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base

WORKDIR /usr/src/app

RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx && \
  apt-get update && \
  apt-get upgrade -y && \
  apt-get install -y --no-install-recommends curl jq && \
  rm -rf /var/lib/apt/lists/*

COPY . .

EXPOSE 8080
ENTRYPOINT [ "node", "--enable-source-maps", "src/index.js" ]
