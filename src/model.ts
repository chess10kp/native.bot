// Model drivers. The OpenAI-compatible driver works with any chat-completions
// endpoint (OpenRouter, DeepSeek, a local server). No xAI endpoint is
// configured by default; see plans/native-grok-bot/plan.md, Decisions.
// The OfflineDriver is deterministic and exists only for tests and the replay;
// it never touches the network.

import type { ChatMessage, Model, ModelReply } from "./types.ts";

export interface ModelConfig {
  baseUrl: string; // e.g. https://openrouter.ai/api/v1 or http://localhost:11434/v1
  apiKey: string;
  modelId: string;
}

export function modelFromEnv(env: NodeJS.ProcessEnv = process.env): Model | null {
  const baseUrl = env.MODEL_BASE_URL;
  const apiKey = env.MODEL_API_KEY ?? "";
  const modelId = env.MODEL_ID;
  if (!baseUrl || !modelId) return null;
  const url = new URL(baseUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new Error("Use an HTTPS model base URL or HTTP on loopback, without embedded credentials");
  }
  if (!local && !apiKey) throw new Error("Set MODEL_API_KEY for this provider");
  return new OpenAICompatibleModel({ baseUrl: url.href.replace(/\/+$/, ""), apiKey, modelId });
}

export class OpenAICompatibleModel implements Model {
  private readonly cfg: ModelConfig;

  constructor(cfg: ModelConfig) {
    this.cfg = cfg;
  }

  async complete(messages: ChatMessage[], maxOutputTokens: number): Promise<ModelReply> {
    const res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
      headers: {
        "content-type": "application/json",
        ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.cfg.modelId,
        messages,
        max_tokens: maxOutputTokens,
      }),
    });
    if (!res.ok) {
      throw new Error(`model call failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = body.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new Error("Provider returned no text");
    return {
      text,
      tokensIn: body.usage?.prompt_tokens ?? null,
      tokensOut: body.usage?.completion_tokens ?? null,
    };
  }
}

/**
 * Deterministic offline driver. It echoes the labeled request post ID so the
 * pipeline (assembly → draft → publish → idempotency) is verifiable without a
 * provider. Never used by the production run path.
 */
export class OfflineDriver implements Model {
  async complete(messages: ChatMessage[], _maxOutputTokens: number): Promise<ModelReply> {
    const envelope = messages.at(-1)?.content ?? "";
    const req = envelope.match(/request: \[([^\]]+)\]/);
    const triggerId = req?.[1] ?? "unknown";
    const hits = [...envelope.matchAll(/search hit \[([^\]]+)\]/g)].map((m) => m[1]);
    const answer = hits.length
      ? `[offline] answer to [${triggerId}]: per ${hits[0]}`
      : `[offline] answer to [${triggerId}]`;
    return {
      text: answer,
      tokensIn: Math.ceil(envelope.length / 4),
      tokensOut: Math.ceil(answer.length / 4),
    };
  }
}
