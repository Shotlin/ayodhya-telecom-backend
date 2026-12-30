FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations
COPY assets ./assets
COPY seed ./seed
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8300
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8300/health || exit 1
CMD ["node", "src/server.ts"]
