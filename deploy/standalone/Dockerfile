FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production IGL_ENV=production HOST=0.0.0.0 PORT=8801 IGL_DATABASE=/data/igl.sqlite IGL_BEHIND_TLS_PROXY=1
COPY --chown=node:node package.json ./
COPY --chown=node:node platform/api/schema.sql platform/api/schema.sql
COPY --chown=node:node platform/api/src platform/api/src
COPY --chown=node:node govgate govgate
COPY --chown=node:node gateway gateway
COPY --chown=node:node deploy/standalone deploy/standalone
RUN mkdir -p /data && chown node:node /data && chmod 0700 /data
USER node
VOLUME ["/data"]
EXPOSE 8801
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8801/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","deploy/standalone/server.mjs"]
