# Backend THLA MES. Build từ thư mục /opt/mes (context ../.. trong docker-compose.yml).
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends tzdata \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    TZ=Asia/Ho_Chi_Minh \
    UV_THREADPOOL_SIZE=8

WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY backend/ ./

# /api/health đọc commit từ .git/HEAD — image không chép .git nên ghi commit vào đó lúc build.
ARG GIT_COMMIT=khong-ro
RUN mkdir -p .git /data/uploads \
 && echo "$GIT_COMMIT" > .git/HEAD \
 && chown -R node:node /data/uploads

USER node
EXPOSE 5000
# 1 tiến trình (xem ecosystem.config.js: cache + job nằm trong RAM tiến trình — đừng chạy nhiều bản).
CMD ["node", "--max-old-space-size=1536", "src/index.js"]
