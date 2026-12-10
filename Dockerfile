# Node 26 = aktuelle Active LTS (https://nodejs.org/en/about/previous-releases), Debian 13 "trixie"
FROM node:26-trixie-slim
WORKDIR /app
ENV NODE_ENV=production \
    PRINCE_HOME=/app \
    CLAUDE_CONFIG_DIR=/app/data/claude
# Sicherheitsupdates des Basis-Images sofort einspielen, nicht erst beim nächsten Image-Release
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# npm wird zur Laufzeit nicht gebraucht; entfernen verkleinert die Angriffsfläche (npm bringt eigene Pakete wie tar mit)
RUN npm ci --omit=dev && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY src ./src
COPY agents ./agents.default
# Agents liegen im Volume, damit Änderungen per Chat einen Neustart überleben.
CMD ["sh", "-c", "[ -d agents ] && [ \"$(ls -A agents)\" ] || { mkdir -p agents && cp -n agents.default/*.md agents/; }; exec node_modules/.bin/tsx src/main.ts"]
