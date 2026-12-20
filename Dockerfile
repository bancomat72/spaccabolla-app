FROM node:24-alpine
WORKDIR /app
COPY package.json server.js db.js ./
COPY public ./public
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 DATABASE_PATH=/data/spaccabolla.db
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
VOLUME ["/data"]
CMD ["node", "server.js"]
