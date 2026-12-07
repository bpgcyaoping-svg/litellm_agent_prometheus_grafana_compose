/**
 * PI Agent 简化 HTTP 服务入口。
 *
 * 实现四个核心接口：
 *   GET  /health              → 200 {status:"ok"}
 *   GET  /metrics             → Prometheus 文本格式
 *   POST /v1/runs             → 202 {run_id, status:"queued"} 并后台执行
 *   GET  /v1/runs/{run_id}    → 返回运行状态和结果
 *
 * 后台执行流程：
 *   queued → running → completed / failed
 *   完成后 output 非空（成功）或 error 有值（失败）。
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

import { chatCompletion, healthCheck as gatewayHealth } from "./gateway-client.ts";
import { metrics } from "./metrics.ts";
import { RunStore, type Run } from "./runs.ts";

const PORT = Number(process.env.AGENT_PORT ?? 8080);
const RUNS_DIR = process.env.AGENT_RUNS_DIR ?? join(process.cwd(), "runs");
const PLATFORM_API_KEYS = (process.env.PLATFORM_API_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const GATEWAY_BASE_URL = process.env.GATEWAY_BASE_URL ?? "http://gateway:4000";

const store = new RunStore(RUNS_DIR);
metrics.set("agent_up", 1, { service: "agent" });

// ------------------------------------------------------------------ 工具函数

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = `${JSON.stringify(body, null, 2)}\n`;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw);
}

/** 简易 API Key 鉴权：Bearer <key>，匹配 PLATFORM_API_KEYS 中的任何一个。 */
function authenticate(authorization: string | undefined): boolean {
  if (!PLATFORM_API_KEYS.length) return true;
  if (!authorization?.startsWith("Bearer ")) return false;
  const key = authorization.slice(7).trim();
  return PLATFORM_API_KEYS.some((k) => k && key === k.split(":")[0]);
}

// ------------------------------------------------------------------ 运行执行

async function executeRun(run: Run): Promise<void> {
  const startedAt = Date.now();
  store.update(run.run_id, {
    status: "running",
    started_at: new Date().toISOString(),
  });
  metrics.set("agent_runs_in_flight", countRunning(), { service: "agent" });

  try {
    // 单轮模型调用（简化 agent 执行链路）
    const response = await chatCompletion([
      { role: "system", content: "你是一个有用的 AI 助手。请简洁回答。" },
      { role: "user", content: run.input },
    ]);

    const output = response.choices?.[0]?.message?.content ?? "";
    const duration = Date.now() - startedAt;

    store.update(run.run_id, {
      status: "completed",
      output,
      ended_at: new Date().toISOString(),
      duration_ms: duration,
    });

    metrics.inc("agent_runs_total", { outcome: "completed", tenant: run.tenant });
    metrics.observe("agent_run_duration_ms", duration, { outcome: "completed" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const duration = Date.now() - startedAt;

    store.update(run.run_id, {
      status: "failed",
      error: message,
      ended_at: new Date().toISOString(),
      duration_ms: duration,
    });

    metrics.inc("agent_runs_total", { outcome: "failed", tenant: run.tenant });
    metrics.observe("agent_run_duration_ms", duration, { outcome: "failed" });
  } finally {
    metrics.set("agent_runs_in_flight", countRunning(), { service: "agent" });
  }
}

function countRunning(): number {
  let n = 0;
  for (const run of store.list()) if (run.status === "running") n++;
  return n;
}

// ------------------------------------------------------------------ 路由

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const path = url.pathname;

  // --- 公开端点 ---
  if (req.method === "GET" && path === "/health") {
    const gwHealthy = await gatewayHealth();
    json(res, 200, {
      status: "ok",
      service: "agent",
      gateway: gwHealthy ? "reachable" : "unreachable",
      runs_dir: RUNS_DIR,
      in_flight: countRunning(),
    });
    return;
  }

  if (req.method === "GET" && path === "/metrics") {
    const body = metrics.render();
    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
    res.end(body);
    return;
  }

  // --- 需鉴权端点 ---
  if (!authenticate(req.headers["authorization"] as string | undefined)) {
    json(res, 401, { error: "UNAUTHENTICATED", message: "缺少或无效的 API Key" });
    return;
  }

  // POST /v1/runs → 创建并后台执行
  if (req.method === "POST" && path === "/v1/runs") {
    const body = (await readBody(req)) as Record<string, unknown>;
    const input = typeof body.input === "string" ? body.input.trim() : "";
    const tenant = typeof body.tenant === "string" ? body.tenant.trim() : "default";

    if (!input) {
      json(res, 400, { error: "INVALID_ARGUMENT", message: "input 必填" });
      return;
    }

    const run_id = randomUUID();
    const run = store.create(run_id, input, tenant);

    // 异步执行，立即返回 202
    void executeRun(run);

    json(res, 202, {
      run_id,
      status: run.status, // "queued"
      created_at: run.created_at,
      output: null,
    });
    return;
  }

  // GET /v1/runs → 列表
  if (req.method === "GET" && path === "/v1/runs") {
    json(res, 200, { items: store.list() });
    return;
  }

  // GET /v1/runs/{run_id} → 查询状态
  const runMatch = /^\/v1\/runs\/([^/]+)$/.exec(path);
  if (runMatch && req.method === "GET") {
    const run = store.get(decodeURIComponent(runMatch[1]));
    if (!run) {
      json(res, 404, { error: "RUN_NOT_FOUND", message: "没有这次运行" });
      return;
    }
    json(res, 200, {
      run_id: run.run_id,
      status: run.status,
      tenant: run.tenant,
      input: run.input,
      output: run.output,
      error: run.error,
      created_at: run.created_at,
      started_at: run.started_at,
      ended_at: run.ended_at,
      duration_ms: run.duration_ms,
    });
    return;
  }

  json(res, 404, { error: "NOT_FOUND", message: `没有这个路由：${req.method} ${path}` });
}

// ------------------------------------------------------------------ 启动

const server = createServer((req, res) => {
  route(req, res).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[agent] ${req.method} ${req.url} failed: ${message}`);
    json(res, 500, { error: "INTERNAL", message: "服务内部错误" });
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[agent] listening on 0.0.0.0:${PORT} · gateway=${GATEWAY_BASE_URL} · runs_dir=${RUNS_DIR}`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
