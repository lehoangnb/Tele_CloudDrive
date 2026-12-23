FROM node:24-alpine AS build
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
COPY vendor ./vendor
RUN npm ci --no-audit --no-fund
COPY . .
RUN node build.mjs

FROM node:24-alpine
RUN apk add --no-cache su-exec
WORKDIR /app
COPY --from=build /src/dist ./
COPY deploy/docker-entrypoint.sh /usr/local/bin/clouddrive
RUN chmod +x /usr/local/bin/clouddrive
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1
ENTRYPOINT ["clouddrive"]
