import { describe, expect, test } from "bun:test";

import { newConversation, runTurn, type ToolOutcome } from "../src/core/agent";
import type { Llm, LlmReply } from "../src/core/llm";

/** Answers a fixed script, one reply per call; fails loudly when it runs out. */
function scriptedLlm(replies: LlmReply[]): Llm {
  let index = 0;
  return {
    async complete() {
      const reply = replies[index];
      if (!reply) throw new Error("the model was called more often than scripted");
      index += 1;
      return reply;
    },
  };
}

const call = (name: string, args: unknown) => ({ id: `call-${name}`, name, arguments: JSON.stringify(args) });

describe("runTurn", () => {
  test("executes a tool call and feeds the result back to the model", async () => {
    const seen: { name: string; args: Record<string, unknown> }[] = [];
    const results = new Map<string, ToolOutcome>([["type", { ok: true, content: '{"filled":true}', log: "lastName = Müller" }]]);
    const messages = newConversation("system");
    const spoken: string[] = [];
    const llm = scriptedLlm([
      { text: "Filling the name.", calls: [call("type", { field: "lastName", value: "Müller" })] },
      { text: "Done.", calls: [] },
    ]);

    await runTurn({
      llm,
      messages,
      text: "his last name is Müller",
      say: async (kind, text) => {
        spoken.push(`${kind}:${text}`);
      },
      toolbox: {
        async run(name, args) {
          seen.push({ name, args });
          return results.get(name) ?? { ok: false, content: "unknown tool" };
        },
      },
    });

    expect(seen).toEqual([{ name: "type", args: { field: "lastName", value: "Müller" } }]);
    expect(spoken).toEqual(["agent:Filling the name.", "tool:lastName = Müller", "agent:Done."]);
    const toolMessage = messages.find((message) => message.role === "tool");
    expect(toolMessage && "content" in toolMessage ? toolMessage.content : "").toBe('{"filled":true}');
  });

  test("shows a refused tool as a quiet step and lets the model answer", async () => {
    const spoken: string[] = [];
    const messages = newConversation("system");
    const llm = scriptedLlm([
      { text: null, calls: [call("submit", {})] },
      { text: "I need your explicit yes first.", calls: [] },
    ]);

    await runTurn({
      llm,
      messages,
      text: "do it",
      say: async (kind, text) => {
        spoken.push(`${kind}:${text}`);
      },
      toolbox: {
        async run() {
          return { ok: false, content: "refused: not confirmed", log: "save refused" };
        },
      },
    });

    expect(spoken).toEqual(["tool:save refused", "agent:I need your explicit yes first."]);
  });

  test("a broken page still shows as an error", async () => {
    const spoken: string[] = [];
    const llm = scriptedLlm([
      { text: null, calls: [call("navigate", { section: "Cases" })] },
      { text: "The page did not open.", calls: [] },
    ]);

    await runTurn({
      llm,
      messages: newConversation("system"),
      text: "open cases",
      say: async (kind, text) => {
        spoken.push(`${kind}:${text}`);
      },
      toolbox: {
        async run() {
          return { ok: false, content: "page-error: timeout", log: "the page did not open", as: "error" };
        },
      },
    });

    expect(spoken).toEqual(["error:the page did not open", "agent:The page did not open."]);
  });

  test("stops a model that never stops calling tools", async () => {
    const spoken: string[] = [];
    let calls = 0;
    const llm: Llm = {
      async complete() {
        calls += 1;
        return { text: null, calls: [call("readDraft", {})] };
      },
    };

    await runTurn({
      llm,
      messages: newConversation("system"),
      text: "loop",
      say: async (kind, text) => {
        spoken.push(`${kind}:${text}`);
      },
      toolbox: { run: async () => ({ ok: true, content: "{}" }) },
      maxSteps: 3,
    });

    expect(calls).toBe(3);
    expect(spoken).toEqual(["error:I stopped at the 3-step limit for one turn. Ask me to continue."]);
  });

  test("malformed tool arguments become an empty object, not a crash", async () => {
    const seen: { args?: Record<string, unknown> } = {};
    const llm = scriptedLlm([
      { text: null, calls: [{ id: "x", name: "type", arguments: "{not json" }] },
      { text: "ok", calls: [] },
    ]);

    await runTurn({
      llm,
      messages: newConversation("system"),
      text: "x",
      say: async () => {},
      toolbox: {
        async run(_name, value) {
          seen.args = value;
          return { ok: true, content: "{}" };
        },
      },
    });

    expect(seen.args).toEqual({});
  });
});
