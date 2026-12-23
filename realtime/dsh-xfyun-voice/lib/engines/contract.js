/**
 * dsh-xfyun-voice — the voice-engine contract every adapter implements.
 *
 * The plugin's job is split in two, and this file is the seam between them:
 *
 *   mouth + ears  ── engine ──▶  connect, stream microphone audio in,
 *                                 stream model audio out, run one tool call
 *
 *   brain         ── DSH   ──▶  `ask_dsh` runs a real turn and returns a
 *                                 short spoken summary
 *
 * Everything above the seam — the WebSocket route, the browser's playback
 * queue, the `ask_dsh` round trip, the summary cut, barge-in bookkeeping —
 * is engine-agnostic and lives in `lib/index.js` and `lib/client.js`. Adding a
 * provider therefore means writing one adapter, not touching the pipeline.
 *
 * ## Required surface
 *
 * ```js
 * class Engine {
 *   constructor(options)        // see EngineOptions below
 *   connect()                   // open the session; calls onOpen()
 *   appendMic(pcm, rate)        // one microphone frame (mono PCM16)
 *   sendToolResult(callId, text)// hand the finished DSH reply back
 *   speakLine(line)             // say one short line without adding a turn
 *   cancelResponse()            // stop speaking; the DSH turn is untouched
 *   setVoice(name)              // best-effort mid-session voice change
 *   close()                     // hang up and release everything
 *   get name()                  // stable engine id, e.g. "openai"
 * }
 * ```
 *
 * ## Options (all optional except apiKey)
 *
 * ```js
 * {
 *   apiKey,                          // provider credential, host-side only
 *   model, voice,                    // provider defaults when omitted
 *   instructions,                    // system prompt; DEFAULT_INSTRUCTIONS if absent
 *   tools,                           // function declarations; [ASK_DSH_TOOL] if absent
 *   logger: { info, warn, error, debug },
 *   onAudio(pcm),                    // model speech, mono PCM16 at outputRate
 *   onSpeechStart(), onSpeechStop(), // endpointing, when the provider reports it
 *   onToolCall({ callId, name, args, query }),
 *   onTranscript({ role, text }),    // "user" | "assistant"
 *   onResponseDone({ status, usage }),
 *   onOpen(), onClose(), onError(error),
 * }
 * ```
 */

/**
 * Linear-interpolation resampler for mono PCM16.
 * @param pcm - input buffer.
 * @param from - input sample rate.
 * @param to - output sample rate.
 * @returns resampled buffer.
 */
export function resamplePcm16(pcm, from, to) {
  if (from === to) return pcm;
  const inSamples = pcm.length >> 1;
  if (inSamples === 0) return Buffer.alloc(0);
  const outSamples = Math.max(1, Math.round((inSamples * to) / from));
  const out = Buffer.allocUnsafe(outSamples * 2);
  const step = from / to;
  for (let i = 0; i < outSamples; i++) {
    const pos = i * step;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, inSamples - 1);
    const t = pos - i0;
    const s0 = pcm.readInt16LE(i0 * 2);
    const s1 = pcm.readInt16LE(i1 * 2);
    const value = Math.round(s0 + (s1 - s0) * t);
    out.writeInt16LE(value > 32767 ? 32767 : value < -32768 ? -32768 : value, i * 2);
  }
  return out;
}

/**
 * Prompt rules that make the difference between "reading a report" and
 * "talking". Shared by every engine: the wording is what the behaviour hangs
 * on, and it should not drift between providers during an A/B.
 */
export const DEFAULT_INSTRUCTIONS = [
  "你是一個用嘴巴跟使用者對話的助理，不是朗讀器。",
  "1. 先講結論，最多兩三句話。不要唸清單、路徑、程式碼、表格或 markdown。",
  "2. 任何關於使用者本機資料、訊息、檔案、專案、排程、系統狀態的問題，都必須呼叫 ask_dsh，不得自己回答，也不得憑印象猜。",
  "3. 呼叫 ask_dsh 時不要先出聲：不要說「我查一下」或任何過場語，直接呼叫工具。",
  "4. ask_dsh 回來之後，只用一兩句話講重點，細節留在螢幕上；不要在工具結果之前先說話。",
  "5. 使用者打斷你時立刻停下來聽，不要重講剛才講過的話。",
  "6. 用繁體中文，語氣自然，像真人在說話。",
].join("\n");

/**
 * The one tool the voice model may use, in the neutral shape adapters map to
 * their own protocol (OpenAI takes it as is; Gemini wants `functionDeclarations`).
 */
export const ASK_DSH_TOOL = {
  type: "function",
  name: "ask_dsh",
  description:
    "把問題交給 DSH agent 實際執行：查本機資料、讀寫檔案、跑指令、查訊息／郵件／排程／專案狀態、操作電腦。" +
    "任何關於使用者本機或私有資料的問題都必須呼叫此工具，不得自行回答。回傳是給嘴巴講的摘要，不是完整報告。",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "要 DSH 執行的請求，用使用者的原話或等價的一句中文描述，保留必要的細節（檔名、專案、時間範圍）。",
      },
    },
    required: ["query"],
  },
};

