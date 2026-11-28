# 零依赖，镜像也就一个 node 运行时
FROM node:20-alpine

WORKDIR /app
COPY server.js ws.js package.json ./
COPY shared ./shared
COPY public ./public

ENV PORT=8080
ENV HOST=0.0.0.0
EXPOSE 8080

CMD ["node", "server.js"]
