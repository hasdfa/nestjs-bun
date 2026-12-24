FROM oven/bun:1.5.0-alpine AS dependencies
WORKDIR /app
# An archive is present only when testing an unpublished nestjs-bun.
COPY package.json bun.lock *.tgz ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.5.0-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=dependencies /app/node_modules ./node_modules
# Bun reads the decorator settings from tsconfig.json at runtime.
COPY package.json tsconfig.json schema.sql ./
COPY src ./src
USER bun
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --start-interval=1s \
  CMD ["bun", "-e", "process.exit((await fetch(`http://127.0.0.1:${process.env.PORT}/health`)).ok ? 0 : 1)"]
CMD ["bun", "src/main.ts"]
