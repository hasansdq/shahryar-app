interface OpenAIChatConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
}

interface OpenAIChatResponse {
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  model?: string;
}

/** These families may spend output tokens on reasoning and reject temperature. */
export function isReasoningChatModel(model: string): boolean {
  const gpt = model.match(/(?:^|:)gpt-(\d+)(?:[.-]|$)/i);
  return gpt ? Number(gpt[1]) >= 5 : /(?:^|:)o\d+(?:[-:]|$)/i.test(model);
}

/** Shared transport for both the admin connection test and actual conversations. */
export async function requestOpenAIChat(
  cfg: OpenAIChatConfig,
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
  opts: { temperature?: number; maxTokens?: number },
  timeoutMs: number
): Promise<OpenAIChatResponse> {
  const officialOpenAI = new URL(cfg.baseUrl).hostname === "api.openai.com";
  const payload: {
    model: string;
    messages: typeof messages;
    temperature?: number;
    max_tokens?: number;
    max_completion_tokens?: number;
  } = {
    model: cfg.model,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  };
  const limit = Math.min(opts.maxTokens ?? 4096, cfg.maxTokens);
  if (officialOpenAI) payload.max_completion_tokens = limit;
  else payload.max_tokens = limit; // Preserve other OpenAI-compatible providers.
  if (!isReasoningChatModel(cfg.model)) payload.temperature = opts.temperature ?? 0.8;

  // Parameter corrections share one deadline; never retry a completed generation,
  // rate limit, authentication failure, network error, or arbitrary HTTP error.
  const signal = AbortSignal.timeout(timeoutMs);
  for (let retry = 0; ; retry++) {
    const res = await fetch(`${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(payload),
      signal,
    });
    if (res.ok) return (await res.json()) as OpenAIChatResponse;

    const body = await res.text().catch(() => "");
    if (res.status === 400 && retry < 2) {
      let error: { param?: unknown; message?: unknown } | undefined;
      try { error = JSON.parse(body)?.error; } catch { /* Non-JSON errors are not retried. */ }
      const message = typeof error?.message === "string" ? error.message : "";
      if (/unsupported|not supported|unrecognized|unknown/i.test(message)) {
        if (error?.param === "max_tokens" && payload.max_tokens !== undefined && /\bmax_completion_tokens\b/.test(message)) {
          payload.max_completion_tokens = payload.max_tokens;
          delete payload.max_tokens;
          continue;
        }
        if (error?.param === "temperature" && payload.temperature !== undefined) {
          delete payload.temperature;
          continue;
        }
      }
    }
    throw new Error(`custom-api ${res.status}: ${body.slice(0, 300)}`);
  }
}
