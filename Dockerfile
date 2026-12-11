# Spracherkennung für Sprachnachrichten: whisper.cpp (https://github.com/ggml-org/whisper.cpp), lokal und ohne Cloud.
# Version fest, damit Builds reproduzierbar bleiben.
FROM debian:trixie-slim AS whisper
ARG WHISPER_CPP_VERSION=v1.9.6
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 -b ${WHISPER_CPP_VERSION} https://github.com/ggml-org/whisper.cpp /src \
 && cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DWHISPER_BUILD_TESTS=OFF \
 && cmake --build /build -j"$(nproc)" --target whisper-cli \
 && install -m 755 /build/bin/whisper-cli /usr/local/bin/whisper-cli

# Modell von der offiziellen Quelle aus whisper.cpp/models/download-ggml-model.sh.
# "small" (~466 MB) ist ein guter Kompromiss für Deutsch auf CPU; andere: base, medium, large-v3-turbo.
FROM debian:trixie-slim AS whisper-model
ARG WHISPER_MODEL=small
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /opt/whisper && curl -fL --retry 3 -o /opt/whisper/ggml-${WHISPER_MODEL}.bin \
    https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${WHISPER_MODEL}.bin

# Node 26 = aktuelle Active LTS (https://nodejs.org/en/about/previous-releases), Debian 13 "trixie"
FROM node:26-trixie-slim
ARG WHISPER_MODEL=small
WORKDIR /app
ENV NODE_ENV=production \
    PRINCE_HOME=/app \
    CLAUDE_CONFIG_DIR=/app/data/claude
# Sicherheitsupdates des Basis-Images sofort einspielen, nicht erst beim nächsten Image-Release
# ffmpeg wandelt WhatsApp-Sprachnachrichten (OGG/Opus) in WAV, libgomp1 braucht whisper-cli.
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends ffmpeg libgomp1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=whisper /usr/local/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper-model /opt/whisper /opt/whisper
ENV WHISPER_MODEL=/opt/whisper/ggml-${WHISPER_MODEL}.bin
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# Shop-Browser: Chromium Headless Shell passend zur playwright-core-Version, samt Systembibliotheken
# (https://playwright.dev/docs/browsers). Ohne Browser bauen (kleineres Image): --build-arg WITH_BROWSER=0
ARG WITH_BROWSER=1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN if [ "$WITH_BROWSER" = 1 ]; then node_modules/.bin/playwright-core install --with-deps --only-shell chromium \
      && rm -rf /var/lib/apt/lists/* /tmp/*; fi
# npm wird zur Laufzeit nicht gebraucht; entfernen verkleinert die Angriffsfläche (npm bringt eigene Pakete wie tar mit)
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY src ./src
COPY agents ./agents.default
# Agents liegen im Volume, damit Änderungen per Chat einen Neustart überleben.
CMD ["sh", "-c", "[ -d agents ] && [ \"$(ls -A agents)\" ] || { mkdir -p agents && cp -n agents.default/*.md agents/; }; exec node_modules/.bin/tsx src/main.ts"]
