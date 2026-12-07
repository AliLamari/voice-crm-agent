import type { Llm, LlmMessage, ToolCall } from "./llm";
import { TOOL_SCHEMA } from "./tools";

/**
 * `as` decides how the step is shown: a refusal the model can recover from is a
 * quiet step, a broken page is an error. Defaults to a step.
 */
export type ToolOutcome = { ok: boolean; content: string; log?: string; as?: "tool" | "error" };

/** Executes one tool against the CRM; arg checking belongs to the implementation. */
export type Toolbox = {
  run(name: string, args: Record<string, unknown>): Promise<ToolOutcome>;
};

/** Publishes a line: what the agent says, what it did, or what failed. */
export type Say = (kind: "agent" | "tool" | "error", text: string) => Promise<void>;

export const newConversation = (system: string): LlmMessage[] => [{ role: "system", content: system }];

/**
 * One user turn, tool calls included. The loop ends when the model answers
 * without asking for tools; the step limit is there so a model that keeps
 * calling tools cannot spin forever on a shared browser.
 */
export async function runTurn(options: {
  llm: Llm;
  toolbox: Toolbox;
  messages: LlmMessage[];
  text: string;
  say: Say;
  maxSteps?: number;
  /**
   * Whether the visitor has said something since this turn started. Checked
   * after each batch of tool calls and before a final answer: true means the
   * turn stops at that boundary, with the tool results already in the
   * conversation, and the new line is run as the next turn — the model then sees
   * what it did and what was said, and decides the rest from both.
   */
  pending?: () => boolean | Promise<boolean>;
}): Promise<{ cost: number }> {
  // A guard against a loop, not a budget for the task: an edit needs its own
  // steps on top of navigation, and one value at a time on a settings page needs
  // a dozen, so the ceiling leaves room for that and still stops a runaway reply
  // within a few cents.
  const { llm, toolbox, messages, text, say, maxSteps = 20, pending } = options;
  let cost = 0;
  messages.push({ role: "user", content: text });

  for (let step = 0; step < maxSteps; step += 1) {
    const reply = await llm.complete(messages, TOOL_SCHEMA);
    cost += reply.cost ?? 0;
    messages.push({
      role: "assistant",
      content: reply.text,
      ...(reply.calls.length
        ? {
            tool_calls: reply.calls.map<ToolCall>((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
          }
        : {}),
    });
    // A reply without tool calls is the answer. Before it is said, the queue is
    // checked once more: a line that arrived while the answer was being written
    // supersedes it, and saying it would answer a question the visitor has
    // already moved past.
    if (!reply.calls.length) {
      if (await pending?.()) return { cost };
      if (reply.text) await say("agent", reply.text);
      return { cost };
    }
    if (reply.text) await say("agent", reply.text);

    for (const call of reply.calls) {
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(call.arguments);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch {
        args = {};
      }
      // Every tool_call must get its tool message, even when the tool throws:
      // a provider rejects a history where one is missing, and that would poison
      // the rest of the session.
      let outcome: ToolOutcome;
      try {
        outcome = await toolbox.run(call.name, args);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        outcome = { ok: false, content: `tool failed: ${reason}`, log: `tool failed: ${reason}`, as: "error" };
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: outcome.content });
      if (outcome.log) await say(outcome.as ?? "tool", outcome.log);
    }

    // A step boundary is the only safe place to stop: the tool that was running
    // has finished and nothing is half-done. The turn ends here, and the line the
    // visitor said meanwhile runs next, with these tool results in front of it.
    if (await pending?.()) return { cost };
  }

  // Not the model's words: a turn that ran long is stopped, and the next line
  // continues from the tool results already in the conversation.
  await say("error", `I stopped at the ${maxSteps}-step limit for one turn. Ask me to continue.`);
  return { cost };
}
