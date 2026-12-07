# PI Agent 四容器部署作业

用一份 `docker-compose.yml` 同时启动 LiteLLM 网关、PI Agent HTTP 服务、Prometheus 和 Grafana。
四服务都从宿主机 `http://127.0.0.1:<port>` 访问，容器之间用服务名互调。

```
                ┌──────────────┐
  浏览器/curl ──►│              │     容器内 compose 网络
                │  宿主机 127.0.0.1
                │              │
  ┌─────────────┤  :4000/gateway│◄── litellm.config.yaml（只读挂载）
  │             │  :8080/agent  │◄── gateway:4000, GATEWAY_API_KEY
  │             │  :9090/prom   │◄── gateway:4000 + agent:8080（抓取）
  │             │  :8765/graf   │◄── prometheus:9090（数据源）
  └─────────────┤              │
                └──────────────┘
```

---

## 一、快速开始

### 1. 填密钥

```bash
cp .env.example .env          # Windows: copy .env.example .env
```

`.env` 至少填这几个变量：

```
DEEPSEEK_API_KEY=xxx          # 厂商密钥（只进 gateway 容器）
LITELLM_MASTER_KEY=sk-local-...
GRAFANA_ADMIN_PASSWORD=xxx
PLATFORM_API_KEYS=demo-key:demo:service
```

> 四容器、无 Postgres：`LITELLM_VIRTUAL_KEY` 必须与 `LITELLM_MASTER_KEY` 相同，否则 Agent 调网关会 401。

### 2. 启动

```bash
docker compose up -d --build
docker compose ps            # 全部 healthy 就 OK
```

第一次启动要拉取三张大镜像并构建 Agent。Agent 用 `node:22-bookworm-slim` 多阶段构建。

### 3. 宿主机访问

| 服务 | 默认地址 |
|---|---|
| Gateway | http://127.0.0.1:4000 |
| Agent | http://127.0.0.1:8080 |
| Prometheus | http://127.0.0.1:9090 |
| Grafana | http://127.0.0.1:8765 |

端口被占就在 `.env` 改 `*_PORT`。例如 Eval 后端占了 8765，改 `GRAFANA_PORT=8766`。

### 4. 停止

```bash
docker compose down                # 保留 Prometheus / Grafana 数据卷
docker compose down -v             # 清空数据卷（彻底重来）
```

---

## 二、四服务职责

| 服务 | 镜像 / 构建 | 容器内端口 | 说明 |
|---|---|---|---|
| gateway | `ghcr.io/berriai/litellm:main-stable`（官方镜像） | 4000 | 逻辑模型 `deepseek-flash` → 上游 `deepseek-v4-flash`，`callbacks: [prometheus]` 开启 `/metrics` |
| agent | 本目录 `services/agent/Dockerfile`（多阶段） | 8080 | 监听 0.0.0.0，后台 async 执行，经 `http://gateway:4000` 调 LiteLLM |
| prometheus | `prom/prometheus:v3.1.0` | 9090 | 三抓取任务，gateway 需 Bearer token（启动脚本从 env 写入 `/etc/prometheus/gateway-token`） |
| grafana | `grafana/grafana:11.4.0` | 8765 | Provisioning 加载 Prometheus 数据源和 Dashboard，管理员密码 `GF_SECURITY_ADMIN_PASSWORD` |

启动顺序（`depends_on` + `condition: service_healthy`）：

```
gateway ──► agent ──► prometheus ──► grafana
```

Grafana 给了 20s 的 `start_period` 确保 init 完成。

---

## 三、Agent HTTP 接口

### `GET  /health` — 健康

```json
{"status":"ok","service":"agent","gateway":"reachable","in_flight":0}
```

### `POST /v1/runs` — 创建运行

```bash
curl -X POST http://127.0.0.1:8080/v1/runs \
  -H "Authorization: Bearer demo-key" \
  -H "Content-Type: application/json" \
  -d '{"input":"幂等是什么意思","tenant":"demo"}'
```

响应 `202 Accepted`：

```json
{"run_id":"...","status":"queued","created_at":"...","output":null}
```

后台执行完毕后 status 变为 `completed` 或 `failed`。

### `GET /v1/runs/{run_id}` — 查询

```bash
curl http://127.0.0.1:8080/v1/runs/<run_id> \
  -H "Authorization: Bearer demo-key"
```

运行状态机：

```
queued ──► running ──► completed / failed
```

### `GET /metrics` — Prometheus 指标

```bash
curl http://127.0.0.1:8080/metrics
```

输出真实 `agent_runs_total`、`agent_run_duration_ms`、`agent_up` 等指标，零第三方依赖（自带文本格式渲染）。

