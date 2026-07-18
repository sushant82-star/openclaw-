/**
 * Real behavior proof: OpenAI tool-call ID truncation stays UTF-16 safe on the
 * production openai-completions request path.
 *
 * Starts a redacted loopback OpenAI-compatible endpoint, drives
 * streamOpenAICompletions through the real OpenAI SDK (no vitest mock), and
 * prints the tool_call_id bytes the server actually received.
 *
 * Usage:
 *   node --import tsx scripts/proof-openai-tool-call-id-utf16-loopback.mts
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execSync } from "node:child_process";
import { streamOpenAICompletions } from "../packages/ai/src/providers/openai-completions.ts";
import type { Context, Model } from "../packages/ai/src/types.ts";

const prefix = "a".repeat(39);
const cat = "\uD83D\uDC31"; // 🐱
const oversizeId = prefix + cat;
const rawSlice = oversizeId.slice(0, 40);

function analyzeId(label: string, id: string) {
  const last = id.length > 0 ? id.charCodeAt(id.length - 1) : -1;
  const trailingHighSurrogate = last >= 0xd800 && last <= 0xdbff;
  return {
    label,
    length: id.length,
    last_code_unit: last >= 0 ? `0x${last.toString(16)}` : null,
    trailing_high_surrogate: trailingHighSurrogate,
    prefix_preserved: id.startsWith(prefix.slice(0, Math.min(39, id.length))),
  };
}

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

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

async function main() {
  let head = "unknown";
  try {
    head = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
  } catch {
    // ignore
  }

  let capturedRaw = "";
  let capturedToolCallId: string | undefined;
  let requestPath = "";
  let requestMethod = "";

  const server = createServer(async (req, res) => {
    requestMethod = req.method ?? "";
    requestPath = req.url ?? "";
    capturedRaw = await readBody(req);
    try {
      const payload = JSON.parse(capturedRaw) as {
        messages?: Array<{ role?: string; tool_call_id?: string; tool_calls?: Array<{ id?: string }> }>;
      };
      const toolMessage = payload.messages?.find((m) => m.role === "tool");
      const assistantWithTools = payload.messages?.find((m) => m.role === "assistant" && m.tool_calls);
      capturedToolCallId =
        toolMessage?.tool_call_id ?? assistantWithTools?.tool_calls?.[0]?.id ?? undefined;
    } catch {
      capturedToolCallId = undefined;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "close",
    });
    res.end(sseBody);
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

  console.log("=== OpenAI tool-call id UTF-16 loopback proof ===");
  console.log(`node=${process.version}`);
  console.log(`head=${head}`);
  console.log(`loopback=${baseUrl}`);
  console.log(`input_id_length=${oversizeId.length} (39 ASCII + 🐱 @ [39,40])`);
  console.log("");
  console.log("BEFORE semantics (raw String.prototype.slice(0, 40)):");
  console.log(JSON.stringify(analyzeId("raw_slice", rawSlice), null, 2));
  console.log("");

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

  console.log("AFTER fix (bytes received by loopback OpenAI-compatible endpoint):");
  console.log(
    JSON.stringify(
      {
        request_method: requestMethod,
        request_path: requestPath,
        stop_reason: stopReason,
        received_tool_call_id: capturedToolCallId ?? null,
        analysis: capturedToolCallId
          ? analyzeId("loopback_received", capturedToolCallId)
          : null,
      },
      null,
      2,
    ),
  );
  console.log("");

  const checks: Array<[string, boolean]> = [
    ["loopback received POST", requestMethod === "POST"],
    ["loopback path includes chat/completions", requestPath.includes("/chat/completions")],
    ["stream completed (stop)", stopReason === "stop"],
    ["tool_call_id present on wire", typeof capturedToolCallId === "string"],
    [
      "no trailing high surrogate on wire",
      typeof capturedToolCallId === "string" && !/[\uD800-\uDBFF]$/.test(capturedToolCallId),
    ],
    [
      "wire id length <= 40",
      typeof capturedToolCallId === "string" && capturedToolCallId.length <= 40,
    ],
    [
      "prefix preserved on wire",
      typeof capturedToolCallId === "string" && capturedToolCallId.startsWith(prefix),
    ],
    ["raw slice still shows the bug baseline", /[\uD800-\uDBFF]$/.test(rawSlice)],
    [
      "wire id differs from broken raw slice",
      typeof capturedToolCallId === "string" && capturedToolCallId !== rawSlice,
    ],
  ];

  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`  ${ok ? "ok" : "FAIL"}: ${name}`);
    if (!ok) {
      failed += 1;
    }
  }
  console.log("");
  console.log(`=== Summary ===`);
  console.log(`ALL PROOF ASSERTIONS: ${checks.length - failed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

await main();
