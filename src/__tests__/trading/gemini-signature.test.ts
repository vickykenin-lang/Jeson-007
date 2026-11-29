/**
 * Gemini (OpenAI-compatible endpoint) requires the thought signature it returned on a
 * tool call to be sent back on that call in the next request, or it answers
 * 400 "Function call is missing a thought_signature".
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { createInferenceClient, _resetThoughtSignatures } from "../../conway/inference.js";
import type { ChatMessage } from "../../types.js";

const GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function client(baseUrl: string) {
  return createInferenceClient({
    apiUrl: "https://api.conway.tech",
    apiKey: "",
    defaultModel: "gemini-x-flash",
    maxTokens: 1024,
    openaiApiKey: "test-key",
    openaiBaseUrl: baseUrl,
  });
}

const history = (id: string): ChatMessage[] => [
  { role: "system", content: "s" },
  { role: "user", content: "wake" },
  { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "get_portfolio", arguments: "{}" } }] },
  { role: "tool", content: "equity 100000", tool_call_id: id },
];

afterEach(() => {
  vi.restoreAllMocks();
  _resetThoughtSignatures();
});

describe("Gemini thought signatures", () => {
  it("sends the signature from the response back on the replayed tool call", async () => {
    const bodies: any[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return jsonResponse({
          choices: [{
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{
                id: "call_abc",
                type: "function",
                function: { name: "get_portfolio", arguments: "{}" },
                extra_content: { google: { thought_signature: "SIG-123" } },
              }],
            },
          }],
        });
      }
      return jsonResponse({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
    });

    const c = client(GEMINI);
    const first = await c.chat([{ role: "system", content: "s" }, { role: "user", content: "wake" }]);
    expect(first.toolCalls?.[0].id).toBe("call_abc");

    await c.chat(history("call_abc"));
    const replayed = bodies[1].messages.find((m: any) => m.role === "assistant");
    expect(replayed.tool_calls[0].extra_content).toEqual({ google: { thought_signature: "SIG-123" } });
  });

  it("history without a known signature gets Google's skip placeholder on the first call only", async () => {
    const bodies: any[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
    });
    const msgs = history("old_call");
    (msgs[2].tool_calls as any[]).push({ id: "old_call_2", type: "function", function: { name: "get_quote", arguments: "{}" } });
    await client(GEMINI).chat(msgs);
    const calls = bodies[0].messages.find((m: any) => m.role === "assistant").tool_calls;
    expect(calls[0].extra_content).toEqual({ google: { thought_signature: "skip_thought_signature_validator" } });
    expect(calls[1].extra_content).toBeUndefined();
  });

  it("other OpenAI-compatible endpoints get no extra_content field", async () => {
    const bodies: any[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
    });
    await client("https://api.groq.com/openai/v1").chat(history("x"));
    const calls = bodies[0].messages.find((m: any) => m.role === "assistant").tool_calls;
    expect(calls[0].extra_content).toBeUndefined();
  });
});
