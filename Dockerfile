# Sifter Cloud Run service
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/service/package.json packages/service/
RUN npm ci
COPY packages/core packages/core
COPY packages/service packages/service
RUN npx tsc -b packages/core packages/service && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/core/package.json packages/core/
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/service/package.json packages/service/
COPY --from=build /app/packages/service/dist packages/service/dist
USER node
EXPOSE 8080
CMD ["node", "packages/service/dist/index.js"]
