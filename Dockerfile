# PrimeMarket Pay — ONE backend service (ingress + API + worker).
# The web app deploys separately on Vercel; this image is backend only.
# NOTE: packages/worker MUST be named in the tsc build — the API loads
# it via dynamic import, so tsc -b packages/service alone never emits
# worker/dist and the deployed worker silently never runs (audit
# 2026-12-25). apps/web/package.json is deliberately NOT copied:
# copying it makes npm install the whole Next.js tree (678MB image
# for a ~9MB backend); npm ci tolerates the absent workspace dir.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY tsconfig.json tsconfig.base.json ./
RUN npm ci --ignore-scripts
RUN npx tsc -b packages/worker packages/service
RUN npm prune --omit=dev --ignore-scripts
RUN find packages -name '*.bak' -delete

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/health" || exit 1
CMD ["node", "packages/service/dist/main.js"]
