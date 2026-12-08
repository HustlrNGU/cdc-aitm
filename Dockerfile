# Crypto.com AiTM drainer — Railway/Docker deployment
#
# Base: slim Node image (not the Playwright image) so the browser
# binaries always match whatever playwright version npm resolves —
# no image/package version coupling to maintain.
FROM node:22-slim

# Playwright's Chromium needs these OS libraries (fonts, ALSA,
# X11 bits, NSS). --with-deps installs them automatically below,
# but we run it as root in the build stage so no apt gymnastics here.
WORKDIR /app

# Install dependencies first — this layer caches across rebuilds
# as long as package.json/package-lock.json don't change.
COPY package*.json ./

RUN npm install

# Install the Chromium build matching the installed playwright
# version, plus its OS dependencies. This is the step the old
# Playwright base image used to provide — now it can never drift
# out of sync with package.json.
RUN npx playwright install --with-deps chromium

# Now the application code — changes here don't invalidate the
# expensive dependency layers above.
COPY . .

ENV NODE_ENV=production
ENV PORT=3000

# Railway injects PORT via env at runtime; npm start -> node server.js
EXPOSE 3000

CMD ["npm", "start"]
