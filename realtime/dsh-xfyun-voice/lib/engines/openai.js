/**
 * dsh-xfyun-voice — OpenAI Realtime bridge (host side, P0).
 *
 * The split this file implements: the Realtime model is the *mouth and ears*,
 * and the DSH agent stays the *brain*. The voice model never answers a question
 * about the user's machine itself — it calls `ask_dsh`, the host forwards that
 * to the browser, the browser submits it into the DSH session exactly like a
 * typed message, and the reply comes back here as a tool result.
 *
 * Transport is a server-side WebSocket, not WebRTC: the browser already streams
 * 16 kHz PCM over its one socket to this host, so P0 needs no client audio work
 * and no ephemeral token — the API key never leaves the host process.
 *
 * PCM contract:
 *   mic in      16 kHz mono PCM16 (browser capture rate)
 *   API in/out  24 kHz mono PCM16 (Realtime `audio/pcm`)
 *   playback    forwarded at 24 kHz; the client reads the rate from
 *               `speak-start`, so it resamples on playback itself
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectWebSocket } from "../ws-lite.js";
import { ASK_DSH_TOOL, DEFAULT_INSTRUCTIONS, resamplePcm16 } from "./contract.js";

export { ASK_DSH_TOOL, DEFAULT_INSTRUCTIONS, resamplePcm16 };

/** Realtime model; overridable for a spike on a newer snapshot. */
export const REALTIME_MODEL = process.env.DSH_XFYUN_REALTIME_MODEL?.trim() || "gpt-realtime-2.1";
/** Voice used for spoken replies. `marin`/`cedar` are the natural-sounding pair. */
export const REALTIME_VOICE = process.env.DSH_XFYUN_REALTIME_VOICE?.trim() || "marin";

const REALTIME_URL = "wss://api.openai.com/v1/realtime";
/** `audio/pcm` is 24 kHz mono PCM16 on both directions. */
export const API_RATE = 24_000;
/** Browser capture rate, unchanged from the iat path. */
export const MIC_RATE = 16_000;
/** Audio held while the session configures: 3 s is plenty and bounds memory. */
const MAX_HELD_BYTES = MIC_RATE * 2 * 3;

/** True when the environment asks for the realtime path. */
export function realtimeEnabled() {
  const flag = process.env.DSH_XFYUN_REALTIME?.trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes";
}

/**
 * Read `OPENAI_API_KEY` from the host env, then DSH's secret file.
 * The value is only ever handed to the socket handshake — never logged.
 * @returns the key, or undefined when unavailable.
 */
export function openaiKey() {
  const fromEnv = process.env.DSH_SECRET_OPENAI_API_KEY?.trim();
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  let store;
  try {
    store = JSON.parse(readFileSync(join(home, "bot", "secrets.json"), "utf8"));
  } catch {
    return undefined;
  }
  const secrets = Array.isArray(store?.secrets) ? store.secrets : [];
  const entry = secrets.find((item) => item?.name === "OPENAI_API_KEY");
  const value = typeof entry?.value === "string" ? entry.value.trim() : "";
  return value === "" ? undefined : value;
}

/**
 * One live conversation with the Realtime API.
 *
 * Callbacks, all optional:
 *   onAudio(pcm24)            model speech, 24 kHz mono PCM16
 *   onSpeechStart()           server VAD heard the user start talking
 *   onSpeechStop()            server VAD heard the user stop
 *   onToolCall({callId, name, args})
 *   onTranscript({role, text})
 *   onOpen() / onClose() / onError(error)
 */
export class OpenAiEngine {
  /** Engine id used by the config and the registry. */
  get name() {
    return "openai";
  }

  constructor(options = {}) {
    this.apiKey = options.apiKey ?? "";
    this.model = options.model ?? REALTIME_MODEL;
    this.voice = options.voice ?? REALTIME_VOICE;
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
    this.pending = undefined;
    this.open = false;
    this.closed = false;
    /**
     * Whether the server currently has a response in flight. `response.cancel`
     * on an idle session is answered with `response_cancel_not_active`, which is
     * not a failure — it means there was nothing to stop.
     */
    this.responseActive = false;
    /** Set once our `session.update` is acknowledged; audio before that is held. */
    this.configured = false;
    /** Microphone audio captured before configuration, sent once it lands. */
    this.held = [];
    this.heldBytes = 0;
    /** Counters for the journal: bytes of model audio, bytes of mic audio. */
    this.audioBytes = 0;
    this.micBytes = 0;
    /** Assistant transcript of the reply in progress. */
    this.speaking = "";
    /** call ids already dispatched, so a repeated event cannot run the tool twice. */
    this.dispatched = new Set();
  }

