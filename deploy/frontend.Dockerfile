# Giao diện THLA MES: build React rồi phục vụ bằng nginx. Build từ thư mục /opt/mes (context ../..).
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
# RỖNG = gọi API cùng địa chỉ với trang (nginx chuyển vào backend) — xem src/services/apiGoc.js.
# File .env.production KHÔNG được chép vào (dockerignore) nên không bị ghi đè sang api-mes.
ENV REACT_APP_BASE_URL="" \
    GENERATE_SOURCEMAP=false
RUN npm run build

FROM nginx:1.27-alpine
COPY backend/deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/build /usr/share/nginx/html
RUN rm -f /usr/share/nginx/html/web.config
