/**
 * One chat turn: the model either speaks, or asks for tools, or both. The
 * provider is OpenAI-compatible; OpenRouter is the only one wired in, and the
 * interface is small enough that a stub replaces it in tests.
 */

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type LlmMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolCallRequest = { id: string; name: string; arguments: string };

export type LlmReply = { text: string | null; calls: ToolCallRequest[]; cost?: number };

export type LlmOptions = { apiKey: string; baseUrl: string; model: string };

export interface Llm {
  complete(messages: LlmMessage[], tools: readonly unknown[]): Promise<LlmReply>;
}

/** OpenRouter's /chat/completions; identical shape to OpenAI's. */
export function openRouterLlm(options: LlmOptions): Llm {
  return {
    async complete(messages, tools) {
      const started = Date.now();
      const response = await fetch(`${options.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
          // OpenRouter attributes traffic by these; harmless and useful in logs.
          "x-title": "cedric-demo",
        },
        body: JSON.stringify({
          model: options.model,
          messages,
          tools,
          tool_choice: "auto",
          temperature: 0.2,
          // Tool choice does not need a chain of thought. Measured on
          // gpt-5-nano: 4.8 s and 384 reasoning tokens without this, 0.75 s and
          // none with it. Providers that do not reason ignore the field.
          reasoning: { effort: "minimal" },
        }),
        signal: AbortSignal.timeout(30_000),
      });

      if (!response.ok) {
        const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
        throw new Error(`chat request failed: ${response.status}${body ? ` ${body}` : ""}`);
      }

      const result = (await response.json()) as {
        choices?: { message?: { content?: unknown; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[];
        usage?: { cost?: number };
      };
      const message = result.choices?.[0]?.message ?? {};
      const calls: ToolCallRequest[] = (message.tool_calls ?? [])
        .map((call) => ({
          id: call.id ?? "",
          name: call.function?.name ?? "",
          arguments: call.function?.arguments ?? "{}",
        }))
        .filter((call) => call.name.length > 0);

      const text = typeof message.content === "string" && message.content.trim() ? message.content.trim() : null;
      const cost = typeof result.usage?.cost === "number" ? result.usage.cost : 0;
      console.log(`llm ${options.model} ${Date.now() - started}ms ${calls.length} call(s) $${cost.toFixed(5)}`);
      return { text, calls, cost };
    },
  };
}
