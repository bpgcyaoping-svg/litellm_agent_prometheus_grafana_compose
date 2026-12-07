/**
 * LiteLLM 网关客户端。
 * Agent 通过 GATEWAY_BASE_URL + GATEWAY_API_KEY 调用网关。
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatCompletionResponse {
  choices: Array<{
    message: { role: string; content: string };
    finish_reason: string;
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  model: string;
}

const GATEWAY_BASE_URL = (process.env.GATEWAY_BASE_URL ?? "http://gateway:4000").replace(/\/+$/, "");
const GATEWAY_API_KEY = process.env.GATEWAY_API_KEY ?? "";
const GATEWAY_MODEL_ID = process.env.GATEWAY_MODEL_ID ?? "deepseek-flash";
const REQUEST_TIMEOUT_MS = Number(process.env.AGENT_GATEWAY_TIMEOUT_MS ?? 120_000);

/** 调用 LiteLLM 的 /v1/chat/completions */
export async function chatCompletion(
  messages: ChatMessage[],
  model?: string,
  maxTokens = 1024,
): Promise<ChatCompletionResponse> {
  const url = `${GATEWAY_BASE_URL}/v1/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
      },
      body: JSON.stringify({
        model: model ?? GATEWAY_MODEL_ID,
        messages,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Gateway ${response.status}: ${body}`);
    }

    return (await response.json()) as ChatCompletionResponse;
  } finally {
    clearTimeout(timer);
  }
}

/** 检查网关健康状态 */
export async function healthCheck(): Promise<boolean> {
  try {
    const response = await fetch(`${GATEWAY_BASE_URL}/health/liveliness`);
    return response.ok;
  } catch {
    return false;
  }
}
