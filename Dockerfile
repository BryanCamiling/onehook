FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
# Only needed for Postgres storage (DATABASE_URL). SQLite mode uses nothing outside Node itself.
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js ./
COPY src ./src
COPY public ./public

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data

RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1

CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
