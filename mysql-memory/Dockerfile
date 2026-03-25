FROM node:22-bookworm-slim
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 8091
CMD ["npm", "run", "start"]
