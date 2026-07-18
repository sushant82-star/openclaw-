// Plugin runtime facade for provider-neutral realtime Talk media attachment.
import { subscribeRealtimeVoiceOutputMedia } from "../../talk/output-media.js";
import type { PluginRuntime } from "./types.js";

export function createRuntimeTalk(): PluginRuntime["talk"] {
  return {
    subscribeOutputMedia: subscribeRealtimeVoiceOutputMedia,
  };
}