### 鉴权

`PLATFORM_API_KEYS` 格式为 `key:tenant:role` 的逗号分隔列表。上面四个端点中，`/health` 和 `/metrics` 公开；`/v1/runs*` 需 `Authorization: Bearer <key>`。

---

## 四、指标与 PromQL

### Agent 侧（`agent:8080/metrics`）

| 指标 | 类型 | 说明 |
|---|---|---|
| `agent_up` | Gauge | 服务存活，恒为 1 |
| `agent_runs_in_flight` | Gauge | 当前在途运行数 |
| `agent_runs_total` | Counter | 运行完成数，按 `outcome` + `tenant` 区分 |
| `agent_run_duration_ms` | Histogram | 单次运行耗时（毫秒），桶 `[100,500,1000,2000,5000,10000,30000,60000,120000]`，按 `outcome` 区分 |

常用 PromQL：

```promql
sum(agent_runs_total)                                    # 累计运行总数
sum by (outcome) (rate(agent_runs_total[5m]))            # 每秒完成率（按结果）
histogram_quantile(0.95, sum by (le) (rate(agent_run_duration_ms_bucket[5m])))  # P95 耗时 ms
agent_runs_in_flight                                     # 当前并发
```

### Gateway 侧（`gateway:4000/metrics/`）

由 LiteLLM 的 `callbacks: [prometheus]` 自动导出。真实指标名前缀 `litellm_`，例如：

```promql
litellm_proxy_total_requests_metric_total                 # 请求总数
litellm_proxy_failed_requests_metric_total                # 失败请求数
litellm_proxy_usage_stats_prompt_tokens_total             # 输入 token 累计
litellm_proxy_usage_stats_completion_tokens_total         # 输出 token 累计
```

抓取 gateway 时需要 Bearer token。LiteLLM `/metrics` 端点会 307 重定向到 `/metrics/`，Prometheus scrape 默认跟随重定向。

---

## 五、Prometheus 抓取

三任务（每 15s 抓取一次）：

| job | 目标 | 鉴权 |
|---|---|---|
| `prometheus` | `localhost:9090` | 无 |
| `gateway` | `gateway:4000` | `bearer_token_file: /etc/prometheus/gateway-token` |
| `agent` | `agent:8080` | 无 |

`gateway-token` 由 Prometheus entrypoint 从 `GATEWAY_TOKEN` 环境变量写入容器内（权限 600）。

查看 targets：

```bash
curl http://127.0.0.1:9090/api/v1/targets
# 期望 3 条记录 health: up
```

---

## 六、Grafana

- 地址：http://127.0.0.1:8765
- 默认匿名管理员（`GF_AUTH_ANONYMOUS_ENABLED=true`，`GF_AUTH_DISABLE_LOGIN_FORM=true`）
- Provisioning 自动加载：
  - 数据源：Prometheus → `http://prometheus:9090`（uid = `prometheus`）
  - Dashboard：`PI Agent` 文件夹下的 `pi-agent-dashboard.json`

Dashboard 六个面板：

| 面板 | PromQL |
|---|---|
| 网关请求总数 | `sum(litellm_proxy_total_requests_metric_total)` |
| 网关 Token 用量 | `sum(litellm_proxy_usage_stats_prompt_tokens_total + litellm_proxy_usage_stats_completion_tokens_total)` |
| Agent 运行数（按 outcome） | `sum by (outcome) (increase(agent_runs_total[5m]))` |
| Agent 运行耗时 P95 | `histogram_quantile(0.95, sum by (le) (rate(agent_run_duration_ms_bucket[5m])))` |
| Agent 在途运行 | `agent_runs_in_flight` |
| Prometheus Targets 状态 | `up` |

---

## 七、验收步骤

按作业指引：

1. **启动并检查四入口**
   ```bash
   docker compose up -d --build && docker compose ps
   curl http://127.0.0.1:4000/health/liveliness
   curl http://127.0.0.1:8080/health
   curl http://127.0.0.1:9090/-/healthy
   curl http://127.0.0.1:8765/api/health
   ```
   全部 200。

2. **网关直连测试 + 指标**
   ```bash
   curl -X POST http://127.0.0.1:4000/v1/chat/completions \
     -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
     -H "Content-Type: application/json" \
     -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"幂等"}],"max_tokens":512}'
   curl -sL -H "Authorization: Bearer $LITELLM_MASTER_KEY" http://127.0.0.1:4000/metrics/ | head
   curl http://127.0.0.1:8080/metrics
   curl http://127.0.0.1:9090/api/v1/targets
   ```

