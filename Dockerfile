# syntax=docker/dockerfile:1.7

# ---- stage 1: 构建 Vue 前端 ----
FROM node:22-alpine AS web-build
WORKDIR /web
COPY web/app/package.json web/app/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/app/ ./
RUN npm run build

# ---- stage 2: 运行时 ----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production PORT=9528 HOST=0.0.0.0 DATA_DIR=/app/data
WORKDIR /app
COPY package.json ./
COPY src/ ./src/
COPY plugins/ ./plugins/
COPY --from=web-build /web/dist ./web/app/dist
RUN addgroup -S -g 10001 zt && adduser -S -u 10001 -G zt zt \
 && mkdir -p /app/data/users/default && chown -R zt:zt /app
VOLUME ["/app/data"]
USER zt
EXPOSE 9528

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:$PORT/healthz >/dev/null 2>&1 || exit 1

CMD ["node", "src/server.js"]
