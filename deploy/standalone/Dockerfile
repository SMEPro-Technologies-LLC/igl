FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production IGL_ENV=production HOST=0.0.0.0 PORT=8801 IGL_DATABASE=/data/igl.sqlite IGL_BEHIND_TLS_PROXY=1
COPY --chown=node:node package.json ./
COPY --chown=node:node deploy/standalone/package*.json deploy/standalone/
RUN npm ci --prefix deploy/standalone --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node platform/api/schema.sql platform/api/schema.sql
COPY --chown=node:node platform/api/src platform/api/src
COPY --chown=node:node platform/ops/src/access.js platform/ops/src/finix.js platform/ops/src/billing.js platform/ops/src/
COPY --chown=node:node govgate/server.js govgate/server.js
COPY --chown=node:node gateway/*.mjs gateway/schema.sql gateway/commercial.sql gateway/openapi.json gateway/
COPY --chown=node:node deploy/standalone/*.mjs deploy/standalone/admin.html deploy/standalone/admin.css deploy/standalone/
RUN mkdir -p /data && chown node:node /data && chmod 0700 /data
USER node
VOLUME ["/data"]
EXPOSE 8801
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8801/v1/runtime/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","deploy/standalone/server.mjs"]
