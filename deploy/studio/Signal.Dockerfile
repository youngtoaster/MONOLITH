# Build from repository root. Supply an approved digest-pinned Node 24 image.
ARG NODE_IMAGE
FROM ${NODE_IMAGE}
WORKDIR /app
COPY package.json package-lock.json ./
RUN NODE_ENV=development npm ci --include=dev
COPY server.ts index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src
ARG STUDIO_DOMAIN
RUN test -n "$STUDIO_DOMAIN" && VITE_MONOLITH_STUDIO_URL="https://$STUDIO_DOMAIN" npm run build
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
USER 1000:1000
CMD ["node", "--import", "tsx", "server.ts"]
