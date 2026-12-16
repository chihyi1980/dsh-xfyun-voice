/**
 * dsh-xfyun-voice — Google Gemini Live adapter.
 *
 * Same contract as `./contract.js`; the differences from the OpenAI adapter are
 * all in the provider protocol:
 *
 * - Auth is the `x-goog-api-key` **header**. The documented `?key=` query form
 *   answers `API key not valid` even for a good key, which reads like a bad
 *   credential and is really an auth-placement problem.
 * - The endpoint speaks JSON in **binary** WebSocket frames, not text.
 * - Input audio is 16 kHz natively, so the microphone path needs no resampling;
 *   output is 24 kHz, same as OpenAI, and the client already plays any rate.
 * - There is no `response.cancel`; the model stops on its own server VAD, and a
 *   barge-in only has to stop local playback.
 *
 * Setup is confirmed by `setupComplete`; until it arrives the session is not
 * usable, so `connect()` does not report success on the socket opening alone.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { connectWebSocket } from "../ws-lite.js";
import { ASK_DSH_TOOL, DEFAULT_INSTRUCTIONS, resamplePcm16 } from "./contract.js";

/** Live endpoint; `v1beta` is the only version serving BidiGenerateContent. */
const GEMINI_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/**
 * Default model: measured against this plugin's own four checks (setup, plain
 * turn, local-data question, tool result follow-up), three runs each.
 *
 * `gemini-4-live` won on first-audio time by roughly 2× — 391/390/467 ms against
 * `gemini-3.8-live`'s 749/804/613 ms — with the same correct tool behaviour and
 * the same short post-tool summary. An earlier choice of 3.8 was made without
 * measuring 4 at all; the numbers above are what settled it.
 *
 * `models/gemini-2.5-flash-native-audio-latest` is the speech-native one and
 * sounds closest to a real call, but it **fabricated an answer instead of
 * calling `ask_dsh`** on a follow-up turn — reproduced, not a fluke. It stays
 * available as a config value for an A/B on sound alone.
 *
 * `GET /v1beta/models` is the authority on what a key may use — filter
 * `supportedGenerationMethods` for `bidiGenerateContent`; only about a dozen
 * qualify, and choosing by name alone fails with "not supported for
 * bidiGenerateContent".
 */
export const GEMINI_MODEL = process.env.DSH_XFYUN_GEMINI_MODEL?.trim() || "models/gemini-4-live";

/** Live voices; `Puck` and `Aoede` are the Mandarin-capable defaults people use. */
export const GEMINI_VOICE = process.env.DSH_XFYUN_GEMINI_VOICE?.trim() || "Puck";

/**
 * Optional `languageCode` for `speechConfig`.
 *
 * Unset by default: several Live models reject codes that look obvious
 * (`zh-TW` is refused by the native-audio models) and then auto-detect anyway.
 * Set `DSH_XFYUN_GEMINI_LANG` only when a model is known to accept it.
 */
export const GEMINI_LANGUAGE = process.env.DSH_XFYUN_GEMINI_LANG?.trim() || "";

/** Gemini takes 16 kHz PCM in and returns 24 kHz PCM out. */
const INPUT_RATE = 16_000;
/** ~100 ms of 16 kHz mono PCM16, the write size the API examples use. */
const MIC_CHUNK_BYTES = INPUT_RATE * 2 / 10;
/** Audio held while the session sets up: 3 s is plenty and bounds memory. */
const MAX_HELD_BYTES = INPUT_RATE * 2 * 3;
const OUTPUT_RATE = 24_000;

/** Read `GEMINI_API_KEY` from the host env, then DSH's secret file. */
export function geminiKey() {
  const fromEnv = process.env.DSH_SECRET_GEMINI_API_KEY?.trim();
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  // Reuse the OpenAI adapter's secret-file reader: same file, same shape.
  return readSecret("GEMINI_API_KEY");
}

