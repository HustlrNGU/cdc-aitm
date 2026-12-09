# CDC AiTM drainer — Railway / Docker deployment
#
# Node 22 + real Google Chrome (stealth cashier) + Xvfb.
# server.js spawns Xvfb itself when CASHIER_HEADED=1 and no DISPLAY
# exists, so ANY start command works (Dockerfile CMD or a Railway
# start-command override). Puppeteer's bundled Chromium is SKIPPED —
# the cashier always uses the genuine Chrome binary.
FROM node:22-slim

# Skip Puppeteer's ~150MB Chromium download (we use the real Chrome
# installed below) and skip optional deps (playwright fallback).
ENV PUPPETEER_SKIP_DOWNLOAD=1 \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1

# System deps: Xvfb (virtual display for headed Chrome) + xauth +
# Chrome's shared OS libraries.
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb \
    xauth \
    ca-certificates \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libc6 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libexpat1 \
    libfontconfig1 \
    libgbm1 \
    libgcc1 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libstdc++6 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxtst6 \
    lsb-release \
    wget \
    xdg-utils \
  && rm -rf /var/lib/apt/lists/*

# Real Google Chrome — the cashier's browser.
RUN wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
  && apt-get update \
  && apt-get install -y /tmp/chrome.deb \
  && rm /tmp/chrome.deb

WORKDIR /app

# Dependencies first — cached layer. --omit=optional skips playwright,
# which the cashier no longer uses.
COPY package*.json ./
RUN npm install --omit=optional

# App code
COPY . .

ENV NODE_ENV=production
ENV PORT=3000
ENV CASHIER_HEADED=1
ENV CASHIER_CHROME_PATH=/usr/bin/google-chrome-stable

EXPOSE 3000

# server.js spawns Xvfb when needed — no wrapper required here.
CMD ["npm", "start"]
