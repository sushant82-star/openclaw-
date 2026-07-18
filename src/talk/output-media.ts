// Realtime Talk output-media fanout for Gateway-owned voice sessions.

const OUTPUT_AUDIO_FORMAT = {
  encoding: "pcm16le",
  sampleRateHz: 24_000,
  channels: 1,
} as const;
const PCM_BYTES_PER_SAMPLE = 2;
const PCM_BYTES_PER_MILLISECOND =
  (OUTPUT_AUDIO_FORMAT.sampleRateHz * OUTPUT_AUDIO_FORMAT.channels * PCM_BYTES_PER_SAMPLE) / 1000;
const MAX_SUBSCRIBERS = 16;
// Gateway relay admits at most 64 live sessions. Leave room for each session's
// start/state snapshot plus ordinary control traffic without treating bootstrap as a stall.
const MAX_PENDING_EVENTS_PER_SUBSCRIBER = 256;
const MAX_PENDING_AUDIO_BYTES_PER_SUBSCRIBER = 1024 * 1024;

export type RealtimeVoiceOutputMediaState =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "error";

export type RealtimeVoiceOutputMediaClearReason =
  | "barge-in"
  | "cancel"
  | "replace"
  | "hangup"
  | "error";

export type RealtimeVoiceOutputMediaEvent =
  | {
      type: "session.start";
      sessionId: string;
      sessionKey?: string;
      generation: number;
      audio: typeof OUTPUT_AUDIO_FORMAT;
    }
  | {
      type: "state";
      sessionId: string;
      sessionKey?: string;
      generation: number;
      ptsMs: number;
      state: RealtimeVoiceOutputMediaState;
    }
  | {
      type: "audio";
      sessionId: string;
      sessionKey?: string;
      generation: number;
      sequence: number;
      ptsMs: number;
      pcm: Uint8Array;
    }
  | {
      type: "clear";
      sessionId: string;
      sessionKey?: string;
      generation: number;
      reason: RealtimeVoiceOutputMediaClearReason;
    }
  | {
      type: "session.end";
      sessionId: string;
      sessionKey?: string;
      generation: number;
      reason: "completed" | "error" | "replaced";
    };

export type RealtimeVoiceOutputMediaSubscription = {
  sessionId?: string;
  sessionKey?: string;
  onEvent: (event: RealtimeVoiceOutputMediaEvent) => void | Promise<void>;
};

export type RealtimeVoiceOutputMediaSession = {
  readonly generation: number;
  clear(reason: RealtimeVoiceOutputMediaClearReason): number;
  end(reason: "completed" | "error" | "replaced"): void;
  sendAudio(pcm: Uint8Array, generation?: number): boolean;
  setState(state: RealtimeVoiceOutputMediaState, generation?: number): boolean;
};

type Subscriber = {
  id: number;
  params: RealtimeVoiceOutputMediaSubscription;
  queue: RealtimeVoiceOutputMediaEvent[];
  queuedAudioBytes: number;
  latestGenerationBySession: Map<string, number>;
  draining: boolean;
  closed: boolean;
};

type OutputMediaProcessState = {
  subscribers: Map<number, Subscriber>;
  sessions: Map<string, OutputMediaSession>;
  nextSubscriberId: number;
};

type OutputMediaProcessGlobal = typeof globalThis & {
  openclawRealtimeVoiceOutputMediaState?: OutputMediaProcessState;
};

const processGlobal = globalThis as OutputMediaProcessGlobal;
processGlobal.openclawRealtimeVoiceOutputMediaState ??= {
  subscribers: new Map(),
  sessions: new Map(),
  nextSubscriberId: 1,
};
const processState = processGlobal.openclawRealtimeVoiceOutputMediaState;
const { subscribers, sessions } = processState;

function isAudioEvent(
  event: RealtimeVoiceOutputMediaEvent,
): event is Extract<RealtimeVoiceOutputMediaEvent, { type: "audio" }> {
  return event.type === "audio";
}

function matchesSubscription(
  params: RealtimeVoiceOutputMediaSubscription,
  event: RealtimeVoiceOutputMediaEvent,
): boolean {
  return (
    (params.sessionId === undefined || params.sessionId === event.sessionId) &&
    (params.sessionKey === undefined || params.sessionKey === event.sessionKey)
  );
}

function removeQueuedEvent(subscriber: Subscriber, index: number): void {
  const [removed] = subscriber.queue.splice(index, 1);
  if (removed && isAudioEvent(removed)) {
    subscriber.queuedAudioBytes -= removed.pcm.byteLength;
  }
}

function removeStaleQueuedEvents(
  subscriber: Subscriber,
  sessionId: string,
  generation: number,
): void {
  for (let index = subscriber.queue.length - 1; index >= 0; index -= 1) {
    const queued = subscriber.queue[index];
    if (
      queued?.sessionId === sessionId &&
      queued.generation < generation &&
      (queued.type === "audio" || queued.type === "state")
    ) {
      removeQueuedEvent(subscriber, index);
    }
  }
}

