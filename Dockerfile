# Node 26 = aktuelle Active-LTS (https://nodejs.org/en/about/previous-releases), Debian 13 "trixie"
FROM node:26-trixie-slim
WORKDIR /app
ENV NODE_ENV=production \
    PRINCE_HOME=/app \
    CLAUDE_CONFIG_DIR=/app/data/claude
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY agents ./agents.default
# Agents liegen im Volume, damit Änderungen per Chat einen Neustart überleben.
CMD ["sh", "-c", "[ -d agents ] && [ \"$(ls -A agents)\" ] || { mkdir -p agents && cp -n agents.default/*.md agents/; }; exec npx tsx src/main.ts"]
