/**
 * dsh-xfyun-voice — stable entry point for the voice engine.
 *
 * The engine used to live here. It now lives in `lib/engines/`, one adapter per
 * provider, because the interesting choice is *which* provider, not how one of
 * them works. This file stays as the plugin's public surface so existing
 * imports (self-tests, the host module) keep working unchanged.
 *
 * New code should import from `./engines/index.js` or `./engines/contract.js`.
 */

export {
  API_RATE,
  MIC_RATE,
  OpenAiEngine,
  REALTIME_MODEL,
  REALTIME_VOICE,
  openaiKey,
  realtimeEnabled,
} from "./engines/openai.js";

export { ASK_DSH_TOOL, DEFAULT_INSTRUCTIONS, resamplePcm16 } from "./engines/contract.js";

export { createEngine, engineKinds } from "./engines/index.js";

export { GEMINI_MODEL, GEMINI_VOICE, GeminiEngine, geminiKey } from "./engines/gemini.js";

/** The OpenAI adapter, under the name the first version of this file used. */
export { OpenAiEngine as RealtimeBridge } from "./engines/openai.js";
