FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src/ ./src/
COPY plugins/ ./plugins/
COPY web/ ./web/

ENV PORT=9528
ENV HOST=0.0.0.0
EXPOSE 9528

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:$PORT/healthz >/dev/null 2>&1 || exit 1

CMD ["node", "src/server.js"]
