FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production DB_FILE=/data/app.db
VOLUME /data
EXPOSE 3000
CMD ["npm", "start"]
