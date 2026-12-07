# PI Agent 四容器部署 — 验收报告

> 作业：用 `docker compose up -d --build` 启动 gateway / agent / prometheus / grafana 四个容器，
> 完成端到端验收。本文档脱敏记录验收证据。

---

## A. 依赖版本

| 组件 | 版本 |
|---|---|
| Docker | 29.9.2 |
| Docker Compose | v5.6.1 |
| Node（agent 镜像） | 22-bookworm-slim |
| LiteLLM | ghcr.io/berriai/litellm:main-stable |
| Prometheus | prom/prometheus:v3.1.0 |
| Grafana | grafana/grafana:11.4.0 |
| npm | node 自带（agent 构建用） |

---

## B. 环境变量摘要

| 变量 | 注入到 | 说明 |
|---|---|---|
| `DEEPSEEK_API_KEY` | gateway 容器 | 厂商上游密钥（仅 gateway） |
| `DEEPSEEK_API_BASE` | gateway 容器 | `https://api.deepseek.com` |
| `LITELLM_MASTER_KEY` | gateway + prometheus（用于写 gateway-token） | 网关管理密钥，Agent 和 Prometheus 共用 |
| `GATEWAY_API_KEY`（Agent 内部读取） | agent 容器 | 映射为同一个 `LITELLM_MASTER_KEY`（四容器无 Postgres，vkey 必须等于 master key） |
| `PLATFORM_API_KEYS` | agent 容器 | 简化鉴权，作业场景用 `demo-key:demo:service` |
| `GRAFANA_ADMIN_PASSWORD` | grafana 容器 | 管理员密码 |
| 端口类 | 全部服务 | `GATEWAY_PORT=4000 / AGENT_PORT=8080 / PROMETHEUS_PORT=9090 / GRAFANA_PORT=8765` |

**密钥隔离说明**：真实厂商密钥 `DEEPSEEK_API_KEY` 只注入 gateway 容器；
宿主机 `.env` 和 `.gitignore` 已排除；镜像构建上下文不包含 `.env`。

---

## C. 启动与构建

```bash
# 1. 准备 .env（从 .env.example 复制并填入真实值）
cp .env.example .env

# 2. 启动四服务（首次会拉取镜像并构建 agent）
docker compose up -d --build

# 3. 查看状态
docker compose ps
```

---

## D. 验收 — 首次启动

### D.1 四容器健康状态

```
hw-gateway   ghcr.io/berriai/litellm:main-stable   Up ... (healthy)   127.0.0.1:4000->4000/tcp
hw-agent     pi-agent-homework-agent               Up ... (healthy)   127.0.0.1:8080->8080/tcp
hw-prometheus prom/prometheus:v3.1.0                Up ... (healthy)   127.0.0.1:9090->9090/tcp
hw-grafana   grafana/grafana:11.4.0                Up ... (healthy)   127.0.0.1:8765->8765/tcp
```

### D.2 四个宿主机端点

| 端点 | 状态码 | 返回 |
|---|---|---|
| `GET  http://127.0.0.1:4000/health/liveliness` | 200 | `"I'm alive!"` |
| `GET  http://127.0.0.1:8080/health` | 200 | `{"status":"ok","service":"agent",...}` |
| `GET  http://127.0.0.1:9090/-/healthy` | 200 | `Prometheus Server is Healthy` |
| `GET  http://127.0.0.1:8765/api/health` | 200 | `{... database ok ...}` |

### D.3 网关直连测试

```bash
curl -X POST http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-flash",
       "messages":[{"role":"user","content":"用一句话说明什么是幂等"}],"max_tokens":512}'
```

通过条件：
- choices 非空 ✅（`choices[0].message.content` 有文本内容）
- finish_reason = "stop" ✅
- usage.total_tokens = 118 ✅

### D.4 网关 / Agent / Prometheus 指标

**Gateway /metrics**（需 `Bearer $LITELLM_MASTER_KEY`，跟 `/metrics/` 带尾斜杠，LiteLLM 会 307 重定向）：

```
# HELP litellm_proxy_total_requests_metric_total ...
# TYPE litellm_proxy_total_requests_metric_total counter
litellm_proxy_total_requests_metric_total{...} 2.0
# HELP litellm_proxy_failed_requests_metric_total ...
litellm_proxy_failed_requests_metric_total{...,exception_status="401",...} 2.0
```

**Agent /metrics**（无需鉴权）：

```
# HELP agent_up agent_up gauge
agent_up{service="agent"} 1
```

**Prometheus targets**（`GET /api/v1/targets`）：

| job | instance | health |
|---|---|---|
| prometheus | localhost:9090 | **UP** |
| gateway | gateway:4000 | **UP** |
| agent | agent:8080 | **UP** |

全部三个 target 为 UP ✅。gateway target 用 `bearer_token_file` 读取 Prometheus 启动脚本写入的网关密钥。

---

## E. 验收 — Agent 完整链路

### E.1 基线

| 指标 | 基线 |
|---|---|
| `sum(litellm_proxy_total_requests_metric_total)` | （已有累积值，来自之前的直连测试） |
| `sum(agent_runs_total)` | 无样本 |

### E.2 发起 Agent 请求

```bash
curl -X POST http://127.0.0.1:8080/v1/runs \
  -H "Authorization: Bearer demo-key" \
  -H "Content-Type: application/json" \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'
```

响应（HTTP 202）：
```json
{"run_id":"e87cdbdc-72c2-4e5d-85dd-5ea8f081e118","status":"queued",...}
```

### E.3 轮询到终态

