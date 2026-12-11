# Tunako ID. Build context is this repository: `docker build -t ghcr.io/tunako-app/id .`
# It needs the @tunako/* packages from npm (package.json must name versions, not `file:` links).
# Behind a TLS-intercepting proxy, trust its CA from outside this file (a throwaway build context with
# the CA copied in): never bake a proxy or a CA into the committed image.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
# Only what runs: production dependencies, the compiled server, the migrations and the built SPA.
RUN npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5100
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/migrations migrations
COPY --from=build /app/web/dist web/dist
USER node
EXPOSE 5100
# The first admin is made from ID_ADMIN_EMAIL / ID_ADMIN_NAME when there is none (and the command says so
# when they are missing), then the server starts. A container must listen on all interfaces: HOST above.
CMD ["sh", "-c", "node dist/cli.js bootstrap-admin && exec node dist/main.js"]
