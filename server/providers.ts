import type { Provider } from "./config.js";

type Usage = { text: string; inputTokens: number; outputTokens: number };
export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> };
/** `args` is null when the model produced arguments that are not a JSON object. */
export type ToolCall = { id: string; name: string; args: Record<string, unknown> | null };
export type Step = Usage & { toolCalls: ToolCall[] };

export class ProviderError extends Error {
  constructor(message: string, public readonly uncertain: boolean) { super(message); }
}

function usageNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function objectArgs(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

async function post(provider: Provider, body: unknown): Promise<Record<string, unknown>> {
  const openaiCompatible = provider.name !== "anthropic";
  const url = provider.name === "ollama"
    ? `${provider.baseUrl}/chat/completions`
    : provider.name === "openai" ? "https://api.openai.com/v1/chat/completions" : "https://api.anthropic.com/v1/messages";
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (openaiCompatible) headers.authorization = ["Bearer", provider.key].join(" ");
  else { headers["x-api-key"] = provider.key; headers["anthropic-version"] = "2023-06-01"; }
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  } catch {
    throw new ProviderError("Provider request failed or timed out; its charge is unknown", true);
  }
  if (!response.ok) {
    // A provider can process a request even when a server-side error is returned.
    throw new ProviderError(`Provider returned HTTP ${response.status}`, response.status >= 500 || response.status === 408 || response.status === 429);
  }
  let data: unknown;
  try { data = await response.json(); } catch { throw new ProviderError("Provider returned invalid JSON; its charge is unknown", true); }
  if (!data || typeof data !== "object") throw new ProviderError("Provider response is invalid; its charge is unknown", true);
  return data as Record<string, unknown>;
}

/**
 * A provider-neutral conversation that can offer tools to the model. Each step is one billable model call;
 * the caller executes any requested tools and feeds the results back with addResults before the next step.
 */
export function createConversation(provider: Provider, role: string, prompt: string, tools: ToolSpec[] = [], maxTokens = 512) {
  const openaiCompatible = provider.name !== "anthropic";
  const messages: unknown[] = openaiCompatible ? [{ role: "system", content: role }, { role: "user", content: prompt }] : [{ role: "user", content: prompt }];
  return {
    async step(allowTools: boolean): Promise<Step> {
      const offered = tools.length > 0;
      const body = openaiCompatible
        ? { model: provider.model, max_tokens: maxTokens, messages,
            ...(provider.name === "ollama" ? { reasoning_effort: "none" } : {}), ...(offered ? {
            tools: tools.map(tool => ({ type: "function", function: tool })), tool_choice: allowTools ? "auto" : "none" } : {}) }
        : { model: provider.model, max_tokens: maxTokens, system: role, messages, ...(offered ? {
            tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })),
            tool_choice: { type: allowTools ? "auto" : "none" } } : {}) };
      const result = await post(provider, body);
      const usage = result.usage as Record<string, unknown> | undefined;
      const inputTokens = openaiCompatible ? usage?.prompt_tokens : usage?.input_tokens;
      const outputTokens = openaiCompatible ? usage?.completion_tokens : usage?.output_tokens;
      let text = "";
      const toolCalls: ToolCall[] = [];
      if (openaiCompatible) {
        const message = (result.choices as Array<{ message?: { content?: unknown; tool_calls?: unknown } }> | undefined)?.[0]?.message;
        if (typeof message?.content === "string") text = message.content;
        const requested = Array.isArray(message?.tool_calls) ? message.tool_calls as Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }> : [];
        const kept = [];
        for (const call of allowTools ? requested : []) {
          if (typeof call.id !== "string" || call.id.length > 200 || typeof call.function?.name !== "string") continue;
          const raw = typeof call.function.arguments === "string" ? call.function.arguments : "";
          let args: Record<string, unknown> | null = null;
          try { args = objectArgs(JSON.parse(raw || "{}")); } catch { /* reported to the model as invalid arguments */ }
          toolCalls.push({ id: call.id, name: call.function.name, args });
          kept.push({ id: call.id, type: "function", function: { name: call.function.name, arguments: raw } });
        }
        messages.push({ role: "assistant", content: text || null, ...(kept.length ? { tool_calls: kept } : {}) });
      } else {
        const blocks = Array.isArray(result.content) ? result.content as Array<{ type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown }> : [];
        const kept = [];
        for (const block of blocks) {
          if (block.type === "text" && typeof block.text === "string" && block.text) {
            text += block.text;
            kept.push({ type: "text", text: block.text });
          } else if (allowTools && block.type === "tool_use" && typeof block.id === "string" && block.id.length <= 200 && typeof block.name === "string") {
            toolCalls.push({ id: block.id, name: block.name, args: objectArgs(block.input) });
            kept.push({ type: "tool_use", id: block.id, name: block.name, input: objectArgs(block.input) ?? {} });
          }
        }
        if (kept.length) messages.push({ role: "assistant", content: kept });
      }
      if (!usageNumber(inputTokens) || !usageNumber(outputTokens) || (!text && !toolCalls.length)) {
        throw new ProviderError("Provider response did not contain text and valid usage; its charge is unknown", true);
      }
      return { text, toolCalls, inputTokens, outputTokens };
    },
    /** Every tool call from the previous step must be answered, or the provider rejects the next request. */
    addResults(results: { id: string; content: string }[]) {
      if (openaiCompatible) for (const result of results) messages.push({ role: "tool", tool_call_id: result.id, content: result.content });
      else messages.push({ role: "user", content: results.map(result => ({ type: "tool_result", tool_use_id: result.id, content: result.content })) });
    }
  };
}

export async function callProvider(provider: Provider, role: string, prompt: string): Promise<Usage> {
  const { text, inputTokens, outputTokens } = await createConversation(provider, role, prompt).step(false);
  if (!text) throw new ProviderError("Provider response did not contain text and valid usage; its charge is unknown", true);
  return { text, inputTokens, outputTokens };
}
