FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN apk add --no-cache tzdata && npm ci --omit=dev && npm cache clean --force
COPY . .
ENV NODE_ENV=production DB_PATH=/app/data/clinic.db
# run as the unprivileged "node" user (uid 1000), never as root
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
VOLUME /app/data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:3000/api/config >/dev/null || exit 1
CMD ["node", "--no-warnings", "src/server.js"]
