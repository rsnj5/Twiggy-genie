import { config } from "../config.js";

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
// extra_content carries provider data that must be echoed back (Gemini 3 thought_signature).
export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string }; extra_content?: unknown }
export interface ToolDef { type: "function"; function: { name: string; description?: string; parameters: unknown } }
export interface Usage { prompt_tokens: number; completion_tokens: number }

/**
 * Streams one completion from any OpenAI-compatible endpoint (Groq, Gemini, OpenRouter, OpenAI...).
 * Calls onText for each content delta and returns the assembled message + usage.
 */
export async function streamCompletion(
  messages: ChatMessage[],
  tools: ToolDef[],
  onText: (delta: string) => void,
  signal?: AbortSignal,
): Promise<{ content: string; tool_calls: ToolCall[]; usage: Usage }> {
  if (!config.llm.apiKey) throw new Error("LLM is not configured (set LLM_API_KEY)");
  const body = JSON.stringify({
    model: config.llm.model,
    messages,
    tools,
    tool_choice: "auto",
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true },
  });
  let res: Response | null = null;
  let errText = "";
  const MAX_ATTEMPTS = 6;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.llm.apiKey}` },
      body,
      signal,
    });
    if (res.ok) break;
    errText = await res.text().catch(() => "");
    if (res.status !== 429 && res.status < 500) break;
    if (attempt === MAX_ATTEMPTS - 1) break;
    // Honour the provider's hint: Retry-After header, or Gemini's "retryDelay": "33s" in the body.
    const hinted = Number(res.headers.get("retry-after")) || Number(errText.match(/"retryDelay":\s*"(\d+(?:\.\d+)?)s"/)?.[1]);
    const waitS = Math.min(hinted || 2 ** attempt * 2, 60);
    await new Promise((r) => setTimeout(r, waitS * 1000));
  }
  if (!res || !res.ok || !res.body) throw new Error(`LLM error ${res?.status}: ${errText.slice(0, 300)}`);

  let content = "";
  const calls: { id: string; name: string; args: string; extra?: unknown }[] = [];
  let usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let chunk: any;
      try { chunk = JSON.parse(data); } catch { continue; }
      if (chunk.usage) {
        // Thinking tokens are billed as output; some providers only include them in total_tokens.
        const p = chunk.usage.prompt_tokens ?? 0;
        const c = Math.max(chunk.usage.completion_tokens ?? 0, (chunk.usage.total_tokens ?? 0) - p);
        usage = { prompt_tokens: p, completion_tokens: c };
      }
      if (chunk.x_groq?.usage) usage = { prompt_tokens: chunk.x_groq.usage.prompt_tokens, completion_tokens: chunk.x_groq.usage.completion_tokens };
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (typeof delta.content === "string" && delta.content) {
        content += delta.content;
        onText(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: "", name: "", args: "" };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].args += tc.function.arguments;
        if (tc.extra_content) calls[i].extra = tc.extra_content;
      }
    }
  }
  if (!usage.prompt_tokens) {
    // Provider didn't report usage: estimate (~4 chars/token) so cost numbers are never silently zero.
    usage = { prompt_tokens: Math.ceil(JSON.stringify(messages).length / 4), completion_tokens: Math.ceil((content.length + calls.reduce((a, c) => a + c.args.length, 0)) / 4) };
  }
  return {
    content,
    tool_calls: calls.filter(Boolean).map((c, i) => ({ id: c.id || `call_${i}_${Date.now()}`, type: "function", function: { name: c.name, arguments: c.args || "{}" }, ...(c.extra ? { extra_content: c.extra } : {}) })),
    usage,
  };
}

export function costUsd(u: Usage) {
  return (u.prompt_tokens * config.llm.priceInPerM + u.completion_tokens * config.llm.priceOutPerM) / 1_000_000;
}
