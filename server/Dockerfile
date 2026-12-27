FROM node:22-bookworm-slim

WORKDIR /app

ENV MEDIASOUP_WORKER_BIN=/opt/mediasoup/mediasoup-worker

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci

COPY scripts ./scripts
RUN node scripts/fetch-worker.mjs

COPY . .
RUN npm run build

EXPOSE 7880
EXPOSE 10000-10100/udp

CMD ["npm", "start"]
