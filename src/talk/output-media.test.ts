// Realtime Talk output-media tests cover ordering, generations, and subscriber isolation.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRealtimeVoiceOutputMediaSession,
  realtimeVoiceOutputMediaTesting,
  subscribeRealtimeVoiceOutputMedia,
  type RealtimeVoiceOutputMediaEvent,
} from "./output-media.js";

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

describe("realtime Talk output media", () => {
  afterEach(() => {
    realtimeVoiceOutputMediaTesting.reset();
  });

  it("delivers exact PCM metadata, sequence, and media-clock order", async () => {
    const events: RealtimeVoiceOutputMediaEvent[] = [];
    subscribeRealtimeVoiceOutputMedia({
      onEvent: (event) => {
        events.push(event);
      },
    });
    const session = createRealtimeVoiceOutputMediaSession({
      sessionId: "talk-1",
      sessionKey: "agent:main:main",
    });

    session.setState("listening");
    session.sendAudio(Uint8Array.from([1, 2, 3, 4]));
    session.sendAudio(Uint8Array.from([5, 6]));

    await vi.waitFor(() => expect(events).toHaveLength(6));
    expect(events.map((event) => event.type)).toEqual([
      "session.start",
      "state",
      "state",
      "state",
      "audio",
      "audio",
    ]);
    expect(events[0]).toEqual({
      type: "session.start",
      sessionId: "talk-1",
      sessionKey: "agent:main:main",
      generation: 1,
      audio: { encoding: "pcm16le", sampleRateHz: 24_000, channels: 1 },
    });
    expect(events.slice(1, 4)).toMatchObject([
      { type: "state", state: "idle", generation: 1, ptsMs: 0 },
      { type: "state", state: "listening", generation: 1, ptsMs: 0 },
      { type: "state", state: "speaking", generation: 1, ptsMs: 0 },
    ]);
    expect(events[4]).toMatchObject({
      type: "audio",
      generation: 1,
      sequence: 0,
      ptsMs: 0,
      pcm: Uint8Array.from([1, 2, 3, 4]),
    });
    expect(events[5]).toMatchObject({
      type: "audio",
      generation: 1,
      sequence: 1,
      ptsMs: 4 / 48,
      pcm: Uint8Array.from([5, 6]),
    });
  });

  it("rejects stale producer generations and queued PCM after clear", async () => {
    const firstAudioStarted = createDeferred();
    const releaseFirstAudio = createDeferred();
    const events: RealtimeVoiceOutputMediaEvent[] = [];
    subscribeRealtimeVoiceOutputMedia({
      onEvent: async (event) => {
        events.push(event);
        if (event.type === "audio" && event.generation === 1 && event.sequence === 0) {
          firstAudioStarted.resolve();
          await releaseFirstAudio.promise;
        }
      },
    });
    const session = createRealtimeVoiceOutputMediaSession({ sessionId: "talk-1" });
    const staleGeneration = session.generation;
    session.sendAudio(Uint8Array.from([1, 2]));
    await firstAudioStarted.promise;

    session.sendAudio(Uint8Array.from([3, 4]), staleGeneration);
    expect(session.clear("barge-in")).toBe(2);
    session.setState("listening");
    expect(session.sendAudio(Uint8Array.from([5, 6]), staleGeneration)).toBe(false);
    expect(session.sendAudio(Uint8Array.from([7, 8]), session.generation)).toBe(true);
    releaseFirstAudio.resolve();

    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "audio" && event.generation === 2)).toBe(true),
    );
    const audioEvents = events.filter(
      (event): event is Extract<RealtimeVoiceOutputMediaEvent, { type: "audio" }> =>
        event.type === "audio",
    );
    expect(audioEvents.map((event) => Array.from(event.pcm))).toEqual([
      [1, 2],
      [7, 8],
    ]);
    expect(events.map((event) => event.type)).toContain("clear");
    expect(events.find((event) => event.type === "clear")).toMatchObject({
      generation: 2,
      reason: "barge-in",
    });
  });

  it("isolates slow and failing subscribers from sibling delivery", async () => {
    const slowAudioStarted = createDeferred();
    const releaseSlowAudio = createDeferred();
    const goodEvents: RealtimeVoiceOutputMediaEvent[] = [];
    const failure = vi.fn();
    subscribeRealtimeVoiceOutputMedia({
      onEvent: async (event) => {
        if (event.type === "audio") {
          slowAudioStarted.resolve();
          await releaseSlowAudio.promise;
        }
      },
    });
    subscribeRealtimeVoiceOutputMedia({
      onEvent: () => {
        failure();
        throw new Error("renderer failed");
      },
    });
    subscribeRealtimeVoiceOutputMedia({
      onEvent: (event) => {
        goodEvents.push(event);
      },
    });
    const session = createRealtimeVoiceOutputMediaSession({ sessionId: "talk-1" });

    session.sendAudio(Uint8Array.from([1, 2]));
    await slowAudioStarted.promise;
    session.end("completed");

    await vi.waitFor(() =>
      expect(goodEvents.some((event) => event.type === "session.end")).toBe(true),
    );
    expect(goodEvents.some((event) => event.type === "audio")).toBe(true);
    expect(failure).toHaveBeenCalled();
    releaseSlowAudio.resolve();
  });

  it("bounds queued PCM behind a stalled subscriber", async () => {
    const audioStarted = createDeferred();
    const releaseAudio = createDeferred();
    subscribeRealtimeVoiceOutputMedia({
      onEvent: async (event) => {
        if (event.type === "audio") {
          audioStarted.resolve();
          await releaseAudio.promise;
        }
      },
    });
    const session = createRealtimeVoiceOutputMediaSession({ sessionId: "talk-1" });
    const pcm = new Uint8Array(64 * 1024);
    session.sendAudio(pcm);
    await audioStarted.promise;

    for (let index = 0; index < 100; index += 1) {
      session.sendAudio(pcm);
    }

    expect(realtimeVoiceOutputMediaTesting.snapshot()).toEqual({
      subscribers: [{ queueDepth: 16, queuedAudioBytes: 1024 * 1024, trackedSessions: 1 }],
    });
    releaseAudio.resolve();
  });

  it("delivers active-session snapshots without detaching a healthy subscriber", async () => {
    for (let index = 0; index < 64; index += 1) {
      createRealtimeVoiceOutputMediaSession({ sessionId: `talk-${index}` });
    }
    const events: RealtimeVoiceOutputMediaEvent[] = [];

    subscribeRealtimeVoiceOutputMedia({
      onEvent: (event) => {
        events.push(event);
      },
    });

    await vi.waitFor(() => expect(events).toHaveLength(128));
    expect(realtimeVoiceOutputMediaTesting.snapshot().subscribers).toEqual([
      { queueDepth: 0, queuedAudioBytes: 0, trackedSessions: 64 },
    ]);
  });

  it("shares sessions and subscribers across fresh module evaluations", async () => {
    const session = createRealtimeVoiceOutputMediaSession({ sessionId: "talk-shared" });
    vi.resetModules();
    const freshModule = await import("./output-media.js");
    const events: RealtimeVoiceOutputMediaEvent[] = [];
    freshModule.subscribeRealtimeVoiceOutputMedia({
      onEvent: (event) => {
        events.push(event);
      },
    });

    session.sendAudio(Uint8Array.from([1, 2, 3, 4]));

    await vi.waitFor(() => expect(events.some((event) => event.type === "audio")).toBe(true));
    expect(events.map((event) => event.type)).toEqual(["session.start", "state", "state", "audio"]);
  });

  it("keeps replacement generations monotonic and releases ended session tracking", async () => {
    const events: RealtimeVoiceOutputMediaEvent[] = [];
    subscribeRealtimeVoiceOutputMedia({
      onEvent: (event) => {
        events.push(event);
      },
    });
    const first = createRealtimeVoiceOutputMediaSession({ sessionId: "talk-1" });
    first.sendAudio(Uint8Array.from([1, 2]));
    await vi.waitFor(() => expect(events.some((event) => event.type === "audio")).toBe(true));

    const replacement = createRealtimeVoiceOutputMediaSession({ sessionId: "talk-1" });
    replacement.sendAudio(Uint8Array.from([3, 4]));
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === "session.start")).toHaveLength(2),
    );

    expect(
      events
        .filter((event) => event.type === "session.start" || event.type === "session.end")
        .map((event) => [event.type, event.generation]),
    ).toEqual([
      ["session.start", 1],
      ["session.end", 2],
      ["session.start", 3],
    ]);
    replacement.end("completed");
    await vi.waitFor(() =>
      expect(realtimeVoiceOutputMediaTesting.snapshot().subscribers[0]?.trackedSessions).toBe(0),
    );
  });
});