/** Shared secret-file reader; kept local so this adapter stays self-contained. */
function readSecret(name) {
  try {
    const home = process.env.DSH_HOME || join(homedir(), ".dsh");
    const store = JSON.parse(readFileSync(join(home, "bot", "secrets.json"), "utf8"));
    const secrets = Array.isArray(store?.secrets) ? store.secrets : [];
    const entry = secrets.find((item) => item?.name === name);
    const value = typeof entry?.value === "string" ? entry.value.trim() : "";
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}


/**
 * Map the neutral `ask_dsh` tool to Gemini's `functionDeclarations` shape.
 * @param tool - neutral tool definition.
 * @returns one declaration.
 */
function declaration(tool) {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

export class GeminiEngine {
  /** Engine id used by the config and the registry. */
  get name() {
    return "gemini";
  }

  constructor(options = {}) {
    this.apiKey = options.apiKey ?? "";
    this.model = options.model ?? GEMINI_MODEL;
    this.voice = options.voice ?? GEMINI_VOICE;
    this.language = options.language ?? GEMINI_LANGUAGE;
    this.instructions = options.instructions ?? DEFAULT_INSTRUCTIONS;
    this.tools = options.tools ?? [ASK_DSH_TOOL];
    this.logger = options.logger;
    this.onAudio = options.onAudio;
    this.onSpeechStart = options.onSpeechStart;
    this.onSpeechStop = options.onSpeechStop;
    this.onToolCall = options.onToolCall;
    this.onTranscript = options.onTranscript;
    this.onResponseDone = options.onResponseDone;
    this.onOpen = options.onOpen;
    this.onClose = options.onClose;
    this.onError = options.onError;

    this.connection = undefined;
    this.open = false;
    this.closed = false;
    /** True once `setupComplete` arrived; until then the session rejects audio. */
    this.ready = false;

    this.audioBytes = 0;
    this.micBytes = 0;
    /** Microphone audio captured before `setupComplete`, sent once it arrives. */
    this.held = [];
    this.heldBytes = 0;
    /** Assistant text of the turn in progress. */
    this.speaking = "";
    /** User transcription of the turn in progress. */
    this.hearing = "";
    /** Function call ids already dispatched. */
    this.dispatched = new Set();
    /** Latest Live `usageMetadata` reported by the server; absent until it sends one. */
    this.usageMetadata = undefined;
  }

  /** Open the socket and send the session setup. */
  connect() {
    if (this.closed || this.open || this.connection !== undefined) return;
    if (this.apiKey === "") this.apiKey = geminiKey() ?? "";
    if (this.apiKey === "") {
      this.onError?.(new Error(`${this.name}: Gemini API key 不可用`));
      return;
    }
    this.logger?.info?.(`xfyun-voice: gemini.connecting model=${this.model}`);
    this.connection = connectWebSocket(GEMINI_URL, {
      // Header, not `?key=`: the query form is rejected with a misleading
      // "API key not valid" even for a valid key.
      headers: { "x-goog-api-key": this.apiKey },
      onOpen: (connection) => {
        this.connection = connection;
        this.open = true;
        this.setup();
      },
      onText: (text) => this.receive(text),
      onBinary: (buffer) => this.receive(buffer.toString("utf8")),
      onClose: (info) => {
        const reason = typeof info?.reason === "string" ? info.reason : "";
        const code = info?.code;
        this.connection = undefined;
        this.open = false;
        this.ready = false;
        this.logger?.info?.(
          `xfyun-voice: gemini.close code=${code ?? "-"} reason=${reason === "" ? "-" : reason.slice(0, 200)}`,
        );
        // A close before setup completed is a failed startup, not a normal hangup.
        if (!this.ready && reason !== "") this.onError?.(new Error(reason));
        this.onClose?.();
      },
      onError: (error) => {
        this.connection = undefined;
        this.open = false;
        this.logger?.warn?.(`xfyun-voice: gemini.connect-failed message=${error?.message ?? error}`);
        this.onError?.(error);
      },
    });
  }

  /** Send the one-time session configuration. */
  setup() {
    this.send({
      setup: {
        model: this.model,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } },
            // Omitted unless configured: the native-audio models reject some
            // plausible codes outright and auto-detect otherwise.
            ...(this.language === "" ? {} : { languageCode: this.language }),
          },
        },
        systemInstruction: { parts: [{ text: this.instructions }] },
        tools: [{ functionDeclarations: this.tools.map(declaration) }],
        // Transcriptions are for the journal and for "what did it hear" tests.
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    });
  }

  /**
   * Send one microphone frame.
   * @param pcm - mono PCM16 at `rate`.
   * @param rate - input sample rate; the browser sends 16 kHz, which is native.
   */
  appendMic(pcm, rate = INPUT_RATE) {
    if (this.closed || pcm.length < 2) return;
    const audio = resamplePcm16(pcm, rate, INPUT_RATE);
    if (audio.length < 2) return;
    this.micBytes += audio.length;
    if (!this.ready) {
      // Reaching `setupComplete` takes about a second, and the browser starts
      // streaming the moment the call opens. Dropping that window clipped the
      // opening words of every call, so it is held instead and flushed below.
      this.held.push(audio);
      this.heldBytes += audio.length;
      while (this.heldBytes > MAX_HELD_BYTES && this.held.length > 1) {
        this.heldBytes -= this.held.shift().length;
      }
      return;
    }
    this.sendAudio(audio);
  }

  /** Send PCM16 to the session, split into ~100 ms writes. */
  sendAudio(audio) {
    for (let offset = 0; offset < audio.length; offset += MIC_CHUNK_BYTES) {
      const slice = audio.subarray(offset, offset + MIC_CHUNK_BYTES);
      this.send({
        realtimeInput: { audio: { data: slice.toString("base64"), mimeType: `audio/pcm;rate=${INPUT_RATE}` } },
      });
    }
  }

  /** Deliver the audio captured before the session finished setting up. */
  flushHeldMic() {
    if (this.held.length === 0) return;
    const merged = Buffer.concat(this.held);
    this.held = [];
    this.heldBytes = 0;
    this.sendAudio(merged);
    this.logger?.info?.(`xfyun-voice: gemini.flushed-held bytes=${merged.length}`);
  }

  /** Hand a finished DSH reply back as the tool result. */
  sendToolResult(callId, output) {
    if (!this.ready) return;
    const text = typeof output === "string" ? output : String(output ?? "");
    this.logger?.info?.(`xfyun-voice: gemini.tool-result call=${callId} chars=${text.length}`);
    this.send({
      toolResponse: {
        functionResponses: [{ id: callId, name: "ask_dsh", response: { result: text } }],
      },
    });
  }

  /**
   * Say one short line without adding a turn.
   *
   * Live has no "respond with exactly this", so the line goes in as a user turn
   * with an instruction wrapper — the same shape the OpenAI adapter uses for
   * narration, expressed the way this API can accept it.
   * @param line - the sentence to speak.
   */
  speakLine(line) {
    if (!this.ready || typeof line !== "string" || line.trim() === "") return;
    this.send({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: `[系統] 只說這一句，不要補充、不要開場：${line}` }] }],
        turnComplete: true,
      },
    });
  }

  /** Stop speaking. Live has no cancel call: its own VAD ends the turn. */
  cancelResponse() {
    this.logger?.debug?.("xfyun-voice: gemini.cancel ignored (server VAD owns interruption)");
  }

  /** Live does not support changing voice mid-session. */
  setVoice(name) {
    this.logger?.info?.(`xfyun-voice: gemini.voice-change-ignored voice=${name} (requires a new session)`);
  }

  /** Send a typed user turn. Used by the self-test. */
  sendUserText(text) {
    if (!this.ready) return;
    this.send({
      clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true },
    });
  }

  /** Hang up. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.open = false;
    this.connection?.closeWith(1000, "");
    this.connection = undefined;
  }

  send(message) {
    if (this.connection === undefined) return;
    this.connection.send(JSON.stringify(message));
  }

  /** Dispatch one server payload (always JSON, in either frame type). */
  receive(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      this.logger?.warn?.("xfyun-voice: gemini.bad-json");
      return;
    }
    try {
      this.handle(message);
    } catch (error) {
      this.logger?.warn?.(`xfyun-voice: gemini.handler-failed error=${error?.message ?? error}`);
    }
  }

  handle(message) {
    // Live reports token usage separately from the transcript; keep only the
    // numeric metadata for the host's usage ledger.
    const reportedUsage = message?.usageMetadata ?? message?.serverContent?.usageMetadata;
    if (reportedUsage !== null && typeof reportedUsage === "object") {
      this.usageMetadata = { ...(this.usageMetadata ?? {}), ...reportedUsage };
    }
    if (message?.setupComplete !== undefined) {
      this.ready = true;
      this.logger?.info?.(`xfyun-voice: gemini.open model=${this.model} voice=${this.voice}`);
      this.flushHeldMic();
      this.onOpen?.();
      return;
    }
    if (message?.error !== undefined) {
      const detail = message.error;
      const text = String(detail?.message ?? "").slice(0, 300);
      this.logger?.warn?.(`xfyun-voice: gemini.error code=${detail?.code ?? "-"} message=${text}`);
      this.onError?.(new Error(text === "" ? "gemini: unknown error" : text));
      return;
    }
    if (message?.toolCall !== undefined) {
      for (const call of message.toolCall.functionCalls ?? []) {
        this.dispatchTool(call?.id, call?.name, call?.args);
      }
      return;
    }
    if (message?.goAway !== undefined) {
      // The session is about to end; the host's reconnect story is its own step.
      this.logger?.info?.(`xfyun-voice: gemini.go-away timeLeft=${message.goAway.timeLeft ?? "-"}`);
      return;
    }
    const content = message?.serverContent;
    if (content === undefined) return;

    if (content.interrupted === true) {
      this.speaking = "";
      this.onSpeechStart?.();
    }
    const transcription = content.inputTranscription ?? content.outputTranscription;
    if (transcription !== undefined && typeof transcription.text === "string") {
      if (content.inputTranscription !== undefined) this.hearing += transcription.text;
      else this.speaking += transcription.text;
    }
    for (const part of content.modelTurn?.parts ?? []) {
      const data = part?.inlineData?.data;
      if (typeof data !== "string" || data === "") continue;
      const pcm = Buffer.from(data, "base64");
      this.audioBytes += pcm.length;
      this.onAudio?.(pcm);
    }
    if (content.turnComplete === true) {
      const heard = this.hearing.trim();
      const said = this.speaking.trim();
      this.hearing = "";
      this.speaking = "";
      if (heard !== "") this.onTranscript?.({ role: "user", text: heard });
      if (said !== "") this.onTranscript?.({ role: "assistant", text: said });
      this.onResponseDone?.({ status: "completed", usage: undefined });
    }
  }

  /** Run one tool call once, whatever event carried it. */
  dispatchTool(callId, name, args) {
    const id = typeof callId === "string" && callId !== "" ? callId : `call_${this.dispatched.size + 1}`;
    if (this.dispatched.has(id)) return;
    this.dispatched.add(id);
    const query = typeof args?.query === "string" ? args.query.trim() : "";
    this.logger?.info?.(
      `xfyun-voice: gemini.tool-call name=${name ?? "-"} call=${id} query=${query === "" ? "(empty)" : `${query.length} chars`}`,
    );
    this.onToolCall?.({ callId: id, name: typeof name === "string" ? name : "", args: args ?? {}, query });
  }
}
