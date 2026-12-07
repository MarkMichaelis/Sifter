# Sifter Cloud Run service
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/gmail/package.json packages/gmail/
COPY packages/ai/package.json packages/ai/
COPY packages/app/package.json packages/app/
COPY packages/sheets/package.json packages/sheets/
COPY packages/service/package.json packages/service/
RUN npm ci
COPY packages/core packages/core
COPY packages/gmail packages/gmail
COPY packages/ai packages/ai
COPY packages/app packages/app
COPY packages/sheets packages/sheets
COPY packages/service packages/service
RUN npx tsc -b packages/core packages/gmail packages/ai packages/app packages/sheets packages/service && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/core/package.json packages/core/
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/gmail/package.json packages/gmail/
COPY --from=build /app/packages/gmail/dist packages/gmail/dist
COPY --from=build /app/packages/ai/package.json packages/ai/
COPY --from=build /app/packages/ai/dist packages/ai/dist
COPY --from=build /app/packages/app/package.json packages/app/
COPY --from=build /app/packages/app/dist packages/app/dist
COPY --from=build /app/packages/sheets/package.json packages/sheets/
COPY --from=build /app/packages/sheets/dist packages/sheets/dist
COPY --from=build /app/packages/service/package.json packages/service/
COPY --from=build /app/packages/service/dist packages/service/dist
USER node
EXPOSE 8080
CMD ["node", "packages/service/dist/index.js"]
