# Single-container Kestrel (Fly.io / Railway / any Docker host):
# builds the frontend, then serves UI + API from the control plane.
# Database is external Postgres (Neon/Supabase) via DATABASE_URL secret.
# Listens on $PORT (platforms inject it; falls back to 8080 locally).
#
# Required secrets (see docs/operations/single-container-deploy.md):
#   DATABASE_URL           Neon DIRECT (non-pooled) connection string
#   KESTREL_ENCRYPTION_KEY >= 32 chars
#   JWT_SECRET             >= 32 chars
#   KESTREL_CRON_SECRET    >= 32 chars
# Baked-in defaults (overridable at deploy): KESTREL_STORAGE=disabled,
# KESTREL_EXECUTION_MODE=persistent-workers, KESTREL_MIN_READY_WORKERS=0,
# DB_POOL_MAX=5, TRUST_PROXY=true.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Built-in JWT mode: no Supabase browser keys baked in (lib-supabase falls
# back to /api/auth/*). API is same-origin.
ENV VITE_API_BASE_URL=/api
RUN npm run build

FROM node:22-alpine
RUN apk add --no-cache docker-cli git ca-certificates
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server ./server
COPY worker ./worker
COPY db ./db
COPY scripts ./scripts
COPY --from=build /app/dist ./dist
RUN mkdir -p /var/lib/kestrel /var/lib/kestrel-worker && chown -R node:node /var/lib/kestrel /var/lib/kestrel-worker
ENV NODE_ENV=production \
    KESTREL_DATABASE=pg \
    KESTREL_STORAGE=disabled \
    KESTREL_SERVE_FRONTEND=true \
    KESTREL_EXECUTION_MODE=persistent-workers \
    KESTREL_MIN_READY_WORKERS=0 \
    DB_POOL_MAX=5 \
    PORT=8080 \
    TRUST_PROXY=true
# PORT=8080 is only the image default: platform runtime env (Railway injects
# $PORT; Fly sets it in fly.toml) overrides it, and the healthcheck reads the
# same variable, so local `docker run` without -e PORT stays coherent.
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/control-plane.mjs"]