function makeControlEventRoom(subscriber: Subscriber): boolean {
  while (subscriber.queue.length >= MAX_PENDING_EVENTS_PER_SUBSCRIBER) {
    const audioIndex = subscriber.queue.findIndex(isAudioEvent);
    if (audioIndex < 0) {
      // A consumer stalled across a control-only lifecycle cannot be recovered without
      // an unbounded queue. Detach it while leaving all other subscribers and audio untouched.
      subscriber.closed = true;
      subscriber.queue = [];
      subscriber.queuedAudioBytes = 0;
      subscriber.latestGenerationBySession.clear();
      subscribers.delete(subscriber.id);
      return false;
    }
    removeQueuedEvent(subscriber, audioIndex);
  }
  return true;
}

function isStaleForSubscriber(
  subscriber: Subscriber,
  event: RealtimeVoiceOutputMediaEvent,
): boolean {
  if (event.type !== "audio" && event.type !== "state") {
    return false;
  }
  return (
    (subscriber.latestGenerationBySession.get(event.sessionId) ?? event.generation) !==
    event.generation
  );
}

async function drainSubscriber(subscriber: Subscriber): Promise<void> {
  try {
    while (!subscriber.closed) {
      const event = subscriber.queue.shift();
      if (!event) {
        return;
      }
      if (isAudioEvent(event)) {
        subscriber.queuedAudioBytes -= event.pcm.byteLength;
      }
      if (isStaleForSubscriber(subscriber, event)) {
        continue;
      }
      try {
        await subscriber.params.onEvent(event);
      } catch {
        // Subscriber failures are isolated from the provider, owner playback, and sibling taps.
      } finally {
        if (
          event.type === "session.end" &&
          subscriber.latestGenerationBySession.get(event.sessionId) === event.generation
        ) {
          subscriber.latestGenerationBySession.delete(event.sessionId);
        }
      }
    }
  } finally {
    subscriber.draining = false;
    if (!subscriber.closed && subscriber.queue.length > 0) {
      scheduleDrain(subscriber);
    }
  }
}

function scheduleDrain(subscriber: Subscriber): void {
  if (subscriber.draining || subscriber.closed) {
    return;
  }
  subscriber.draining = true;
  queueMicrotask(() => void drainSubscriber(subscriber));
}

function enqueueForSubscriber(
  subscriber: Subscriber,
  sourceEvent: RealtimeVoiceOutputMediaEvent,
): void {
  if (subscriber.closed || !matchesSubscription(subscriber.params, sourceEvent)) {
    return;
  }
  subscriber.latestGenerationBySession.set(sourceEvent.sessionId, sourceEvent.generation);
  if (sourceEvent.type === "clear" || sourceEvent.type === "session.end") {
    removeStaleQueuedEvents(subscriber, sourceEvent.sessionId, sourceEvent.generation);
  }
  if (sourceEvent.type === "audio") {
    if (
      subscriber.queue.length >= MAX_PENDING_EVENTS_PER_SUBSCRIBER ||
      subscriber.queuedAudioBytes + sourceEvent.pcm.byteLength >
        MAX_PENDING_AUDIO_BYTES_PER_SUBSCRIBER
    ) {
      return;
    }
    const event = { ...sourceEvent, pcm: Uint8Array.from(sourceEvent.pcm) };
    subscriber.queue.push(event);
    subscriber.queuedAudioBytes += sourceEvent.pcm.byteLength;
  } else {
    if (!makeControlEventRoom(subscriber)) {
      return;
    }
    const event: RealtimeVoiceOutputMediaEvent =
      sourceEvent.type === "session.start"
        ? { ...sourceEvent, audio: { ...sourceEvent.audio } }
        : { ...sourceEvent };
    subscriber.queue.push(event);
  }
  scheduleDrain(subscriber);
}

function publish(event: RealtimeVoiceOutputMediaEvent): void {
  for (const subscriber of subscribers.values()) {
    enqueueForSubscriber(subscriber, event);
  }
}

class OutputMediaSession implements RealtimeVoiceOutputMediaSession {
  private active = true;
  private currentGeneration: number;
  private sequence = 0;
  private audioBytes = 0;
  private state: RealtimeVoiceOutputMediaState = "idle";
  private stateGeneration: number;

  constructor(
    private readonly sessionId: string,
    private readonly sessionKey?: string,
    initialGeneration = 1,
  ) {
    this.currentGeneration = initialGeneration;
    this.stateGeneration = initialGeneration;
    publish(this.startEvent());
    publish(this.stateEvent());
  }

  get generation(): number {
    return this.currentGeneration;
  }

  private common() {
    return {
      sessionId: this.sessionId,
      ...(this.sessionKey ? { sessionKey: this.sessionKey } : {}),
      generation: this.currentGeneration,
    };
  }

