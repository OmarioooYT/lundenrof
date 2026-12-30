FROM node:24-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --ignore-scripts --no-audit --no-fund --no-save ws@8 && cp -R node_modules/ws ./ws
COPY game/ ./game/
COPY server.js store.js ./
RUN node -e "require('./ws'); require('./game/sim'); require('./store')"
USER node
CMD ["node","server.js"]
