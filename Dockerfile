FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && install -d -m 0700 -o node -g node /var/lib/mattermost-readonly-mcp
COPY src/ ./src/

ENV NODE_ENV=production \
    MCP_HOST=0.0.0.0 \
    MCP_PORT=3000 \
    MM_STATE_DIR=/var/lib/mattermost-readonly-mcp
USER node
EXPOSE 3000
CMD ["node", "src/http.js"]