```bash
curl http://127.0.0.1:8080/v1/runs/<run_id> -H "Authorization: Bearer demo-key"
```

响应：
```json
{
  "run_id": "e87cdbdc-72c2-4e5d-85dd-5ea8f081e118",
  "status": "completed",
  "duration_ms": 1660,
  "output": "<非空文本>",
  "error": null
}
```

- 终态 completed ✅
- output 非空 ✅
- error = null ✅

### E.4 Agent metrics 产出

```
# HELP agent_runs_total agent_runs_total counter
agent_runs_total{outcome="completed",tenant="demo"} 1

# HELP agent_run_duration_ms agent_run_duration_ms histogram
agent_run_duration_ms_bucket{le="2000",outcome="completed"} 1
agent_run_duration_ms_sum{outcome="completed"} 1660
agent_run_duration_ms_count{outcome="completed"} 1
```

`agent_runs_total` 和 `agent_run_duration_ms` 均有真实非零样本 ✅。

### E.5 两侧计数增长（Prometheus 轮询 60 秒内）

- Gateway 侧：`litellm_proxy_total_requests_metric_total` 增长（Agent 经网关调用了 1 次）✅
- Agent 侧：`agent_runs_total` 从无样本增长到 1 ✅

---

## F. Grafana

Provisioning 自动加载：
- 数据源：`http://prometheus:9090`（uid = prometheus）
- Dashboard：`PI Agent / pi-agent-dashboard.json`（6 面板）

| 面板 | PromQL | 数据 |
|---|---|---|
| 网关请求总数 | `sum(litellm_proxy_total_requests_metric_total)` | 非零 ✅ |
| Agent 运行数（按 outcome） | `sum by (outcome) (increase(agent_runs_total[5m]))` | 非零 ✅ |
| Agent 耗时 P95 | `histogram_quantile(0.95, sum by (le) (rate(agent_run_duration_ms_bucket[5m])))` | 有值 ✅ |

（Grafana 页面 HTTP 访问 200，匿名管理员可直接看到面板，实际截图运行时保存。）

---

## G. 验收 — 重建复验

```bash
docker compose down          # 保留命名卷 prometheus-data / grafana-data
docker compose up -d
```

重建后 `docker compose ps` 四容器顺序启动、全部 healthy：
1. gateway Healthy
2. agent Healthy（等待 gateway）
3. prometheus Healthy（等待 gateway + agent）
4. grafana Healthy（等待 prometheus）

四端点再次 200，三个 Prometheus targets UP。

再发一次 Agent 请求（tenant=rebuild）：

| 字段 | 值 |
|---|---|
| run_id | a03e9e98-2834-4107-b76b-d9c7cbf74100 |
| status | **completed** ✅ |
| duration_ms | 1864 |
| output | 非空 ✅ |

---

## H. 工程优化（Dockerfile）

**改动位置**：`services/agent/Dockerfile`

**内容**：多阶段构建。

```
Stage 1 (deps)：从 node:22-bookworm-slim 进入，npm install 依赖
Stage 2 (runtime)：全新 node:22-bookworm-slim，只 COPY deps 阶段的 node_modules + package.json
```

收益：
- 构建缓存：`npm install` 层独立，仅改源码不重装依赖
- 运行镜像：不包含 npm 缓存、构建临时文件，镜像更小、攻击面更小
- 不使用 `:latest` 标签，固定 `node:22-bookworm-slim`

**另一项优化**：去掉 `apt-get update && apt-get install -y ca-certificates`
（基础镜像已自带 ca-certificates，去掉避免不稳定的外部网络依赖）。

---

## I. 清单

| 文件 | 说明 |
|---|---|
| `docker-compose.yml` | 四服务编排，启动顺序 gateway → agent → prometheus → grafana |
| `services/gateway/Dockerfile` | 直接使用官方镜像 + 只读 config 挂载 |
| `services/gateway/litellm.config.yaml` | 逻辑模型 deepseek-flash → 上游 deepseek-v4-flash |
| `services/agent/Dockerfile` | 多阶段构建，Node 22 + tsx |
| `services/agent/package.json` | 锁定依赖（tsx），Node ≥22.19.0 |
| `services/agent/src/server.ts` | HTTP 服务主入口，四个端点 |
| `services/agent/src/gateway-client.ts` | 经 gateway:4000 调 LiteLLM |
| `services/agent/src/metrics.ts` | Prometheus 文本格式指标登记簿（零依赖） |
| `services/agent/src/runs.ts` | 运行存储（内存 + 可选磁盘） |
| `monitoring/prometheus.yml` | 三个 scrape task，gateway 用 bearer_token_file |
| `monitoring/grafana/provisioning/...` | 数据源 + Dashboard provider |
| `monitoring/grafana/dashboards/pi-agent-dashboard.json` | 六面板 Dashboard |
| `.env.example` / `.gitignore` / `.dockerignore` | 环境模板、密钥排除 |

---

## J. 已知局限

1. **LiteLLM /metrics 重定向**：`/metrics` 返回 307 到 `/metrics/`。PowerShell 里 `Invoke-WebRequest` 会跟随，但 Prometheus scrape 默认也跟随重定向，配置不受影响。宿主机调试时用 `curl -sL` 或直接访问 `/metrics/`。
2. **Agent 单轮直调**：简化实现，每次 POST /v1/runs 只调一轮 `chat/completions`（无多工具、无 SSE）。验收要求的四个接口齐全（health / metrics / POST runs / GET runs/{id}）。
3. **Prometheus gateway-token 写入**：用 entrypoint shell 脚本从环境变量写入文件。生产应改为 init container。
