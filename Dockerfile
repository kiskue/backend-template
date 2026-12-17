# An alternative to PM2. Start the same image several times with another command:
#   API         node dist/main-api.js        (default)
#   worker      node dist/main-worker.js
# Mount volumes on /app/storage and /app/secrets. Everything else is in docs/deploy.md, also the commands to run
# before a new version starts.
FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
ARG COMMIT=unknown
ENV NODE_ENV=production
WORKDIR /app
RUN echo "{\"commit\":\"${COMMIT}\"}" > release.json && mkdir storage secrets && chown node:node storage secrets && chmod 700 secrets
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
USER node
EXPOSE 4000
# Only the API answers requests. The other commands are healthy as long as they run.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s \
  CMD ["node", "-e", "if (!require('fs').readFileSync('/proc/1/cmdline', 'utf8').includes('main-api')) process.exit(0); fetch(`http://127.0.0.1:${process.env.PORT || 4000}/health/live`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--enable-source-maps", "dist/main-api.js"]
