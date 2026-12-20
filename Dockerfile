# ServiceHub API — multi-stage build.  docker build -t servicehub-api .
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build

FROM node:22-alpine AS run
ENV NODE_ENV=production
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/src/generated ./dist/generated
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/prisma7.config.ts ./
USER app
EXPOSE 5100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:${PORT:-5100}/api/v1/health/ready || exit 1
# migrations are run as a separate release step:  docker run --rm --env-file .env servicehub-api npx prisma migrate deploy --config prisma7.config.ts
CMD ["node", "dist/server.js"]
