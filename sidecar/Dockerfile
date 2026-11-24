# 用 Node 24 官方镜像：内置 node:sqlite，无需任何原生编译
FROM node:24-alpine

WORKDIR /app

# 先只拷依赖清单，利用镜像层缓存
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY tsconfig.json ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# 数据目录（挂载卷）
#
# 顺带把脚本里的 CRLF 去掉：如果这个仓库在 Windows 上 checkout
# （core.autocrlf=true），sh 脚本会变成 CRLF 结尾，容器里直接报
# "bad interpreter: no such file or directory"，而且错误信息完全不提换行符。
RUN mkdir -p /data/photos \
  && sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
  && chmod +x /usr/local/bin/docker-entrypoint.sh
ENV DATA_DIR=/data
ENV PORT=3000
ENV NODE_ENV=production

EXPOSE 3000

# 用非 root 用户跑
RUN addgroup -g 1001 -S app && adduser -S app -u 1001 && chown -R app:app /app /data
USER app

# 入口脚本会先检查数据目录可写性，不可写就带着明确提示退出，
# 而不是让服务带着坏掉的存储层跑起来（那样错误要等到拍照才暴露）
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]

# 直接跑 TS：Node 24 原生支持类型剥离
CMD ["node", "src/index.ts"]
