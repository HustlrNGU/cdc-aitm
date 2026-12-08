FROM mcr.microsoft.com/playwright:v1.45.0-noble

WORKDIR /app

COPY package*.json ./

RUN npm install

COPY . .

ENV NODE_ENV=production

CMD ["npm", "start"]
