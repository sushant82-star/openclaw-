// Real wire proof: OpenAI tool-call ID truncation stays UTF-16 safe on the
// production openai-completions request path (no openai SDK mock).
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Context, Model } from "../types.js";
import { streamOpenAICompletions } from "./openai-completions.js";

const prefix = "a".repeat(39);
const cat = "\uD83D\uDC31"; // 🐱
const oversizeId = prefix + cat;
const rawSlice = oversizeId.slice(0, 40);

// OpenAI SDK SSE parser expects blank-line framed events (`data: ...\n\n`).
const sseBody = [
  'data: {"id":"chatcmpl-proof","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}',
  "",
  'data: {"id":"chatcmpl-proof","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  "",
  "data: [DONE]",
  "",
  "",
].join("\n");

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function extractToolCallId(raw: string): string | undefined {
  try {
    const payload = JSON.parse(raw) as {
      messages?: Array<{
        role?: string;
        tool_call_id?: string;
        tool_calls?: Array<{ id?: string }>;
      }>;
    };
    const toolMessage = payload.messages?.find((m) => m.role === "tool");
    const assistantWithTools = payload.messages?.find(
      (m) => m.role === "assistant" && m.tool_calls,
    );
    return toolMessage?.tool_call_id ?? assistantWithTools?.tool_calls?.[0]?.id;
  } catch {
    return undefined;
  }
}

describe("OpenAI completions tool-call id UTF-16 loopback wire proof", () => {
  it("sends a surrogate-safe tool_call_id through the real OpenAI SDK to loopback", async () => {
    let requestMethod = "";
    let requestPath = "";
    let capturedToolCallId: string | undefined;

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      requestMethod = req.method ?? "";
      requestPath = req.url ?? "";
      // Avoid async createServer callbacks (oxlint no-misused-promises).
      void readBody(req)
        .then((raw) => {
          capturedToolCallId = extractToolCallId(raw);
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "close",
          });
          res.end(sseBody);
        })
        .catch((error: unknown) => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String(error) }));
        });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const model = {
      id: "gpt-5.5",
      name: "GPT-5.5",
      api: "openai-completions",
      provider: "openai",
      baseUrl,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    } satisfies Model<"openai-completions">;

    const context = {
      messages: [
        {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          // Different model id forces !isSameModel so normalizeToolCallId runs.
          model: "gpt-4",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: oversizeId, name: "search", arguments: {} }],
          timestamp: 1,
        },
        {
          role: "toolResult",
          toolCallId: oversizeId,
          toolName: "search",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 2,
        },
      ],
    } as unknown as Context;

    let stopReason = "unknown";
    try {
      const result = await streamOpenAICompletions(model, context, {
        apiKey: "sk-proof-redacted",
        maxRetries: 0,
      }).result();
      stopReason = result.stopReason;
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    // Print to vitest stdout for PR-body real behavior proof capture.
    process.stdout.write(
      `[openai tool-call-id utf16 loopback proof] ${JSON.stringify({
        loopback: baseUrl,
        request_method: requestMethod,
        request_path: requestPath,
        stop_reason: stopReason,
        raw_slice_trailing_high_surrogate: /[\uD800-\uDBFF]$/.test(rawSlice),
        raw_slice_last_code_unit: `0x${rawSlice.charCodeAt(rawSlice.length - 1).toString(16)}`,
        received_tool_call_id: capturedToolCallId ?? null,
        received_length: capturedToolCallId?.length ?? null,
        received_trailing_high_surrogate:
          typeof capturedToolCallId === "string"
            ? /[\uD800-\uDBFF]$/.test(capturedToolCallId)
            : null,
      })}\n`,
    );

    expect(requestMethod).toBe("POST");
    expect(requestPath).toContain("/chat/completions");
    expect(stopReason).toBe("stop");
    if (capturedToolCallId == null) {
      throw new Error("expected tool_call_id on loopback request");
    }
    expect(capturedToolCallId.length).toBeLessThanOrEqual(40);
    expect(/[\uD800-\uDBFF]$/.test(capturedToolCallId)).toBe(false);
    expect(capturedToolCallId.startsWith(prefix)).toBe(true);
    expect(/[\uD800-\uDBFF]$/.test(rawSlice)).toBe(true);
    expect(capturedToolCallId).not.toBe(rawSlice);
  });
});
