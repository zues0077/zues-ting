FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src/ ./src/
COPY plugins/ ./plugins/

ENV PORT=9528
ENV HOST=0.0.0.0
EXPOSE 9528

CMD ["node", "src/server.js"]
