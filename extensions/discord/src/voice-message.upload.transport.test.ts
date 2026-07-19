// Real-transport proof: successful voice CDN PUTs must cancel unread bodies.
// fetchWithSsrFGuard is proxied to undici fetch so loopback works despite the
// production Discord voice SSRF policy (which blocks 127.0.0.1). The production
// uploadVoiceAttachment finally-cancel path still runs against a real Response.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestClient } from "./internal/discord.js";

const fetchWithSsrFGuardMock = vi.hoisted(() =>
  vi.fn(async (params: { url: string; init?: RequestInit }) => {
    const response = await fetch(params.url, params.init);
    return {
      response,
      finalUrl: params.url,
      release: async () => {},
    };
  }),
);

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: (...args: unknown[]) =>
      fetchWithSsrFGuardMock(...(args as [{ url: string; init?: RequestInit }])),
  };
});

let sendDiscordVoiceMessage: typeof import("./voice-message.js").sendDiscordVoiceMessage;

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("sendDiscordVoiceMessage upload body cleanup", () => {
  const metadata = {
    durationSecs: 1,
    waveform: "waveform",
  };

  beforeAll(async () => {
    ({ sendDiscordVoiceMessage } = await import("./voice-message.js"));
  });

  beforeEach(() => {
    fetchWithSsrFGuardMock.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cancels unread successful CDN PUT bodies and closes the request socket", async () => {
    let resolvePutClosed: (() => void) | undefined;
    const putClosed = new Promise<void>((resolve) => {
      resolvePutClosed = resolve;
    });
    let putSeen = false;

    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "POST" && url.pathname.endsWith("/attachments")) {
        const uploadUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/cdn-upload`;
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            attachments: [
              {
                id: 0,
                upload_url: uploadUrl,
                upload_filename: "uploaded.ogg",
              },
            ],
          }),
        );
        return;
      }
      if (request.method === "PUT" && url.pathname === "/cdn-upload") {
        putSeen = true;
        request.socket.once("close", () => resolvePutClosed?.());
        // Keep the success body open: status-only upload cleanup must cancel.
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write('{"ok":true');
        return;
      }
      response.writeHead(404);
      response.end();
    });

    const baseUrl = await listen(server);
    const postMessage = vi.fn(async () => ({ id: "msg-1", channel_id: "channel-1" }));
    const rest = {
      options: { baseUrl: `${baseUrl}/api/v10`, timeout: 5_000 },
      post: postMessage,
    } as unknown as RequestClient;

    try {
      await expect(
        sendDiscordVoiceMessage(
          rest,
          "channel-1",
          Buffer.from("ogg"),
          metadata,
          undefined,
          async (fn) => await fn(),
          false,
          "bot-token",
        ),
      ).resolves.toEqual({ id: "msg-1", channel_id: "channel-1" });

      expect(putSeen).toBe(true);
      await expect(putClosed).resolves.toBeUndefined();
      expect(postMessage).toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
