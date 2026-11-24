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
# 这里做三件事，都是被真实部署坑出来的：
#  1. 去掉 CRLF。仓库在 Windows 上 checkout 后 sh 脚本会变成 CRLF 结尾，
#     容器里报 "bad interpreter"，错误信息完全不提换行符，很难查。
#  2. 显式 chmod 755。如果构建上下文里的文件权限是 0（用某些 SFTP 客户端
#     上传时会发生），COPY 进来后再 chmod +x 只会得到 ---x--x--x，
#     连读都不行，报 Permission denied。
#  3. 属主归 app。
RUN mkdir -p /data/photos \
  && sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
  && chmod 755 /usr/local/bin/docker-entrypoint.sh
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
