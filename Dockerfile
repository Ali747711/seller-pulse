FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install -g pnpm@10.34.9

FROM base AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/tsconfig.json ./apps/api/
COPY apps/worker/package.json apps/worker/tsconfig.json ./apps/worker/
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/observability/package.json packages/observability/tsconfig.json ./packages/observability/
COPY packages/db/package.json packages/db/tsconfig.json ./packages/db/
COPY packages/naver/package.json packages/naver/tsconfig.json ./packages/naver/
COPY packages/coupang/package.json packages/coupang/tsconfig.json ./packages/coupang/
COPY packages/llm/package.json packages/llm/tsconfig.json ./packages/llm/
COPY packages/notify/package.json packages/notify/tsconfig.json ./packages/notify/
COPY packages/secrets/package.json packages/secrets/tsconfig.json ./packages/secrets/
RUN pnpm install --frozen-lockfile
COPY apps ./apps
COPY packages ./packages
RUN pnpm build

FROM base AS prod-deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY packages/core/package.json ./packages/core/
COPY packages/observability/package.json ./packages/observability/
COPY packages/db/package.json ./packages/db/
COPY packages/naver/package.json ./packages/naver/
COPY packages/coupang/package.json ./packages/coupang/
COPY packages/llm/package.json ./packages/llm/
COPY packages/notify/package.json ./packages/notify/
COPY packages/secrets/package.json ./packages/secrets/
RUN pnpm install --frozen-lockfile --prod

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps ./apps
COPY --from=prod-deps /app/packages ./packages
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/worker/dist ./apps/worker/dist
COPY --from=build /app/packages/core/dist ./packages/core/dist
COPY --from=build /app/packages/observability/dist ./packages/observability/dist
COPY --from=build /app/packages/db/dist ./packages/db/dist
COPY --from=build /app/packages/db/migrations ./packages/db/migrations
COPY --from=build /app/packages/naver/dist ./packages/naver/dist
COPY --from=build /app/packages/coupang/dist ./packages/coupang/dist
COPY --from=build /app/packages/llm/dist ./packages/llm/dist
COPY --from=build /app/packages/notify/dist ./packages/notify/dist
COPY --from=build /app/packages/secrets/dist ./packages/secrets/dist
RUN chown -R node:node /app
USER node
EXPOSE 8080
CMD ["node", "apps/api/dist/main.js"]
