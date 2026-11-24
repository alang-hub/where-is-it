# 用 Node 24 官方镜像：内置 node:sqlite，无需任何原生编译
FROM node:24-alpine

WORKDIR /app

# 先只拷依赖清单，利用镜像层缓存
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY tsconfig.json ./

# 数据目录（挂载卷）
RUN mkdir -p /data
ENV DATA_DIR=/data
ENV PORT=3000
ENV NODE_ENV=production

EXPOSE 3000

# 用非 root 用户跑
RUN addgroup -g 1001 -S app && adduser -S app -u 1001 && chown -R app:app /app /data
USER app

# 直接跑 TS：Node 24 原生支持类型剥离
CMD ["node", "src/index.ts"]