  private ptsMs(): number {
    return this.audioBytes / PCM_BYTES_PER_MILLISECOND;
  }

  private startEvent(): Extract<RealtimeVoiceOutputMediaEvent, { type: "session.start" }> {
    return { type: "session.start", ...this.common(), audio: OUTPUT_AUDIO_FORMAT };
  }

  private stateEvent(): Extract<RealtimeVoiceOutputMediaEvent, { type: "state" }> {
    return { type: "state", ...this.common(), ptsMs: this.ptsMs(), state: this.state };
  }

  snapshotEvents(): RealtimeVoiceOutputMediaEvent[] {
    return [this.startEvent(), this.stateEvent()];
  }

  setState(state: RealtimeVoiceOutputMediaState, generation = this.currentGeneration): boolean {
    if (!this.active || generation !== this.currentGeneration) {
      return false;
    }
    if (state === this.state && this.stateGeneration === this.currentGeneration) {
      return true;
    }
    this.state = state;
    this.stateGeneration = this.currentGeneration;
    publish(this.stateEvent());
    return true;
  }

  sendAudio(pcm: Uint8Array, generation = this.currentGeneration): boolean {
    if (!this.active || generation !== this.currentGeneration || pcm.byteLength === 0) {
      return false;
    }
    this.setState("speaking", generation);
    const ptsMs = this.ptsMs();
    const sequence = this.sequence;
    this.sequence += 1;
    this.audioBytes += pcm.byteLength;
    publish({ type: "audio", ...this.common(), sequence, ptsMs, pcm });
    return true;
  }

  clear(reason: RealtimeVoiceOutputMediaClearReason): number {
    if (!this.active) {
      return this.currentGeneration;
    }
    this.currentGeneration += 1;
    this.sequence = 0;
    this.audioBytes = 0;
    publish({ type: "clear", ...this.common(), reason });
    return this.currentGeneration;
  }

  end(reason: "completed" | "error" | "replaced"): void {
    if (!this.active) {
      return;
    }
    const clearReason = reason === "error" ? "error" : reason === "replaced" ? "replace" : "hangup";
    this.clear(clearReason);
    this.setState(reason === "error" ? "error" : "idle");
    this.active = false;
    publish({ type: "session.end", ...this.common(), reason });
    if (sessions.get(this.sessionId) === this) {
      sessions.delete(this.sessionId);
    }
  }
}

/** Register a bounded, asynchronous observer of exact Gateway-owned realtime Talk output PCM. */
export function subscribeRealtimeVoiceOutputMedia(
  params: RealtimeVoiceOutputMediaSubscription,
): () => void {
  if (subscribers.size >= MAX_SUBSCRIBERS) {
    throw new Error(`Realtime Talk output media supports at most ${MAX_SUBSCRIBERS} subscribers`);
  }
  const subscriber: Subscriber = {
    id: processState.nextSubscriberId,
    params,
    queue: [],
    queuedAudioBytes: 0,
    latestGenerationBySession: new Map(),
    draining: false,
    closed: false,
  };
  processState.nextSubscriberId += 1;
  subscribers.set(subscriber.id, subscriber);
  for (const session of sessions.values()) {
    for (const event of session.snapshotEvents()) {
      enqueueForSubscriber(subscriber, event);
    }
  }
  return () => {
    subscriber.closed = true;
    subscriber.queue = [];
    subscriber.queuedAudioBytes = 0;
    subscriber.latestGenerationBySession.clear();
    subscribers.delete(subscriber.id);
  };
}

/** Create the output-media owner for one existing Gateway realtime Talk session. */
export function createRealtimeVoiceOutputMediaSession(params: {
  sessionId: string;
  sessionKey?: string;
}): RealtimeVoiceOutputMediaSession {
  const existing = sessions.get(params.sessionId);
  existing?.end("replaced");
  const session = new OutputMediaSession(
    params.sessionId,
    params.sessionKey,
    existing ? existing.generation + 1 : 1,
  );
  sessions.set(params.sessionId, session);
  return session;
}

export const realtimeVoiceOutputMediaTesting = {
  reset(): void {
    for (const subscriber of subscribers.values()) {
      subscriber.closed = true;
      subscriber.queue = [];
      subscriber.latestGenerationBySession.clear();
    }
    subscribers.clear();
    sessions.clear();
    processState.nextSubscriberId = 1;
  },
  snapshot(): {
    subscribers: Array<{
      queueDepth: number;
      queuedAudioBytes: number;
      trackedSessions: number;
    }>;
  } {
    return {
      subscribers: [...subscribers.values()].map((subscriber) => ({
        queueDepth: subscriber.queue.length,
        queuedAudioBytes: subscriber.queuedAudioBytes,
        trackedSessions: subscriber.latestGenerationBySession.size,
      })),
    };
  },
};