  /** Open the socket and configure the session. */
  connect() {
    if (this.closed || this.pending !== undefined || this.open) return;
    // The adapter resolves its own credential, so the host never has to know
    // which provider a key belongs to.
    if (this.apiKey === "") this.apiKey = openaiKey() ?? "";
    if (this.apiKey === "") {
      this.onError?.(new Error(`${this.name}: OpenAI API key 不可用`));
      return;
    }
    const url = `${REALTIME_URL}?model=${encodeURIComponent(this.model)}`;
    this.logger?.info?.(`xfyun-voice: realtime.connecting model=${this.model}`);
    this.pending = connectWebSocket(url, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
      onOpen: (connection) => {
        this.pending = undefined;
        this.connection = connection;
        this.open = true;
        this.logger?.info?.(`xfyun-voice: realtime.open model=${this.model}`);
        this.configure();
        this.onOpen?.();
      },
      onText: (text) => {
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          this.logger?.warn?.("xfyun-voice: realtime.bad-json");
          return;
        }
        try {
          this.handle(message);
        } catch (error) {
          this.logger?.warn?.(`xfyun-voice: realtime.handler-failed message=${message?.type ?? "-"} error=${error?.message ?? error}`);
        }
      },
      onClose: () => {
        this.pending = undefined;
        this.open = false;
        this.connection = undefined;
        this.logger?.info?.("xfyun-voice: realtime.close");
        this.onClose?.();
      },
      onError: (error) => {
        this.pending = undefined;
        this.open = false;
        this.logger?.warn?.(`xfyun-voice: realtime.connect-failed message=${error?.message ?? error}`);
        this.onError?.(error);
      },
    });
  }

  /** Push the session configuration; sent again after every reconnect. */
  configure() {
    this.send({
      type: "session.update",
      session: {
        type: "realtime",
        model: this.model,
        instructions: this.instructions,
        output_modalities: ["audio"],
        audio: {
          input: {
            format: { type: "audio/pcm", rate: API_RATE },
            // Transcripts are for the journal and for "what did it hear" tests,
            // never for driving the UI.
            transcription: { model: "gpt-4o-mini-transcribe" },
            turn_detection: {
              type: "server_vad",
              threshold: 0.5,
              prefix_padding_ms: 300,
              silence_duration_ms: 500,
              create_response: true,
              interrupt_response: true,
            },
          },
          output: {
            format: { type: "audio/pcm", rate: API_RATE },
            voice: this.voice,
          },
        },
        tools: this.tools,
        tool_choice: "auto",
      },
    });
  }

  /**
   * Send one microphone frame.
   * @param pcm - mono PCM16 at `rate`.
   * @param rate - input sample rate; the browser sends 16 kHz.
   */
  appendMic(pcm, rate = MIC_RATE) {
    if (this.closed || pcm.length < 2) return;
    const audio = resamplePcm16(pcm, rate, API_RATE);
    if (audio.length < 2) return;
    this.micBytes += audio.length;
    if (!this.configured) {
      // Audio sent before `session.updated` would run under the default session:
      // no instructions, no tools. Holding it means the opening words of a call
      // are heard rather than silently reinterpreted.
      this.held.push(audio);
      this.heldBytes += audio.length;
      while (this.heldBytes > MAX_HELD_BYTES && this.held.length > 1) {
        this.heldBytes -= this.held.shift().length;
      }
      return;
    }
    this.send({ type: "input_audio_buffer.append", audio: audio.toString("base64") });
  }

  /** Deliver audio captured before the session configuration landed. */
  flushHeldMic() {
    if (this.held === undefined || this.held.length === 0) return;
    const merged = Buffer.concat(this.held);
    this.held = [];
    this.heldBytes = 0;
    this.send({ type: "input_audio_buffer.append", audio: merged.toString("base64") });
    this.logger?.info?.(`xfyun-voice: realtime.flushed-held bytes=${merged.length}`);
  }

  /** Hand a finished DSH reply back as the tool result, and let the model speak. */
  sendToolResult(callId, output) {
    if (!this.open) return;
    const text = typeof output === "string" ? output : String(output ?? "");
    this.logger?.info?.(`xfyun-voice: realtime.tool-result call=${callId} chars=${text.length}`);
    this.send({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: callId, output: text },
    });
    this.send({ type: "response.create" });
  }

  /**
   * Have the model say one short line, without adding anything to the
   * conversation. Used for progress narration while DSH works.
   * @param line - the sentence to speak.
   */
  speakLine(line) {
    if (!this.open || typeof line !== "string" || line.trim() === "") return;
    this.send({
      type: "response.create",
      response: {
        instructions: `只說這一句話，不要補充、不要開場、不要問問題：「${line}」`,
        output_modalities: ["audio"],
      },
    });
  }

  /** Stop the reply being spoken (barge-in). The DSH turn is not affected. */
  cancelResponse() {
    // Cancelling an idle session only earns an error event, so it is not sent.
    if (!this.open || !this.responseActive) return;
    this.send({ type: "response.cancel" });
  }

  /**
   * Switch the speaking voice mid-session.
   * @param name - an OpenAI Realtime voice id (`marin`, `cedar`, `coral`, …).
   */
  setVoice(name) {
    if (!this.open || typeof name !== "string" || name.trim() === "") return;
    this.voice = name.trim();
    this.send({ type: "session.update", session: { type: "realtime", audio: { output: { voice: this.voice } } } });
    this.logger?.info?.(`xfyun-voice: realtime.voice voice=${this.voice}`);
  }

  /**
   * Send a typed user turn. Not used by the voice path — it exists so the
   * self-test can drive the model without a microphone.
   * @param text - the user message.
   */
  sendUserText(text) {
    if (!this.open) return;
    this.send({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    this.send({ type: "response.create" });
  }

  /** Close the socket and stop everything. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.pending?.close();
    this.pending = undefined;
    this.connection?.closeWith(1000, "");
    this.connection = undefined;
    this.open = false;
  }

  send(message) {
    if (this.connection === undefined) return;
    this.connection.send(JSON.stringify(message));
  }

  /** Dispatch one server event. */
  handle(message) {
    const type = typeof message?.type === "string" ? message.type : "";
    if (type === "error") {
      const detail = message?.error ?? {};
      const code = String(detail.code ?? "");
      // Benign: the session simply had nothing in flight, or the reply the
      // caller wanted to stop had already finished. Treating these as fatal
      // tore down a healthy session and sent the microphone back to iat.
      if (
        code === "response_cancel_not_active" ||
        code === "conversation_already_has_active_response" ||
        code === "input_audio_buffer_commit_empty"
      ) {
        this.logger?.debug?.(`xfyun-voice: realtime.ignored-error code=${code}`);
        return;
      }
      this.logger?.warn?.(
        `xfyun-voice: realtime.error code=${code || "-"} type=${detail.type ?? "-"} message=${String(detail.message ?? "").slice(0, 200)}`,
      );
      this.onError?.(new Error(`${code || "realtime"}: ${detail.message ?? "unknown"}`));
      return;
    }
    if (type === "session.updated") {
      this.configured = true;
      this.flushHeldMic();
      return;
    }
    if (type === "session.created") {
      this.logger?.info?.(`xfyun-voice: realtime.session type=${type} voice=${this.voice}`);
      return;
    }
    if (type === "input_audio_buffer.speech_started") {
      this.speaking = "";
      this.onSpeechStart?.();
      return;
    }
    if (type === "input_audio_buffer.speech_stopped") {
      this.onSpeechStop?.();
      return;
    }
    if (type === "conversation.item.input_audio_transcription.completed") {
      const text = typeof message.transcript === "string" ? message.transcript : "";
      if (text.trim() !== "") this.onTranscript?.({ role: "user", text });
      return;
    }
    if (type === "response.created") {
      this.responseActive = true;
      return;
    }
    // GA renamed `response.audio.delta` to `response.output_audio.delta`; accept
    // both so a model pinned to an older snapshot keeps working.
    if (type === "response.output_audio.delta" || type === "response.audio.delta") {
      const delta = typeof message.delta === "string" ? message.delta : "";
      if (delta === "") return;
      const pcm = Buffer.from(delta, "base64");
      this.audioBytes += pcm.length;
      this.onAudio?.(pcm);
      return;
    }
    if (type === "response.output_audio_transcript.delta" || type === "response.audio_transcript.delta") {
      if (typeof message.delta === "string") this.speaking += message.delta;
      return;
    }
    if (type === "response.output_audio_transcript.done" || type === "response.audio_transcript.done") {
      const text = (this.speaking || String(message.transcript ?? "")).trim();
      this.speaking = "";
      if (text !== "") this.onTranscript?.({ role: "assistant", text });
      return;
    }
    if (type === "response.function_call_arguments.done") {
      this.dispatchTool(message.call_id, message.name, message.arguments);
      return;
    }
    if (type === "response.output_item.done") {
      const item = message?.item;
      if (item?.type === "function_call") this.dispatchTool(item.call_id, item.name, item.arguments);
      return;
    }
    if (type === "response.done") {
      this.responseActive = false;
      const usage = message?.response?.usage;
      if (usage !== undefined) {
        this.logger?.debug?.(
          `xfyun-voice: realtime.usage in=${usage.input_tokens ?? "-"} out=${usage.output_tokens ?? "-"} audio=${this.audioBytes}`,
        );
      }
      this.onResponseDone?.({
        status: message?.response?.status ?? "",
        usage: usage ?? undefined,
      });
      return;
    }
  }

  /** Run one tool call once, whatever event carried it. */
  dispatchTool(callId, name, rawArguments) {
    const id = typeof callId === "string" ? callId : "";
    if (id === "" || this.dispatched.has(id)) return;
    this.dispatched.add(id);
    let args = {};
    try {
      args = typeof rawArguments === "string" && rawArguments !== "" ? JSON.parse(rawArguments) : {};
    } catch {
      args = {};
    }
    const query = typeof args?.query === "string" ? args.query.trim() : "";
    this.logger?.info?.(
      `xfyun-voice: realtime.tool-call name=${name ?? "-"} call=${id} query=${query === "" ? "(empty)" : `${query.length} chars`}`,
    );
    this.onToolCall?.({ callId: id, name: typeof name === "string" ? name : "", args, query });
  }
}