3. **Agent 完整链路**
   ```bash
   # 先记基线
   curl "http://127.0.0.1:9090/api/v1/query?query=sum(litellm_proxy_total_requests_metric_total)"
   curl "http://127.0.0.1:9090/api/v1/query?query=sum(agent_runs_total)"

   # 发请求
   curl -X POST http://127.0.0.1:8080/v1/runs \
     -H "Authorization: Bearer demo-key" \
     -H "Content-Type: application/json" \
     -d '{"input":"幂等是什么","tenant":"demo"}'
   # 拿到 run_id 后轮询到终态
   curl http://127.0.0.1:8080/v1/runs/<run_id> -H "Authorization: Bearer demo-key"

   # 等 15~30 秒让 Prometheus 抓到新数据，再看两侧计数
   curl "http://127.0.0.1:9090/api/v1/query?query=sum(litellm_proxy_total_requests_metric_total)"
   curl "http://127.0.0.1:9090/api/v1/query?query=sum(agent_runs_total)"
   ```

4. **重建复验**
   ```bash
   docker compose down && docker compose up -d
   # 重复步骤 1~3
   ```

完整输出见 [check.md](./check.md)。

---

## 八、卡住时从哪里查

| 现象 | 先做什么 |
|---|---|
| 容器启动失败 | `docker compose logs <service>` 看日志 |
| 宿主机访问 404 | 检查 `docker compose port <service>` 端口映射 |
| Agent 调网关 401 | 核对 `.env` 里 `LITELLM_MASTER_KEY` 与 `GATEWAY_API_KEY`（四容器无 PG 时必须相同） |
| Prometheus gateway target DOWN | 进 prometheus 容器 `cat /etc/prometheus/gateway-token` 看内容，或看 target 的 `lastError` 字段 |
| 容器内无法访问另一服务 | `docker exec -it hw-gateway wget -O- http://agent:8080/health` 测 compose 网络 |
| 模型返回空 | 看 `finish_reason`，如果是 `length` 说明预算耗尽 |

---

## 九、工程优化

**改动位置**：`services/agent/Dockerfile`

1. **多阶段构建**：`deps` 阶段单独缓存 `npm install`，仅改源码不重装依赖。
2. **去掉系统 apt-get**：`node:22-bookworm-slim` 自带 ca-certificates，避免不稳定外部网络依赖。
3. **固定 Node 版本**：用 `node:22-bookworm-slim`，不跟 `:latest` 漂移。

**改动位置**：`docker-compose.yml`

4. **Prometheus entrypoint 脚本**：用 `/bin/sh -c "..." exec ...` 把 token 写入文件再启动，比用额外 init container 轻量。
5. **`depends_on` + `condition: service_healthy`**：确保启动顺序 gateway → agent → prometheus → grafana，每个服务都要等依赖真的 healthy 才会启动。
6. **端口绑定 `127.0.0.1`**：四个服务都只绑 localhost，不对 Docker 网桥开放。
7. **镜像健康检查**：gateway 的健康检查用容器内 Python `urllib`，避免额外工具；agent 用 Node 自带 `fetch`。

**改动位置**：`services/agent/src/metrics.ts`

8. **零依赖 Prometheus 指标登记簿**：不引 `prom-client`，手写 Counter/Gauge/Histogram 三种类型 + OpenMetrics 文本格式输出，减少构建依赖体积。

---

## 十、目录树

```
homework/
├── docker-compose.yml
├── .env.example                 # 复制为 .env 后填真实值
├── .gitignore / .dockerignore
├── check.md                     # 验收报告（脱敏证据）
├── README.md
├── services/
│   ├── gateway/
│   │   ├── Dockerfile                  # 官方镜像 + 配置挂载
│   │   └── litellm.config.yaml         # 逻辑模型 → 上游 + prometheus callback
│   └── agent/
│       ├── package.json / tsconfig.json
│       ├── Dockerfile                  # 多阶段构建
│       └── src/
│           ├── server.ts               # HTTP 入口（health / metrics / runs）
│           ├── gateway-client.ts       # 调 LiteLLM 的 fetch 封装
│           ├── metrics.ts              # Prometheus 指标登记簿（零依赖）
│           └── runs.ts                 # 运行内存/磁盘存储
├── monitoring/
│   ├── prometheus.yml                  # 三 scrape task
│   └── grafana/
│       ├── provisioning/
│       │   ├── datasources/prometheus.yml
│       │   └── dashboards/provider.yml
│       └── dashboards/
│           └── pi-agent-dashboard.json # 6 面板
└── data/
    └── runs/                           # Agent 运行输出（挂载到 /runs）
```
