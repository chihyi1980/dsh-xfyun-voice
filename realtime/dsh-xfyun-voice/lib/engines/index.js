/**
 * dsh-xfyun-voice — the engine registry.
 *
 * One entry per provider. `lib/index.js` asks for an engine by name and only
 * ever touches the contract in `./contract.js`, so an A/B between two
 * providers is a config line, not a code change:
 *
 * ```yaml
 * - id: xfyun-voice
 *   name: "dsh-xfyun-voice"
 *   config:
 *     realtime: true
 *     engine: openai      # or whatever else this file registers
 * ```
 *
 * Each adapter is an independent file that owns its provider's transport,
 * protocol quirks and credential lookup. Nothing else in the plugin changes.
 */

import { GeminiEngine } from "./gemini.js";
import { OpenAiEngine } from "./openai.js";

/** provider id → adapter class. Add a line here to make an engine selectable. */
const REGISTRY = new Map([
  ["openai", OpenAiEngine],
  ["gemini", GeminiEngine],
]);

/**
 * Provider ids this build can run.
 * @returns the ids, in registration order.
 */
export function engineKinds() {
  return [...REGISTRY.keys()];
}

/**
 * Build one engine instance.
 * @param kind - provider id from `engineKinds()`.
 * @param options - see the contract in `./contract.js`.
 * @returns an engine implementing the contract.
 * @throws when the id is unknown, so a typo in config fails loudly at startup.
 */
export function createEngine(kind, options = {}) {
  const Engine = REGISTRY.get(kind);
  if (Engine === undefined) {
    throw new Error(`unknown voice engine "${kind}" (known: ${engineKinds().join(", ")})`);
  }
  return new Engine(options);
}

export { GeminiEngine, OpenAiEngine };
