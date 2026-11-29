import { strict as assert } from "node:assert";
import { test } from "node:test";
import { callProvider, createConversation, ProviderError } from "../server/providers.js";
import type { Provider } from "../server/config.js";

test("Anthropic adapter sends the role and extracts reported usage", async () => {
  const original = globalThis.fetch;
  const provider: Provider = { name: "anthropic", model: "test-model", key: "secret", inputPrice: 1, outputPrice: 2 };
  try {
    globalThis.fetch = async (input, init) => {
      assert.equal(input, "https://api.anthropic.com/v1/messages");
      assert.equal((init?.headers as Record<string, string>)["x-api-key"], "secret");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.system, "Be helpful");
      assert.equal(body.messages[0].content, "Hello");
      return Response.json({ content: [{ type: "text", text: "Hi" }], usage: { input_tokens: 12, output_tokens: 4 } });
    };
    assert.deepEqual(await callProvider(provider, "Be helpful", "Hello"), { text: "Hi", inputTokens: 12, outputTokens: 4 });
    globalThis.fetch = async () => new Response("error", { status: 500 });
    await assert.rejects(callProvider(provider, "role", "prompt"), (error: unknown) => error instanceof ProviderError && error.uncertain);
    globalThis.fetch = async () => new Response("error", { status: 400 });
    await assert.rejects(callProvider(provider, "role", "prompt"), (error: unknown) => error instanceof ProviderError && !error.uncertain);
  } finally { globalThis.fetch = original; }
});

test("Ollama uses its configured OpenAI-compatible endpoint and zero-cost provider settings", async () => {
  const original = globalThis.fetch;
  const provider: Provider = {
    name: "ollama", model: "local-model", key: "ollama", inputPrice: 0, outputPrice: 0,
    baseUrl: "http://127.0.0.1:11434/v1"
  };
  try {
    globalThis.fetch = async (input, init) => {
      assert.equal(input, "http://127.0.0.1:11434/v1/chat/completions");
      assert.equal((init?.headers as Record<string, string>).authorization, "Bearer ollama");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, "local-model");
      assert.equal(body.reasoning_effort, "none");
      assert.deepEqual(body.messages, [{ role: "system", content: "Be helpful" }, { role: "user", content: "Hello" }]);
      return Response.json({
        choices: [{ message: { content: "Hi" } }],
        usage: { prompt_tokens: 12, completion_tokens: 4 }
      });
    };
    assert.deepEqual(await callProvider(provider, "Be helpful", "Hello"), { text: "Hi", inputTokens: 12, outputTokens: 4 });
  } finally { globalThis.fetch = original; }
});

test("tool conversations use each provider's tool format and replay results", async () => {
  const original = globalThis.fetch;
  const tools = [{ name: "c1_read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }];
  const bodies: Array<Record<string, any>> = [];
  try {
    // OpenAI: function tools, tool_calls with JSON-string arguments, results as role "tool".
    const openai: Provider = { name: "openai", model: "test-model", key: "secret", inputPrice: 1, outputPrice: 2 };
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return Response.json(bodies.length === 1
        ? { usage: { prompt_tokens: 20, completion_tokens: 5 }, choices: [{ message: { content: null, tool_calls: [
          { id: "call_1", type: "function", function: { name: "c1_read_file", arguments: '{"path":"a.txt"}' } },
          { id: "call_2", type: "function", function: { name: "c1_read_file", arguments: "not json" } }] } }] }
        : { usage: { prompt_tokens: 40, completion_tokens: 6 }, choices: [{ message: { content: "Done", tool_calls: [{ id: "call_3", type: "function", function: { name: "c1_read_file", arguments: "{}" } }] } }] });
    };
    const first = createConversation(openai, "Be careful", "Read a.txt", tools, 1024);
    assert.deepEqual(await first.step(true), { text: "", inputTokens: 20, outputTokens: 5,
      toolCalls: [{ id: "call_1", name: "c1_read_file", args: { path: "a.txt" } }, { id: "call_2", name: "c1_read_file", args: null }] });
    assert.deepEqual([bodies[0].max_tokens, bodies[0].tool_choice, bodies[0].tools[0]], [1024, "auto", { type: "function", function: tools[0] }]);
    first.addResults([{ id: "call_1", content: "file text" }, { id: "call_2", content: "invalid" }]);
    // When tools are not allowed the model is told so, and any tool call it still returns is ignored.
    assert.deepEqual(await first.step(false), { text: "Done", toolCalls: [], inputTokens: 40, outputTokens: 6 });
    assert.equal(bodies[1].tool_choice, "none");
    assert.deepEqual(bodies[1].messages.slice(2).map((message: { role: string; tool_call_id?: string; content?: string }) => [message.role, message.tool_call_id, message.content]),
      [["assistant", undefined, null], ["tool", "call_1", "file text"], ["tool", "call_2", "invalid"]]);
    assert.equal(bodies[1].messages[2].tool_calls.length, 2);

    // Anthropic: input_schema tools, tool_use blocks, results as tool_result blocks in a user message.
    bodies.length = 0;
    const anthropic: Provider = { name: "anthropic", model: "test-model", key: "secret", inputPrice: 1, outputPrice: 2 };
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return Response.json(bodies.length === 1
        ? { usage: { input_tokens: 30, output_tokens: 8 }, content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "toolu_1", name: "c1_read_file", input: { path: "a.txt" } }] }
        : { usage: { input_tokens: 50, output_tokens: 9 }, content: [{ type: "text", text: "It says hello." }] });
    };
    const second = createConversation(anthropic, "Be careful", "Read a.txt", tools);
    assert.deepEqual((await second.step(true)).toolCalls, [{ id: "toolu_1", name: "c1_read_file", args: { path: "a.txt" } }]);
    assert.deepEqual([bodies[0].system, bodies[0].tool_choice, bodies[0].tools[0]], ["Be careful", { type: "auto" }, { name: "c1_read_file", description: "Read a file", input_schema: tools[0].parameters }]);
    second.addResults([{ id: "toolu_1", content: "hello" }]);
    assert.equal((await second.step(false)).text, "It says hello.");
    assert.deepEqual(bodies[1].tool_choice, { type: "none" });
    assert.deepEqual(bodies[1].messages.slice(1), [
      { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "toolu_1", name: "c1_read_file", input: { path: "a.txt" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hello" }] }]);
    // A reply with neither text nor a tool call cannot be billed reliably.
    globalThis.fetch = async () => Response.json({ usage: { input_tokens: 1, output_tokens: 1 }, content: [] });
    await assert.rejects(createConversation(anthropic, "role", "prompt", tools).step(true), (error: unknown) => error instanceof ProviderError && error.uncertain);
  } finally { globalThis.fetch = original; }
});
