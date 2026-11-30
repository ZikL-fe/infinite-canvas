# 构建 VitePress 用户手册静态产物
FROM oven/bun:1.3.13 AS usedoc-build

WORKDIR /app/usedoc
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile --cache-dir=/root/.bun/install/cache
COPY . ./
RUN bun run build

# 运行镜像：使用 Nginx 托管纯静态文档站点
FROM nginx:1.27-alpine

COPY --from=usedoc-build /app/usedoc/.vitepress/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80
