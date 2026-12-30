FROM node:24-alpine
WORKDIR /app
COPY game/ ./game/
COPY ws/ ./ws/
COPY server.js store.js package.json ./
USER node
CMD ["node","server.js"]
