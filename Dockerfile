FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY LICENSE README.md ./
EXPOSE 8080
CMD ["node", "src/server.js"]
