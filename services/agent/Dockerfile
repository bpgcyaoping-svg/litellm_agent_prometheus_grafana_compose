# Agent 服务：Node 22 + tsx 直跑 TypeScript
# 多阶段构建：先装依赖，再复制源码，复用构建缓存
FROM node:22-bookworm-slim AS deps
WORKDIR /app

# 依赖层单独缓存：只改业务代码时不重装依赖
COPY services/agent/package.json services/agent/package.json
RUN cd services/agent && npm install --no-audit --no-fund --no-package-lock=false

# --- 最终镜像 ---
FROM node:22-bookworm-slim
WORKDIR /app

# 从 deps 阶段复制 node_modules 和 package.json
COPY --from=deps /app/services/agent/node_modules /app/services/agent/node_modules
COPY --from=deps /app/services/agent/package.json /app/services/agent/package.json

# 源码
COPY services/agent/tsconfig.json /app/services/agent/tsconfig.json
COPY services/agent/src /app/services/agent/src

# 运行目录
RUN mkdir -p /runs

ENV NODE_ENV=production \
    AGENT_PORT=8080 \
    AGENT_RUNS_DIR=/runs

EXPOSE 8080

# 健康检查
HEALTHCHECK --interval=15s --timeout=5s --retries=10 \
  CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" || exit 1

WORKDIR /app/services/agent
CMD ["node", "--import", "tsx", "src/server.ts"]
