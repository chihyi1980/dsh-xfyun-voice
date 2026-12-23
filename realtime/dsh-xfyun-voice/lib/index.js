/**
 * dsh-xfyun-voice — host half.
 *
 * Registers `/xfyun-voice/ws` on DSH's own web server and carries two iFlytek
 * streams over that one socket:
 *
 *  - `iat` (speech-to-text): browser PCM frames in, transcripts out.
 *  - `tts` (text-to-speech): `{type:"speak", id, text}` in, 16 kHz PCM frames
 *    plus `speak-start` / `speak-end` out. Two engines share that path: UTS
 *    (超拟人语音合成, the `x6_`/`x5_`/`x4_` voices) and the legacy v2 service.
 *
 * Assistant replies are spoken automatically: the plugin watches durable
 * `session/event` records, buffers the assistant text of each turn, and speaks
 * it when `turn/end` closes that turn. Signing happens here only: the apiSecret
 * never reaches the browser and is never logged.
 */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { acceptWebSocket } from "./ws-lite.js";
import { API_RATE, REALTIME_VOICE, createEngine, engineKinds, realtimeEnabled } from "./realtime.js";
import { createUsageLedger } from "./usage-ledger.js";

/** Route as seen by the DSH listener; nginx already strips the `/b/main/` prefix. */
export const ROUTE_PATH = "/xfyun-voice/ws";

/**
 * Voices a browser may select. Anything else is ignored, never forwarded.
 *
 * One list, two services: the first 61 entries are the UTS voices this account
 * has opened in the console (the whole list, dialects included), the last 5 are
 * the legacy v2 voices kept from 0.3. The browser's dropdown carries the same
 * list in the same order.
 *
 * The `x6_` / `x5_` / `x4_` names belong to UTS (超拟人语音合成) and every other
 * name to the legacy v2 endpoint. A name is only valid inside its own family —
 * `aisjiuxu` does not exist on UTS and `x6_*` does not exist on v2. (`xiaoyan`
 * is a v2 voice despite the leading x.)
 *
 * Only voices this account really synthesises belong here: v2 silently answers
 * the same default female voice for unknown vcn values (measured: same PCM md5
 * and 275.9 Hz F0 for x4_lingyuzhao / x5_lingxiaoyue_flow / x5_lingyuzhao and
 * others), so listing them would just mislabel that default.
 */
export const SPEAK_VOICES = [
  "x6_lingxiaoxuan_pro",
  "x6_lingfeiyi_pro",
  "x4_zijin_oral",
  "x4_ziyang_oral",
  "x5_lingxiaotang_flow",
  "x5_lingyuzhao_flow",
  "x6_bokenansheng_pro",
  "x6_cuishounvsheng_pro",
  "x6_daqixuanchuanpiannansheng_mini",
  "x6_dongmanshaonv_pro",
  "x6_dudulibao_pro",
  "x6_feizheChat_pro",
  "x6_ganliannvxing_pro",
  "x6_gaolengnanshen_pro",
  "x6_gufengpangbai_pro",
  "x6_gufengxianv_mini",
  "x6_huajidama_pro",
  "x6_huanlemianbao_pro",
  "x6_huifangnv_pro",
  "x6_huoposhaonian_pro",
  "x6_jingqudaolannvsheng_mini",
  "x6_kongbunvsheng_mini",
  "x6_lingbosong_pro",
  "x6_lingfeibo_pro",
  "x6_lingfeihan_pro",
  "x6_lingfeihao_pro",
  "x6_lingxiaoli_pro",
  "x6_lingxiaoshan_pro",
  "x6_lingxiaoxue_pro",
  "x6_lingxiaoying_pro",
  "x6_lingxiaoyue_pro",
  "x6_lingxiaoyun_pro",
  "x6_lingxiaozhen_pro",
  "x6_lingyouyou_pro",
  "x6_lingyuaner_pro",
  "x6_lingyufei_pro",
  "x6_lingyuyan_pro",
  "x6_pangbainan1_pro",
  "x6_pangbainv1_pro",
  "x6_ranzhinvdazi_pro",
  "x6_ruyadashu_pro",
  "x6_shibingnvsheng_mini",
  "x6_shiwangxiaoxin_pro",
  "x6_taiqiangnuannan_pro",
  "x6_tiexinnanyou_mini",
  "x6_waiguodashu_pro",
  "x6_wennuancixingnansheng_mini",
  "x6_wenrounansheng_mini",
  "x6_wumeinv_pro",
  "x6_wuyediantai_mini",
  "x6_xiangruiyingyu_pro",
  "x6_xiaonaigoudidi_mini",
  "x6_xiaoqiChat_pro",
  "x6_yingxiaonv_pro",
  "x6_youxinanshibing_pro",
  "x6_yulexinwennvsheng_mini",
  "x6_zhantingnanjiedai_pro",
  "x6_zhantingnvjiedai_pro",
  "x6_zhuanyenanzhuchi_pro",
  "x6_zhuanyenvzhuchi_pro",
  "x6_zuixianlibai_pro",
  // Legacy v2 voices: still last so an old stored choice keeps its row.
  "aisjiuxu",
  "xiaoyan",
  "aisxping",
  "aisjinger",
  "aisbabyxu",
];

/** Speech parameters before the browser sends its own (UTS x6: warm male). */
export const DEFAULT_SPEAK = { vcn: "x6_wennuancixingnansheng_mini", speed: 85, volume: 60, pitch: 50 };

/**
 * Which service synthesises a voice. The UTS family is `x6_` / `x5_` / `x4_`;
 * everything else — including the legacy `xiaoyan`, which merely happens to
 * start with an x — goes to v2. The browser applies the same rule.
 * @param vcn - requested voice name.
 * @returns `"uts"` or `"v2"`.
 */
export function speakEngineFor(vcn) {
  const name = typeof vcn === "string" ? vcn.trim().toLowerCase() : "";
  return /^x\d+_/u.test(name) ? "uts" : "v2";
}

/**
 * Speech recognition engines, tried in order until one opens. The large-model
 * service (`spark_asr_v2`) is the default; the two legacy hosts remain as a
 * fallback and can be forced alone with `DSH_XFYUN_IAT=v2`.
 */
const IAT_ENDPOINTS = (() => {
  const large = { url: "wss://iat.cn-huabei-1.xf-yun.com/v1", engine: "slm" };
  const legacy = [
    { url: "wss://iat-api.xfyun.cn/v2/iat", engine: "v2" },
    { url: "wss://ws-api.xfyun.cn/v2/iat", engine: "v2" },
  ];
  const mode = (process.env.DSH_XFYUN_IAT ?? "").trim().toLowerCase();
  return mode === "v2" ? legacy : [large, ...legacy];
})();

/**
 * Service category requested from the large-model endpoint. V2.0 (中英) is
 * `spark_asr_v2`; an app that only opened the older 中文 V1.0 answers to `slm`.
 */
const SLM_DOMAIN = process.env.DSH_XFYUN_IAT_DOMAIN?.trim() || "spark_asr_v2";
/** Service-level answers that mean "this app has no licence for the route". */
const SLM_LICENSE_CODES = new Set([11200, 11201, 10404]);

const TTS_ENDPOINT = "wss://tts-api.xfyun.cn/v2/tts";
/** UTS is a separate service with its own request/response shape. */
const UTS_ENDPOINT = "wss://cbm01.cn-huabei-1.xf-yun.com/v1/private/mcd9m97e6";
/** Both engines return 16 kHz / 16 bit mono raw PCM — what the browser plays. */
const SPEAK_SAMPLE_RATE = 16000;
/** Voice used when UTS has to fall back to the legacy service. */
const UTS_FALLBACK_VCN = "aisjiuxu";
/**
 * v2 streams while it synthesises, so 20 s covers a whole chunk. UTS answers
 * one request with the complete audio, and a long chunk takes correspondingly
 * longer to generate — allow for that instead of failing a healthy request.
 */
const TTS_TIMEOUT_MS = 20_000;
const UTS_TIMEOUT_MS = 60_000;

/** 16 kHz, 16 bit mono = 32 bytes/ms; 40 ms per frame. */
const FRAME_BYTES = 1280;
const FRAME_MS = 40;
const MAX_TAKE_MS = 120_000;
/** The large-model service accepts at most 60 s of audio per session. */
const SLM_MAX_TAKE_MS = 58_000;
/**
 * How long to wait for the status-2 answer after our terminal frame. iFlytek
 * drops an idle socket after 10 s with "server read msg timeout"; closing a
 * little earlier keeps that drop from looking like a crashed connection.
 */
const FINAL_WAIT_MS = 15000;
/** A dead route must not hold a take hostage; move on after this. */
const OPEN_TIMEOUT_MS = 8000;
/**
 * Audio kept for replaying a take on the legacy engine when the large-model
 * service turns out to be unlicensed. 60 s of 16 kHz PCM is ~1.9 MB.
 */
const REPLAY_CAP_BYTES = 2 * 1024 * 1024;
const MAX_QUEUE_BYTES = 8 * 1024 * 1024;

/**
 * How a take's audio reaches upstream.
 *
 * `stream` (default): the 40 ms frames go out while the microphone produces
 * them, so words appear as you speak.
 * `batch`: the take stays local and the whole clip is sent in one burst to the
 * 语音听写 socket after the browser stops recording; only the final result is
 * used. Measured to produce the same text as `stream`, because the service
 * still answers in streaming fashion — it only moves the wait to the end.
 * `ost`: the whole clip is uploaded to 极速录音转写大模型 (OST) and transcribed as
 * a file. A different engine, not a different pacing: this is the one that can
 * actually read a full sentence at once.
 */
const IAT_MODE = (() => {
  const mode = (process.env.DSH_XFYUN_IAT_MODE ?? "").trim().toLowerCase();
  return mode === "batch" ? "batch" : mode === "ost" ? "ost" : "stream";
})();
/** True for the modes that hold the clip and transcribe it after the take. */
const isBatchMode = (mode) => mode === "batch" || mode === "ost";

/**
 * Recognition mode for the next take, re-read every time so a restart is not
 * needed to A/B the three paths: `<DSH_HOME>/bot/voice-iat-mode` containing
 * `stream`, `batch` or `ost` wins over the env default. A missing or unreadable
 * file simply keeps the env value.
 * @returns the mode to use.
 */
export function runtimeIatMode() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  // The workspace copy is the one a Bot may write; the other is for the user.
  // First readable file wins; anything unrecognised falls through.
  for (const path of [join(home, "bot", "workspace", "voice-iat-mode"), join(home, "bot", "voice-iat-mode")]) {
    try {
      const mode = readFileSync(path, "utf8").trim().toLowerCase();
      if (mode === "stream" || mode === "batch" || mode === "ost") return mode;
    } catch {
      /* try the next location */
    }
  }
  return IAT_MODE;
}
/** Frames drained per tick in batch mode — 128 KB per tick keeps backpressure sane. */
const BATCH_BURST_FRAMES = 100;
/**
 * A batch take hands the service the whole clip at once, so the answer comes
 * after the service has transcribed it — measured at 1.9 s for a 7 s clip on a
 * warm route and over 15 s for a 20 s clip. The streamed route answers within
 * a second of the last frame, hence the separate, longer wait.
 */
const BATCH_FINAL_WAIT_MS = 60000;

/**
 * 极速录音转写大模型 (OST): upload the clip, create a job, poll for the answer.
 * Verdict from the field: a 7 s clip answers in 2.1 s, a 20 s clip in 2.4 s.
 */
const OST_UPLOAD_ENDPOINT = "https://upload-ost-api.xfyun.cn/file/upload";
const OST_CREATE_ENDPOINT = "https://ost-api.xfyun.cn/v2/ost/pro_create";
const OST_QUERY_ENDPOINT = "https://ost-api.xfyun.cn/v2/ost/query";
/** Domain/accent that the OST service maps to 中英 free-cut recognition. */
const OST_DOMAIN = "pro_ost_ed";
const OST_ACCENT = "mandarin";
const OST_POLL_MS = 800;
const OST_TIMEOUT_MS = 120000;

/** Downstream speech frames: 100 ms, comfortably under the 3200-byte ceiling. */
const SPEAK_FRAME_BYTES = 3200;
/**
 * UTF-8 bytes of text per tts request. The service rejects very long payloads;
 * 4000 leaves margin under the documented 8000-byte ceiling while keeping a
 * normal reply in one or two requests (fewer audible seams between them).
 */
const TTS_CHUNK_BYTES = 4000;
/** A reply longer than this is spoken only up to here. */
const MAX_SPEAK_CHARS = 2000;
/**
 * The browser reports its microphone level 4x/s for threshold calibration;
 * one journal line every 2 s is plenty to read and stays out of the way.
 */
const VAD_LOG_MS = 2000;

/**
 * A page refresh closes the old socket and opens a new one in the same second
 * a turn ends, so the new connection's `speak-focus` may still be in flight
 * when `speak()` runs. One short retry recovers the reply instead of losing it
 * — but only while no connection is focused on some other session.
 */
const FALLBACK_RETRY_MS = 300;

/**
 * How long a reply held for an open microphone stays worth speaking. Past this
 * the conversation has moved on, and replaying it would be a surprise rather
 * than a recovery.
 */
const PENDING_TTL_MS = 30_000;
/**
 * How much of a finished reply the realtime model is handed. The model turns
 * this into one or two spoken sentences, so the budget is deliberately small:
 * a long tool result is an invitation to read it out.
 */
const REALTIME_SUMMARY_CHARS = 400;
/**
 * How long a voice-model tool call may wait for its DSH turn before the model
 * is told the work is still running. Without this a rejected or dropped
 * submission leaves the conversation permanently waiting.
 *
 * This is the hard release, not the first sign of life: real work on this
 * machine routinely takes a minute or two, and answering the tool call early
 * would throw the real result away (measured: a LINE lookup took 92 s, the
 * 90 s release fired two seconds before the answer arrived).
 */
const REALTIME_TOOL_TIMEOUT_MS = 600_000;
/**
 * Silence this long gets one spoken "still looking" line, call still pending.
 *
 * Shorter than it used to be (20 s): the model no longer says a filler before
 * the tool call, so without this the user would hear dead air from the moment
 * they stop talking until the agent answers.
 */
const REALTIME_PROGRESS_MS = 8_000;
/** Gemini Live usage heartbeat cadence, so a killed host loses at most this much. */
const USAGE_HEARTBEAT_MS = 30_000;
/** Monotonic short id per accepted connection (`c1`, `c2`, …), for the journal. */
let connectionSeq = 0;

export const name = "dsh-xfyun-voice";
export const inject = ["webServer", "connection"];

/** Parsed credentials, memoized. Never exported, never logged. */
let credentialCache;

/**
 * Realtime mode as set by plugin config, or undefined to fall back to the
 * environment. The config wins so a profile can switch the path without a
 * service restart carrying an env var.
 */
let realtimeOverride;

/**
 * Voice as set by plugin config, or undefined to use the built-in default.
 * `marin` is the shipped default; the rest of OpenAI's set is one config line
 * away, which is what makes the voice switchable without a rebuild.
 */
let realtimeVoiceOverride;

/** Which provider adapter this host runs; a config value, not a code change. */
let realtimeEngine = "openai";

/** Whether this host runs the OpenAI mouth instead of the iFlytek one. */
function realtimeOn() {
  return realtimeOverride === undefined ? realtimeEnabled() : realtimeOverride === true;
}

/**
 * Accept both JSON and the loose `appid=... apiKey=... apiSecret=...` form.
 * @param raw - the secret store's env value.
 * @returns `{ appid, apiKey, apiSecret }`, or undefined when a field is missing.
 */
export function parseCredentials(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const out = {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object") {
      const pick = (...keys) => {
        for (const key of keys) if (typeof parsed[key] === "string" && parsed[key] !== "") return parsed[key];
        return undefined;
      };
      out.appid = pick("appid", "appId", "app_id", "APPID");
      out.apiKey = pick("apiKey", "apikey", "api_key", "APIKey");
      out.apiSecret = pick("apiSecret", "apisecret", "api_secret", "APISecret");
    }
  } catch {
    // not JSON — fall through to the key/value scan
  }
  const grab = (pattern) => {
    const match = raw.match(pattern);
    const value = match?.[1];
    // A missing value must not swallow the next field name in the
    // whitespace-separated form (`appid apisecret ...`).
    return value === undefined || /^(?:app[_\s-]?id|api[_\s-]?key|api[_\s-]?secret)$/i.test(value)
      ? undefined
      : value;
  };
  out.appid ??= grab(/app[_\s-]?id\s*[:=]?\s*["']?([A-Za-z0-9]{6,})/i);
  out.apiKey ??= grab(/api[_\s-]?key\s*[:=]?\s*["']?([A-Za-z0-9]{6,})/i);
  out.apiSecret ??= grab(/api[_\s-]?secret\s*[:=]?\s*["']?([A-Za-z0-9]{6,})/i);
  if (!out.appid || !out.apiKey || !out.apiSecret) return undefined;
  return out;
}

/**
 * Read `XFYUN_CREDENTIALS` from `<DSH_HOME>/bot/secrets.json`.
 * The file shape is `{ version, secrets: [{ name, value, ... }] }`.
 * Any read or parse failure is silent — the caller just sees "unavailable".
 * @returns the raw secret string, or undefined. Never logged.
 */
function secretFromStore() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  let store;
  try {
    store = JSON.parse(readFileSync(join(home, "bot", "secrets.json"), "utf8"));
  } catch {
    return undefined;
  }
  const secrets = Array.isArray(store?.secrets) ? store.secrets : [];
  const entry = secrets.find((item) => item?.name === "XFYUN_CREDENTIALS");
  return typeof entry?.value === "string" ? entry.value : undefined;
}

/** Read and memoize the secret-store value: host env first, then DSH's secret file. */
function credentials() {
  if (credentialCache) return credentialCache;
  const parsed = parseCredentials(process.env.DSH_SECRET_XFYUN_CREDENTIALS) ?? parseCredentials(secretFromStore());
  if (parsed !== undefined) credentialCache = parsed;
  return parsed;
}

/**
 * Build a signed iFlytek URL (HMAC-SHA256 over host/date/request-line).
 * @param base - endpoint URL.
 * @param creds - parsed credentials.
 * @returns the authorized wss URL.
 */
function signedUrl(base, creds) {
  const url = new URL(base);
  const date = new Date().toUTCString();
  const origin = `host: ${url.host}\ndate: ${date}\nGET ${url.pathname} HTTP/1.1`;
  const signature = createHmac("sha256", creds.apiSecret).update(origin).digest("base64");
  const authorization = Buffer.from(
    `api_key="${creds.apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`,
  ).toString("base64");
  return `${base}?${new URLSearchParams({ host: url.host, date, authorization }).toString()}`;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Round a tts level to an integer inside the service's 0..100 range. */
function clampSpeakLevel(value, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** `rg` arrives as `[from, to]`; accept a "from-to" string too. */
function parseRange(value) {
  if (Array.isArray(value) && value.length >= 2) return [Number(value[0]), Number(value[1])];
  if (typeof value === "string") {
    const parts = value.split(/[-,]/u).map((part) => Number(part.trim()));
    if (parts.length >= 2 && parts.every((part) => Number.isFinite(part))) return [parts[0], parts[1]];
  }
  return undefined;
}

/**
 * Turn model-facing markdown into something worth hearing: code fences are
 * announced as a placeholder, tables and URLs are dropped, and only the
 * emphasis/heading markers are stripped so the words survive.
 * @param input - raw assistant text.
 * @returns speakable plain text.
 */
export function cleanForSpeech(input) {
  let text = String(input ?? "");
  text = text.replace(/```[\s\S]*?```/gu, "（程式碼，略）。");
  text = text.replace(/^\s*\|.*\|\s*$/gmu, "");
  text = text.replace(/^\s*[-:| ]{4,}\s*$/gmu, "");
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/gu, "");
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1");
  text = text.replace(/<https?:\/\/[^>]*>/gu, "");
  text = text.replace(/https?:\/\/\S+/gu, "");
  text = text.replace(/`([^`]*)`/gu, "$1");
  text = text.replace(/^\s{0,3}#{1,6}\s+/gmu, "");
  text = text.replace(/^\s{0,3}>\s?/gmu, "");
  text = text.replace(/^\s*(?:[-*+]|\d+\.)\s+/gmu, "");
  text = text.replace(/^\s*[-*_=]{3,}\s*$/gmu, "");
  text = text.replace(/(\*\*|__|~~|\*)/gu, "");
  text = text.replace(/<\/?[a-zA-Z][^>]*>/gu, "");
  text = text.replace(/[ \t]+/gu, " ");
  text = text.replace(/\s*\n\s*/gu, "，");
  text = text.replace(/，{2,}/gu, "，");
  text = text.replace(/，([。！？；])/gu, "$1");
  text = text.replace(/([。！？；])，/gu, "$1");
  return text.trim();
}

/**
 * Cut a finished reply down to what the realtime model should be handed.
 *
 * The voice model summarises this into one or two spoken sentences, so handing
 * it the whole report is exactly what makes it read the report. The cut lands
 * on a sentence boundary when one is available, and never mid-character.
 * @param text - raw assistant text.
 * @param maxChars - budget for the tool result.
 * @returns speakable, bounded text.
 */
export function spokenSummary(text, maxChars = REALTIME_SUMMARY_CHARS) {
  const clean = cleanForSpeech(text);
  if (clean.length <= maxChars) return clean;
  const window = clean.slice(0, maxChars);
  const cut = Math.max(
    window.lastIndexOf("。"),
    window.lastIndexOf("！"),
    window.lastIndexOf("？"),
    window.lastIndexOf("；"),
  );
  return (cut > maxChars / 3 ? window.slice(0, cut + 1) : window).trim();
}

/**
 * Split speakable text into tts-sized requests on sentence boundaries.
 * @param text - cleaned text.
 * @param maxBytes - UTF-8 budget per request.
 * @returns non-empty chunks, each within the budget.
 */
export function splitForTts(text, maxBytes = TTS_CHUNK_BYTES) {
  const sentences = text.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? [];
  const out = [];
  let current = "";
  for (const sentence of sentences) {
    if (current !== "" && Buffer.byteLength(current + sentence, "utf8") > maxBytes) {
      out.push(current);
      current = sentence;
    } else {
      current += sentence;
    }
    // A single sentence can still exceed the budget; cut it by characters.
    while (Buffer.byteLength(current, "utf8") > maxBytes) {
      let cut = 0;
      let bytes = 0;
      for (const char of current) {
        bytes += Buffer.byteLength(char, "utf8");
        if (bytes > maxBytes) break;
        cut += char.length;
      }
      if (cut === 0) break;
      out.push(current.slice(0, cut));
      current = current.slice(cut);
    }
  }
  if (current.trim() !== "") out.push(current);
  // A hard split can leave a lone "。" behind; fold such slivers into the
  // previous request instead of paying a round-trip for one character.
  const merged = [];
  for (const chunk of out) {
    if (chunk.trim() === "") continue;
    if (merged.length > 0 && Buffer.byteLength(chunk, "utf8") < 12) {
      merged[merged.length - 1] += chunk;
      continue;
    }
    merged.push(chunk);
  }
  return merged;
}

/** One failed synthesis attempt, tagged with the engine and its error code. */
class SynthesisError extends Error {
  constructor(engine, code, message) {
    super(message);
    this.name = "SynthesisError";
    this.engine = engine;
    this.code = code;
  }
}

/**
 * One spoken reply: synthesized sentence by sentence on the same browser
 * socket, so playback starts on the first audio frame instead of the last.
 *
 * Exported for the self-test: it drives one utterance with settings the
 * browser-facing whitelist would reject (to exercise the UTS → v2 fallback).
 */
export class Utterance {
  constructor(socket, log, id, text, onDone, settings = DEFAULT_SPEAK, sessionId, page) {
    this.socket = socket;
    this.log = log;
    this.id = id;
    /**
     * Raw text as handed in. Kept so a reply cancelled before its first audio
     * frame can be held for later instead of being lost.
     */
    this.text = typeof text === "string" ? text : "";
    /** Session this reply belongs to; the browser ignores other sessions' replies. */
    this.sessionId = sessionId;
    /** Document id of the connection this reply is announced on, for the journal. */
    this.page = page;
    this.chunks = splitForTts(cleanForSpeech(text).slice(0, MAX_SPEAK_CHARS));
    this.onDone = onDone;
    // Snapshot: changing the settings mid-reply must not split one utterance
    // across two voices.
    this.settings = { ...settings };
    /** Engine and playback rate announced to the browser with `speak-start`. */
    this.engine = speakEngineFor(this.settings.vcn);
    this.sampleRate = SPEAK_SAMPLE_RATE;
    this.cancelled = false;
    this.started = false;
    this.finished = false;
    this.upstream = undefined;
    this.carry = Buffer.alloc(0);
    /** PCM bytes the browser was actually handed (playback duration = /32000). */
    this.sentBytes = 0;
    this.creds = credentials();
  }

  start() {
    if (this.chunks.length === 0) {
      this.log?.warn?.(`xfyun-voice: speak.skip id=${this.id} reason=empty-text`);
      this.finish();
      return;
    }
    if (!this.creds) {
      this.log?.warn?.(`xfyun-voice: speak.skip id=${this.id} reason=no-credentials`);
      this.send({ type: "speak-error", id: this.id, message: "訊飛憑證不可用，無法朗讀" });
      this.finish();
      return;
    }
    this.started = true;
    /** Wall clock of the first byte requested, for the end-of-reply rate. */
    this.startedAt = Date.now();
    this.log?.info?.(
      `xfyun-voice: speak.start id=${this.id} pages=${this.page ?? "-"} engine=${this.engine} vcn=${this.settings.vcn} chunks=${this.chunks.length} bytes=${this.sentBytes}`,
    );
    this.send({
      type: "speak-start",
      id: this.id,
      session: this.sessionId,
      engine: this.engine,
      sampleRate: this.sampleRate,
    });
    void this.run();
  }

  async run() {
    for (const chunk of this.chunks) {
      if (this.cancelled) break;
      try {
        await this.speakChunk(chunk);
      } catch (error) {
        if (!this.cancelled) {
          this.log?.warn?.(`xfyun-voice: speak.failed id=${this.id} message=${messageOf(error)}`);
          this.send({ type: "speak-error", id: this.id, message: "朗讀失敗" });
        }
        break;
      }
    }
    this.finish();
  }

  /** Speak one chunk with whichever engine owns the selected voice. */
  speakChunk(text) {
    return this.engine === "uts" ? this.speakUts(text) : this.speakV2(text, this.settings.vcn);
  }

  /**
   * UTS, then the legacy service on any failure.
   *
   * A voice this account cannot synthesise must not silence the reply: retry
   * once on v2 with a known-good voice, and if that fails too drop only this
   * chunk — the ones after it are still spoken, so the reply never goes mute
   * for the rest of the turn.
   */
  async speakUts(text) {
    try {
      await this.runSocket({
        engine: "uts",
        endpoint: UTS_ENDPOINT,
        timeoutMs: UTS_TIMEOUT_MS,
        body: {
          header: { app_id: this.creds.appid, status: 2 },
          parameter: {
            oral: { oral_level: "mid", spark_assist: 0 },
            tts: {
              vcn: this.settings.vcn,
              speed: this.settings.speed,
              volume: this.settings.volume,
              pitch: this.settings.pitch,
              bgs: 0,
              reg: 0,
              rdn: 0,
              rhy: 0,
              audio: {
                encoding: "raw",
                sample_rate: this.sampleRate,
                channels: 1,
                bit_depth: 16,
                frame_size: 0,
              },
            },
          },
          payload: {
            text: {
              encoding: "utf8",
              compress: "raw",
              format: "plain",
              status: 2,
              seq: 0,
              // UTS rejects plain text with 10163; the field must be base64.
              text: Buffer.from(text, "utf8").toString("base64"),
            },
          },
        },
        onMessage: (message, emit) => {
          const code = message.header?.code;
          if (code !== undefined && code !== 0) {
            throw new SynthesisError("uts", code, message.header?.message ?? "");
          }
          const audio = message.payload?.audio?.audio;
          if (typeof audio === "string" && audio !== "") emit(Buffer.from(audio, "base64"));
          return message.payload?.audio?.status === 2;
        },
      });
      return;
    } catch (error) {
      // Cancelling is not a fault: the caller closes the socket on purpose.
      if (this.cancelled) throw error;
      // A rejected vcn comes back with the whole 100-voice whitelist attached;
      // 200 characters identify the failure without flooding the journal.
      this.log?.warn?.(
        `xfyun-voice: speak.uts-fail id=${this.id} code=${error?.code ?? "?"} msg=${messageOf(error).slice(0, 200)}`,
      );
    }
    try {
      await this.speakV2(text, UTS_FALLBACK_VCN);
      this.log?.info?.(`xfyun-voice: speak.uts-fallback id=${this.id} engine=v2 vcn=${UTS_FALLBACK_VCN}`);
    } catch (error) {
      if (this.cancelled) return;
      this.log?.warn?.(
        `xfyun-voice: speak.fail id=${this.id} engine=v2 code=${error?.code ?? "?"} msg=${messageOf(error).slice(0, 200)}`,
      );
    }
  }

  /** One v2 request: the service streams the audio of the whole chunk. */
  speakV2(text, vcn) {
    return this.runSocket({
      engine: "v2",
      endpoint: TTS_ENDPOINT,
      timeoutMs: TTS_TIMEOUT_MS,
      body: {
        common: { app_id: this.creds.appid },
        business: {
          aue: "raw",
          auf: `audio/L16;rate=${this.sampleRate}`,
          vcn,
          tte: "UTF8",
          speed: this.settings.speed,
          volume: this.settings.volume,
          pitch: this.settings.pitch,
        },
        data: { status: 2, text: Buffer.from(text, "utf8").toString("base64") },
      },
      onMessage: (message, emit) => {
        if (message.code !== undefined && message.code !== 0) {
          throw new SynthesisError("v2", message.code, message.message ?? "");
        }
        const audio = message.data?.audio;
        if (typeof audio === "string" && audio !== "") emit(Buffer.from(audio, "base64"));
        return message.data?.status === 2;
      },
    });
  }

  /**
   * Drive one signed synthesis socket to completion.
   * @param options.endpoint - upstream wss URL (signed here).
   * @param options.engine - `"uts"` / `"v2"`, for error reporting.
   * @param options.body - request payload sent once the socket opens.
   * @param options.timeoutMs - how long the whole attempt may take.
   * @param options.onMessage - `(message, emit)`; returns true on the final frame.
   * @returns resolves when the service signals the end of the audio.
   */
  runSocket({ endpoint, engine, body, timeoutMs, onMessage }) {
    return new Promise((resolve, reject) => {
      let socket;
      try {
        socket = new WebSocket(signedUrl(endpoint, this.creds));
      } catch (error) {
        reject(new SynthesisError(engine, "sign", messageOf(error)));
        return;
      }
      this.upstream = socket;
      let settled = false;
      const done = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.upstream === socket) this.upstream = undefined;
        try {
          socket.close();
        } catch {
          /* already gone */
        }
        if (error) reject(error);
        else resolve();
      };
      const fail = (code, message) => done(new SynthesisError(engine, code, message));
      const timer = setTimeout(() => fail("timeout", "no audio end"), timeoutMs);
      timer.unref?.();
      socket.onopen = () => {
        if (this.cancelled) {
          fail("cancelled", "cancelled");
          return;
        }
        try {
          socket.send(JSON.stringify(body));
        } catch (error) {
          fail("send", messageOf(error));
        }
      };
      socket.onmessage = (event) => {
        const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
        let message;
        try {
          message = JSON.parse(raw);
        } catch {
          return;
        }
        let ended;
        try {
          ended = onMessage(message, (buffer) => this.emitAudio(buffer));
        } catch (error) {
          done(
            error instanceof SynthesisError
              ? error
              : new SynthesisError(engine, "handler", messageOf(error)),
          );
          return;
        }
        if (ended) done();
      };
      socket.onerror = () => fail("socket", "socket error");
      socket.onclose = () => fail("closed", "socket closed before end");
    });
  }

  /** Re-frame upstream audio into <=100 ms binary frames for the browser. */
  emitAudio(buffer) {
    if (this.cancelled || buffer.length === 0) return;
    this.carry = this.carry.length === 0 ? buffer : Buffer.concat([this.carry, buffer]);
    let offset = 0;
    while (this.carry.length - offset >= SPEAK_FRAME_BYTES) {
      // ws-lite's sendBinary returns nothing, so count what was handed to it.
      this.socket.sendBinary?.(this.carry.subarray(offset, offset + SPEAK_FRAME_BYTES));
      this.sentBytes += SPEAK_FRAME_BYTES;
      offset += SPEAK_FRAME_BYTES;
    }
    this.carry = offset === 0 ? this.carry : Buffer.from(this.carry.subarray(offset));
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    if (this.carry.length > 0 && !this.cancelled) {
      this.socket.sendBinary?.(this.carry);
      this.sentBytes += this.carry.length;
      this.carry = Buffer.alloc(0);
    }
    if (this.started) this.send({ type: "speak-end", id: this.id });
    const wall = this.startedAt === undefined ? 0 : (Date.now() - this.startedAt) / 1000;
    // Audio seconds delivered per wall second. Below 1 the upstream streamed
    // slower than real time, which is what empties the browser's buffer
    // mid-reply; the client reports the same condition as `play.starve`.
    const rt = wall > 0 ? this.sentBytes / 32000 / wall : 0;
    this.log?.info?.(
      `xfyun-voice: speak.end id=${this.id} cancelled=${this.cancelled} bytes=${this.sentBytes} sec=${(this.sentBytes / 32000).toFixed(1)} rt=${rt.toFixed(2)}`,
    );
    this.onDone?.();
  }

  cancel() {
    if (this.finished) return;
    this.cancelled = true;
    const upstream = this.upstream;
    this.upstream = undefined;
    if (upstream !== undefined) {
      try {
        upstream.close();
      } catch {
        /* already gone */
      }
    }
    this.finish();
  }

  send(message) {
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      /* socket already gone; the close handler owns the cleanup */
    }
  }
}

/**
 * Authorization headers for one OST request. The digest covers the exact body
 * bytes, so a multipart body has to be built by hand instead of by FormData.
 * @param method - HTTP method.
 * @param url - request URL.
 * @param body - the exact body bytes.
 * @param creds - parsed credentials.
 * @returns headers to send: host, date, digest, authorization.
 */
function ostAuth(method, url, body, creds) {
  const target = new URL(url);
  const date = new Date().toUTCString();
  const digest = `SHA-256=${createHash("sha256").update(body).digest("base64")}`;
  const origin = `host: ${target.host}\ndate: ${date}\n${method} ${target.pathname} HTTP/1.1\ndigest: ${digest}`;
  const signature = createHmac("sha256", creds.apiSecret).update(origin).digest("base64");
  return {
    host: target.host,
    date,
    digest,
    authorization: `api_key="${creds.apiKey}", algorithm="hmac-sha256", headers="host date request-line digest", signature="${signature}"`,
  };
}

/** One multipart body, returning both the bytes and the header to match. */
function ostMultipart(fields, fileField) {
  const boundary = `----dsh${Date.now().toString(16)}`;
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    ),
  );
  parts.push(fileField.data);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Join one OST lattice into plain text, punctuation included. */
function ostText(lattice) {
  return (Array.isArray(lattice) ? lattice : [])
    .map((row) =>
      (row?.json_1best?.st?.rt?.[0]?.ws ?? [])
        .map((word) => (word?.cw ?? []).map((candidate) => candidate?.w ?? "").join(""))
        .join(""),
    )
    .join("");
}

/**
 * Transcribe one finished take with 极速录音转写大模型: upload the clip, create a
 * job, then poll until the answer lands. A different engine from 语音听写 — it
 * reads the sentence as a file, so there is no live guessing and no VAD cut.
 * @param pcm - the whole take as 16 kHz / 16 bit mono raw PCM.
 * @param creds - parsed credentials.
 * @param log - host logger.
 * @returns the transcript.
 */
export async function transcribeWithOst(pcm, creds, log) {
  const started = Date.now();
  const requestId = `${started}${Math.floor(Math.random() * 1000)}`;
  const upload = ostMultipart(
    { app_id: creds.appid, request_id: requestId },
    { name: "data", filename: `${requestId}.pcm`, data: pcm },
  );
  const upResponse = await fetch(OST_UPLOAD_ENDPOINT, {
    method: "POST",
    headers: {
      ...ostAuth("POST", OST_UPLOAD_ENDPOINT, upload.body, creds),
      "content-type": upload.contentType,
      // Without an explicit length undici streams the clip chunked, and the
      // upload endpoint then takes ~17 s instead of ~0.2 s for the same bytes.
      "content-length": String(upload.body.length),
    },
    body: upload.body,
  });
  const upJson = await upResponse.json().catch(() => undefined);
  const audioUrl = upJson?.data?.url;
  if (audioUrl === undefined) {
    throw new Error(`極速轉寫上傳失敗 code=${upJson?.code ?? upResponse.status} ${upJson?.message ?? ""}`);
  }
  log?.info?.(`xfyun-voice: ost.upload bytes=${pcm.length} ms=${Date.now() - started}`);

  const createBody = Buffer.from(
    JSON.stringify({
      common: { app_id: creds.appid },
      business: {
        request_id: requestId,
        language: "zh_cn",
        domain: OST_DOMAIN,
        accent: OST_ACCENT,
        duration: Math.max(1, Math.round(pcm.length / 32000)),
      },
      data: {
        audio_url: audioUrl,
        audio_src: "http",
        format: "audio/L16;rate=16000",
        encoding: "raw",
        audio_size: pcm.length,
      },
    }),
    "utf8",
  );
  const createResponse = await fetch(OST_CREATE_ENDPOINT, {
    method: "POST",
    headers: { ...ostAuth("POST", OST_CREATE_ENDPOINT, createBody, creds), "content-type": "application/json" },
    body: createBody,
  });
  const createJson = await createResponse.json().catch(() => undefined);
  const taskId = createJson?.data?.task_id;
  if (taskId === undefined) {
    throw new Error(`極速轉寫建任務失敗 code=${createJson?.code ?? createResponse.status} ${createJson?.message ?? ""}`);
  }

  const deadline = started + OST_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, OST_POLL_MS));
    const queryBody = Buffer.from(
      JSON.stringify({ common: { app_id: creds.appid }, business: { task_id: taskId } }),
      "utf8",
    );
    const queryResponse = await fetch(OST_QUERY_ENDPOINT, {
      method: "POST",
      headers: { ...ostAuth("POST", OST_QUERY_ENDPOINT, queryBody, creds), "content-type": "application/json" },
      body: queryBody,
    });
    const queryJson = await queryResponse.json().catch(() => undefined);
    const lattice = queryJson?.data?.result?.lattice;
    if (Array.isArray(lattice) && lattice.length > 0) {
      const text = ostText(lattice);
      log?.info?.(`xfyun-voice: ost.done chars=${text.length} ms=${Date.now() - started}`);
      return text;
    }
    const status = String(queryJson?.data?.task_status ?? "");
    if (status === "4" && queryJson?.code !== undefined && Number(queryJson.code) !== 0) {
      throw new Error(`極速轉寫失敗 code=${queryJson.code} ${queryJson?.message ?? ""}`);
    }
  }
  throw new Error("極速轉寫逾時未回結果");
}

/** One recording: opens an upstream iat socket, paces 40 ms frames, assembles text. */
class Take {
  constructor(socket, logger, onSettled, mode) {
    this.socket = socket;
    this.log = logger;
    this.onSettled = onSettled;
    this.queue = [];
    this.queuedBytes = 0;
    this.segments = [];
    this.first = true;
    this.partialLogged = false;
    this.ending = false;
    this.finished = false;
    this.closedNormally = false;
    this.terminalTimer = undefined;
    this.upstream = undefined;
    this.pumpTimer = undefined;
    this.deadline = undefined;
    this.endpointIndex = 0;
    /** Wire protocol of the endpoint currently in use. */
    this.engine = IAT_ENDPOINTS[0].engine;
    /** Audio frame counter for the large-model protocol (1-based). */
    this.seq = 1;
    /** Frames kept for one replay on the legacy engine after a licence failure. */
    this.archive = [];
    this.archiveBytes = 0;
    this.legacyRetry = false;
    this.creds = credentials();
    /** `stream` (live frames), `batch` (hold the clip) or `ost` (file transcription). */
    this.mode = mode === "batch" || mode === "ost" ? mode : "stream";
    /** Set once the OST job is running, so cancel() can drop its answer. */
    this.ostPending = false;
  }

  start() {
    this.log?.info?.(
      `xfyun-voice: take.start t=${new Date().toISOString()} mode=${this.mode} credentials=${this.creds ? "ok" : "missing"}`,
    );
    if (!this.creds) {
      this.finished = true;
      this.emit({ type: "error", message: "訊飛憑證不可用（DSH_SECRET_XFYUN_CREDENTIALS 與 bot/secrets.json 皆無）" });
      this.settled();
      return;
    }
    if (this.mode === "ost") {
      // Nothing goes upstream while the user speaks: the clip is uploaded once
      // the take ends. Shorter cap than 语音听写 120 s — the service is built for
      // recorded files, but this keeps a stuck microphone from running away.
      this.deadline = setTimeout(() => this.stop(), MAX_TAKE_MS);
      this.deadline.unref?.();
      this.emit({ type: "ready" });
      return;
    }
    this.deadline = setTimeout(
      () => this.stop(),
      IAT_ENDPOINTS[0].engine === "slm" ? SLM_MAX_TAKE_MS : MAX_TAKE_MS,
    );
    this.deadline.unref?.();
    this.connect();
  }

  connect() {
    const endpoint = IAT_ENDPOINTS[this.endpointIndex];
    const base = endpoint.url;
    this.engine = endpoint.engine;
    let url;
    try {
      url = signedUrl(base, this.creds);
    } catch (error) {
      this.fail(`簽名失敗：${messageOf(error)}`);
      return;
    }
    let upstream;
    try {
      upstream = new WebSocket(url);
    } catch (error) {
      this.fail(`無法連線訊飛：${messageOf(error)}`);
      return;
    }
    this.upstream = upstream;
    let opened = false;
    const openTimer = setTimeout(() => {
      if (opened || this.finished || this.upstream !== upstream) return;
      this.log?.warn?.(`xfyun-voice: upstream open timeout endpoint=${base}`);
      try {
        upstream.close();
      } catch {
        /* still connecting */
      }
      this.upstream = undefined;
      if (this.endpointIndex + 1 < IAT_ENDPOINTS.length) {
        this.endpointIndex += 1;
        this.connect();
        return;
      }
      this.fail("訊飛連線逾時");
    }, OPEN_TIMEOUT_MS);
    openTimer.unref?.();
    upstream.onopen = () => {
      opened = true;
      clearTimeout(openTimer);
      this.log?.info?.(`xfyun-voice: upstream open endpoint=${base}`);
      this.emit({ type: "ready" });
      this.schedule();
    };
    upstream.onmessage = (event) => {
      if (this.upstream !== upstream) return;
      const text = typeof event.data === "string" ? event.data : String(event.data ?? "");
      this.onUpstreamMessage(text);
    };
    upstream.onerror = () => {
      // Logged for stale sockets too: the failing endpoint is what matters.
      this.log?.warn?.(`xfyun-voice: upstream error endpoint=${base} opened=${opened} final=${this.finished}`);
      // A settled take never reports upstream noise: the result is already out.
      if (this.finished || this.upstream !== upstream) return;
      if (!opened && this.endpointIndex + 1 < IAT_ENDPOINTS.length) {
        this.endpointIndex += 1;
        try {
          upstream.close();
        } catch {
          /* already gone */
        }
        this.upstream = undefined;
        this.connect();
        return;
      }
      this.fail("訊飛連線失敗");
    };
    upstream.onclose = (event) => {
      const line = `xfyun-voice: upstream close code=${event?.code ?? "?"} reason=${event?.reason ?? ""} opened=${opened} final=${this.finished} normal=${this.closedNormally}`;
      // Our own close (and anything after the result) is expected, not a fault.
      if (this.finished || this.closedNormally) this.log?.info?.(line);
      else this.log?.warn?.(line);
      if (this.finished || this.upstream !== upstream) return;
      this.fail("訊飛連線中斷");
    };
  }

  /** Queue raw PCM; oversized buffers are split into 40 ms frames. */
  push(buffer) {
    if (this.finished || this.ending) return;
    if (this.queuedBytes + buffer.length > MAX_QUEUE_BYTES) {
      this.fail("音訊過長");
      return;
    }
    for (let offset = 0; offset < buffer.length; offset += FRAME_BYTES) {
      const frame = Buffer.from(buffer.subarray(offset, Math.min(offset + FRAME_BYTES, buffer.length)));
      if (isBatchMode(this.mode)) {
        // Held back until the take ends: nothing but the final result is used,
        // so there is no reason to stream it.
        this.archive.push(frame);
        this.archiveBytes += frame.length;
        this.queuedBytes += frame.length;
        continue;
      }
      this.queue.push(frame);
      this.queuedBytes += frame.length;
      if (this.archiveBytes + frame.length <= REPLAY_CAP_BYTES) {
        this.archive.push(frame);
        this.archiveBytes += frame.length;
      }
    }
    if (!isBatchMode(this.mode)) this.schedule();
  }

  /** Flush queued audio, then send the terminal status-2 frame. */
  stop() {
    if (this.finished || this.ending) return;
    this.log?.info?.(
      `xfyun-voice: take.stop t=${new Date().toISOString()} mode=${this.mode} queuedFrames=${this.queue.length} queuedBytes=${this.queuedBytes} heldFrames=${this.archive.length}`,
    );
    this.ending = true;
    if (this.mode === "ost") {
      // File transcription: the finished clip goes out as one upload.
      this.queue = this.archive.slice();
      this.submitOst();
      return;
    }
    if (this.mode === "batch") {
      // The whole clip becomes the take: one request, one final answer.
      this.queue = this.archive.splice(0, this.archive.length);
    }
    if (this.queue.length === 0) {
      // iFlytek rejects a take that never carried audio; a 40 ms silence frame
      // keeps "start then immediately stop" well-formed.
      this.queue.push(Buffer.alloc(FRAME_BYTES));
    }
    this.schedule();
  }

  /** Send the take to 极速录音转写大模型 and emit its transcript as the final. */
  submitOst() {
    if (this.finished || this.creds === undefined) return;
    const pcm = Buffer.concat(this.queue);
    if (pcm.length === 0) {
      this.fail("沒有收到音訊");
      return;
    }
    this.ostPending = true;
    transcribeWithOst(pcm, this.creds, this.log)
      .then((text) => {
        if (this.finished) return;
        this.finished = true;
        this.dispose();
        this.emit({ type: "final", text });
        this.settled();
      })
      .catch((error) => {
        if (this.finished) return;
        this.fail(messageOf(error));
      })
      .finally(() => {
        this.ostPending = false;
      });
  }

  cancel() {
    this.finished = true;
    this.dispose();
  }

  schedule() {
    if (this.pumpTimer !== undefined || this.finished) return;
    if (this.queue.length === 0 && !this.ending) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = undefined;
      this.pump();
    }, this.mode === "batch" ? 0 : FRAME_MS);
    this.pumpTimer.unref?.();
  }

  pump() {
    if (this.finished) return;
    if (this.upstream === undefined || this.upstream.readyState !== 1) {
      if (this.upstream === undefined || this.upstream.readyState === 0) {
        this.schedule();
        return;
      }
      this.fail("訊飛連線已關閉");
      return;
    }
    if (this.queue.length > 0) {
      // Live audio drains at 3 frames per tick so the microphone keeps
      // priority; a batch take is already complete, so it goes out as fast as
      // the socket accepts it.
      const perTick = this.mode === "batch" ? BATCH_BURST_FRAMES : 3;
      let sent = 0;
      while (this.queue.length > 0 && sent < perTick) {
        const frame = this.queue.shift();
        this.queuedBytes -= frame.length;
        this.sendFrame(frame);
        sent += 1;
      }
      if (this.queue.length > 0) this.schedule();
      else if (this.ending) this.sendTerminal();
      return;
    }
    if (this.ending) this.sendTerminal();
  }

  sendFrame(buffer) {
    const first = this.first;
    if (this.engine === "slm") {
      const payload = {
        header: { app_id: this.creds.appid, status: first ? 0 : 1 },
        payload: {
          audio: {
            encoding: "raw",
            sample_rate: 16000,
            channels: 1,
            bit_depth: 16,
            status: first ? 0 : 1,
            seq: this.seq,
            audio: buffer.toString("base64"),
          },
        },
      };
      this.seq += 1;
      if (first) {
        payload.parameter = {
          iat: {
            domain: SLM_DOMAIN,
            language: "zh_cn",
            accent: "mandarin",
            // Same rationale as the legacy vad_eos: a natural pause must not
            // end the take before the browser asks it to stop.
            eos: 6000,
            dwa: "wpgs",
            result: { encoding: "utf8", compress: "raw", format: "json" },
          },
        };
        this.first = false;
      }
      this.raw(payload);
      return;
    }
    const payload = {
      data: {
        status: first ? 0 : 1,
        format: "audio/L16;rate=16000",
        encoding: "raw",
        audio: buffer.toString("base64"),
      },
    };
    if (first) {
      payload.common = { app_id: this.creds.appid };
      payload.business = {
        language: "zh_cn",
        domain: "iat",
        accent: "mandarin",
        // Live microphone audio with an explicit stop: a long eos keeps a natural
        // pause from ending the take (and the transcript) mid-sentence.
        vad_eos: 3000,
        dwa: "wpgs",
        ptt: 1,
      };
      this.first = false;
    }
    this.raw(payload);
  }

  sendTerminal() {
    if (this.finished) return;
    if (this.engine === "slm") {
      this.raw({
        header: { app_id: this.creds.appid, status: 2 },
        payload: {
          audio: {
            encoding: "raw",
            sample_rate: 16000,
            channels: 1,
            bit_depth: 16,
            status: 2,
            seq: this.seq,
            audio: "",
          },
        },
      });
      this.seq += 1;
    } else {
      this.raw({
        data: { status: 2, format: "audio/L16;rate=16000", encoding: "raw", audio: "" },
      });
    }
    // iFlytek answers a terminal frame with status 2 right away. If it does
    // not, close on our own schedule instead of leaving the socket idle for
    // the server's read timeout.
    if (this.terminalTimer === undefined) {
      const wait = this.mode === "batch" ? BATCH_FINAL_WAIT_MS : FINAL_WAIT_MS;
      this.terminalTimer = setTimeout(() => {
        if (!this.finished) this.fail("訊飛未回傳最終結果");
      }, wait);
      this.terminalTimer.unref?.();
    }
  }

  raw(payload) {
    try {
      this.upstream.send(JSON.stringify(payload));
    } catch (error) {
      this.fail(`傳送失敗：${messageOf(error)}`);
    }
  }

  onUpstreamMessage(text) {
    if (this.finished) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (this.engine === "slm") {
      this.onSlmMessage(message);
      return;
    }
    if (message.code !== 0 && message.code !== undefined) {
      this.log?.warn?.(`xfyun-voice: upstream code=${message.code} message=${message.message ?? ""}`);
      this.fail(`訊飛錯誤 ${message.code}：${message.message ?? ""}`);
      return;
    }
    const result = message.data?.result;
    if (result !== undefined) {
      this.applyResult(result);
      this.emit({ type: "partial", text: this.text() });
    }
    if (message.data?.status === 2) {
      this.finishFinal();
    }
  }

  /** Large-model frames: the transcript is base64 JSON under payload.result. */
  onSlmMessage(message) {
    const code = message.header?.code;
    if (code !== 0 && code !== undefined) {
      const detail = message.header?.message ?? "";
      this.log?.warn?.(`xfyun-voice: upstream code=${code} message=${detail}`);
      if (!this.legacyRetry && this.text() === "" && SLM_LICENSE_CODES.has(Number(code))) {
        this.retryLegacy(code, detail);
        return;
      }
      this.fail(`訊飛錯誤 ${code}：${detail}`);
      return;
    }
    const result = message.payload?.result;
    if (typeof result?.text === "string" && result.text !== "") {
      if (!this.applySlmResult(result) || this.finished) return;
      this.emit({ type: "partial", text: this.text() });
    }
    if (message.header?.status === 2 || result?.status === 2) {
      this.finishFinal();
    }
  }

  /**
   * The large-model route is not licensed for this app: replay the audio
   * received so far on the legacy engine instead of failing the take.
   * @param code - upstream licence/route error code.
   * @param detail - upstream message.
   */
  retryLegacy(code, detail) {
    const index = IAT_ENDPOINTS.findIndex((endpoint) => endpoint.engine === "v2");
    if (index < 0) {
      this.fail(`訊飛錯誤 ${code}：${detail}`);
      return;
    }
    this.legacyRetry = true;
    this.log?.warn?.(`xfyun-voice: iat.slm-unavailable code=${code} msg=${detail} retry=legacy`);
    const upstream = this.upstream;
    this.upstream = undefined;
    try {
      upstream?.close();
    } catch {
      /* already gone */
    }
    clearTimeout(this.terminalTimer);
    this.terminalTimer = undefined;
    this.endpointIndex = index;
    this.first = true;
    this.seq = 1;
    this.segments = [];
    this.partialLogged = false;
    this.queue = [...this.archive];
    if (this.ending && this.queue.length === 0) this.queue.push(Buffer.alloc(FRAME_BYTES));
    this.queuedBytes = this.queue.reduce((sum, frame) => sum + frame.length, 0);
    this.connect();
  }

  /**
   * Decode one large-model result and fold it into the transcript. A service
   * failure rides in the decoded `ret` even when header.code is 0.
   * @param result - `payload.result` of one frame.
   * @returns whether the frame was applied.
   */
  applySlmResult(result) {
    let decoded;
    try {
      decoded = JSON.parse(Buffer.from(result.text, "base64").toString("utf8"));
    } catch {
      this.log?.warn?.("xfyun-voice: slm result is not JSON");
      return false;
    }
    const ret = decoded.ret;
    if (ret !== undefined && Number(ret) !== 0) {
      this.fail(`訊飛錯誤 ret=${ret}：${decoded.msg ?? decoded.message ?? ""}`);
      return false;
    }
    this.applyResult(decoded, result.pgs ?? decoded.pgs, result.rg ?? decoded.rg);
    return true;
  }

  /** Emit the assembled transcript and release the upstream socket. */
  finishFinal() {
    const finalText = this.text();
    this.finished = true;
    this.dispose();
    this.emit({ type: "final", text: finalText });
    this.settled();
  }

  /** Apply one result segment, honouring `wpgs` dynamic-correction ranges. */
  applyResult(result, pgs = result.pgs, rangeSource = result.rg) {
    const text = (result.ws ?? [])
      .map((word) => (word.cw ?? []).map((candidate) => candidate.w ?? "").join(""))
      .join("");
    const range = parseRange(rangeSource);
    if (pgs === "rpl" && range !== undefined) {
      const [from, to] = range;
      this.segments = this.segments.filter((segment) => segment.sn < from || segment.sn > to);
    }
    if (text !== "") this.segments.push({ sn: Number(result.sn ?? this.segments.length), text });
    this.segments.sort((left, right) => left.sn - right.sn);
  }

  text() {
    return this.segments.map((segment) => segment.text).join("");
  }

  fail(message) {
    if (this.finished) return;
    this.finished = true;
    this.dispose();
    this.emit({ type: "error", message });
    this.settled();
  }

  dispose() {
    clearTimeout(this.deadline);
    clearTimeout(this.terminalTimer);
    this.terminalTimer = undefined;
    clearTimeout(this.pumpTimer);
    this.pumpTimer = undefined;
    this.queue.length = 0;
    const upstream = this.upstream;
    this.upstream = undefined;
    if (upstream !== undefined) {
      // Marked before close: the close handler must treat it as expected and
      // must not turn it into an error for the browser.
      this.closedNormally = true;
      try {
        upstream.close(1000, "take finished");
      } catch {
        /* already gone, or still connecting */
      }
    }
  }

  settled() {
    this.onSettled?.();
  }

  emit(message) {
    // Transcript text is safe to log; credentials never reach this layer.
    if (message?.type === "final") {
      this.log?.info?.(`xfyun-voice: emit final text=${JSON.stringify(message.text ?? "")}`);
    } else if (message?.type === "error") {
      this.log?.warn?.(`xfyun-voice: emit error message=${message.message ?? ""}`);
    } else if (message?.type === "partial" && !this.partialLogged) {
      this.partialLogged = true;
      this.log?.info?.(`xfyun-voice: emit partial(first) text=${JSON.stringify(message.text ?? "")}`);
    }
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      /* socket gone */
    }
  }
}

/**
 * One browser connection: parses JSON control messages, owns the current Take
 * and the current spoken Utterance, and remembers the client's speech switches.
 * @param socket - the accepted WebSocket connection.
 * @param logger - optional host logger.
 * @param onClose - release hook for the owning gateway.
 * @param cid - short stable id assigned by the gateway (`c1`, `c2`, …).
 * @returns the connection state plus its teardown.
 */
export function attachConnection(socket, logger, onClose, cid, page) {
  let current;
  /** Diagnostic counters for inbound audio: frame count is binary-message count. */
  const stats = { frames: 0, bytes: 0 };
  const state = {
    /** Short stable id, carried by every journal line about this connection. */
    cid,
    /**
     * Document id from the upgrade query string. Two connections with the same
     * page come from one document (the bundle ran twice), not from two tabs.
     */
    page,
    /** When the connection was accepted; tie-break when two are equally fresh. */
    openedAt: Date.now(),
    /** When the last inbound message arrived; the speak fallback prefers the freshest. */
    lastSeen: Date.now(),
    /** Client asked for spoken replies. */
    speak: false,
    /** Session the browser is showing; only that session's replies are spoken. */
    focus: undefined,
    /** Microphone busy: hold spoken replies so the assistant never talks into the mic. */
    mic: false,
    /**
     * Reply that arrived while the microphone was open: `{ text, id, session, at }`.
     * Spoken once the microphone closes, if it is still fresh enough to matter.
     */
    pendingSpeak: undefined,
    utterance: undefined,
    /** Voice and prosody for this connection; the browser may change them. */
    speakSettings: { ...DEFAULT_SPEAK },
    /** Wall clock of the last `vad-level` line written to the journal. */
    lastVadAt: 0,
    /**
     * How this connection's takes are fed upstream. The browser may switch it
     * at runtime (`iat-mode`), which is what the recognition A/B test needs:
     * the same microphone, both paths, no restart. Unset means "ask the
     * override file / env default for every take".
     */
    iatMode: undefined,
    /**
     * OpenAI Realtime bridge for this connection, when realtime mode is on.
     * Undefined means the iFlytek path: iat takes in, UTS/v2 speech out.
     */
    realtime: undefined,
    /** Tool call id still waiting for a DSH reply to carry back to the model. */
    realtimeTool: undefined,
    /** Release timer for that call, so a dropped turn cannot stall the model. */
    realtimeTimer: undefined,
    /** One-shot "still looking" timer for that call. */
    realtimeProgress: undefined,
  };

  const stopSpeaking = (id) => {
    const utterance = state.utterance;
    if (utterance === undefined) return false;
    if (id !== undefined && utterance.id !== id) return false;
    state.utterance = undefined;
    utterance.cancel();
    logger?.info?.(`xfyun-voice: speak.cancel id=${utterance.id}`);
    return true;
  };

  const speak = (text, id, sessionId) => {
    if (state.mic) {
      // Talking into an open microphone is worse than waiting: keep the reply
      // and say it the moment the microphone closes.
      holdSpeak(text, id, sessionId);
      return false;
    }
    // The reply just handed in supersedes anything still held from before.
    state.pendingSpeak = undefined;
    stopSpeaking();
    const utterance = new Utterance(
      socket,
      logger,
      id,
      text,
      () => {
        if (state.utterance === utterance) state.utterance = undefined;
      },
      state.speakSettings,
      sessionId,
      state.page,
    );
    state.utterance = utterance;
    utterance.start();
    return true;
  };
  state.speakNow = speak;
  state.stopSpeaking = stopSpeaking;

  /* ---------------- realtime (OpenAI) conversation ---------------- */

  /**
   * Model audio in flight to this browser, carried as one
   * `speak-start` … binary frames … `speak-end` run so the client's existing
   * playback queue plays it with no client-side change at all.
   */
  const realtimeSpeech = { id: undefined };

  /** Gemini Live usage ledger for this connection (only gemini sessions write). */
  const usageLedger = createUsageLedger({ logger });
  /** Currently open Gemini usage session, if any. */
  let usageSession;

  const endUsageSession = () => {
    const session = usageSession;
    usageSession = undefined;
    session?.finish();
  };

  /**
   * Begin accounting one Gemini Live session. Elapsed time uses the monotonic
   * `performance.now()` clock, so a wall-clock jump cannot corrupt it.
   * @param engine - engine id (always `"gemini"` in phase one).
   * @param bridge - GeminiEngine whose byte counters and usageMetadata we read.
   * @returns `{ finish() }`.
   */
  const beginUsageSession = (engine, bridge) => {
    const startedAt = performance.now();
    const bytesOf = (name) => {
      const value = bridge?.[name];
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    };
    const usageMetadata = () =>
      bridge?.usageMetadata !== null && typeof bridge?.usageMetadata === "object"
        ? bridge.usageMetadata
        : undefined;
    const snapshot = (elapsedSec) => {
      const record = {
        engine,
        cid,
        elapsedSec,
        micBytes: bytesOf("micBytes"),
        audioBytes: bytesOf("audioBytes"),
      };
      const metadata = usageMetadata();
      if (metadata !== undefined) record.usageMetadata = metadata;
      return record;
    };
    usageLedger.start({ engine, cid, elapsedSec: 0, micBytes: 0, audioBytes: 0 });
    const timer = setInterval(() => {
      const elapsedSec = Math.round(((performance.now() - startedAt) / 1000) * 1000) / 1000;
      usageLedger.heartbeat(snapshot(elapsedSec));
    }, USAGE_HEARTBEAT_MS);
    timer.unref?.();
    let finished = false;
    return {
      finish() {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        const elapsedSec = Math.round(((performance.now() - startedAt) / 1000) * 1000) / 1000;
        usageLedger.end(snapshot(elapsedSec));
      },
    };
  };

  const startRealtimeSpeech = () => {
    if (realtimeSpeech.id !== undefined) return;
    const id = randomUUID();
    realtimeSpeech.id = id;
    socket.send(
      JSON.stringify({
        type: "speak-start",
        id,
        session: state.focus,
        engine: "realtime",
        // The model answers at 24 kHz; the client reads the rate from here and
        // resamples on playback, so nothing is downsampled twice.
        sampleRate: API_RATE,
      }),
    );
  };

  const endRealtimeSpeech = () => {
    if (realtimeSpeech.id === undefined) return;
    socket.send(JSON.stringify({ type: "speak-end", id: realtimeSpeech.id }));
    realtimeSpeech.id = undefined;
  };

  /** Open this connection's model session, once. */
  const openRealtime = () => {
    if (state.realtime !== undefined) return state.realtime;
    const engineKind = realtimeEngine;
    const bridge = createEngine(engineKind, {
      // Credentials and default voice are the adapter's business, so adding a
      // provider never touches this file. Only an explicit override crosses over,
      // because a voice name means nothing to another provider.
      voice: realtimeVoiceOverride,
      logger,
      onAudio: (pcm) => {
        startRealtimeSpeech();
        socket.sendBinary(pcm);
      },
      onResponseDone: () => endRealtimeSpeech(),
      onToolCall: ({ callId, query }) => {
        // The browser runs the turn; the reply comes back through `turn/end`
        // and `deliverRealtime` pairs it with this id.
        state.realtimeTool = callId;
        logger?.info?.(`xfyun-voice: realtime.ask cid=${cid} call=${callId} chars=${query.length}`);
        socket.send(JSON.stringify({ type: "ask-dsh", callId, query }));
        // A submission that never becomes a turn (busy session, rejected send)
        // would leave the model waiting forever, so it is released with an
        // honest answer instead of a silent stall. Until then, one spoken line
        // keeps the silence from sounding like a dropped request — the call
        // itself stays pending, because the real answer is still coming.
        clearTimeout(state.realtimeProgress);
        state.realtimeProgress = setTimeout(() => {
          state.realtimeProgress = undefined;
          if (state.realtimeTool !== callId) return;
          logger?.info?.(`xfyun-voice: realtime.progress cid=${cid} call=${callId}`);
          state.realtime?.speakLine("還在查，再等我一下。");
        }, REALTIME_PROGRESS_MS);
        state.realtimeProgress.unref?.();
        clearTimeout(state.realtimeTimer);
        state.realtimeTimer = setTimeout(() => {
          state.realtimeTimer = undefined;
          if (state.realtimeTool !== callId) return;
          state.realtimeTool = undefined;
          logger?.warn?.(`xfyun-voice: realtime.timeout cid=${cid} call=${callId}`);
          state.realtime?.sendToolResult(callId, "這件事還在處理，還沒查完，等一下再跟你說。");
        }, REALTIME_TOOL_TIMEOUT_MS);
        state.realtimeTimer.unref?.();
      },
      onTranscript: ({ role, text }) => {
        logger?.info?.(`xfyun-voice: realtime.transcript cid=${cid} role=${role} chars=${text.length}`);
      },
      onOpen: () => {
        if (engineKind !== "gemini") return;
        endUsageSession();
        usageSession = beginUsageSession(engineKind, bridge);
      },
      onClose: () => {
        if (state.realtime === bridge) state.realtime = undefined;
        endRealtimeSpeech();
        endUsageSession();
      },
      onError: (error) => {
        socket.send(JSON.stringify({ type: "realtime-error", message: messageOf(error) }));
      },
    });
    state.realtime = bridge;
    bridge.connect();
    return bridge;
  };

  /** Close the model session, dropping anything it still owed this browser. */
  const closeRealtime = () => {
    const bridge = state.realtime;
    state.realtime = undefined;
    state.realtimeTool = undefined;
    clearTimeout(state.realtimeTimer);
    clearTimeout(state.realtimeProgress);
    state.realtimeTimer = undefined;
    state.realtimeProgress = undefined;
    endRealtimeSpeech();
    endUsageSession();
    bridge?.close();
  };

  /**
   * Park a reply until the microphone closes.
   *
   * A newer reply replaces an older held one: resuming speech from two turns
   * back would be confusing, and `resumePending` also caps how late a replay
   * may start. Empty text is not worth holding at all.
   * @returns whether anything was held.
   */
  function holdSpeak(text, id, sessionId) {
    if (typeof text !== "string" || text.trim() === "") return false;
    const session = sessionId ?? state.focus;
    const previous = state.pendingSpeak;
    if (previous !== undefined) {
      logger?.info?.(`xfyun-voice: speak.hold.replace cid=${cid} old-id=${previous.id} new-id=${id}`);
    }
    state.pendingSpeak = { text, id, session, at: Date.now() };
    logger?.info?.(`xfyun-voice: speak.hold cid=${cid} id=${id} chars=${text.length} session=${session ?? "(none)"}`);
    return true;
  }

  /** Speak the held reply, once it may be spoken. */
  function resumePending() {
    const pending = state.pendingSpeak;
    if (pending === undefined) return;
    // Same delivery rule as the first round: only the focused session's reply
    // belongs to this connection, and only when nothing is playing.
    if (state.utterance !== undefined || !state.speak || state.focus !== pending.session) return;
    state.pendingSpeak = undefined;
    const waited = Date.now() - pending.at;
    if (waited > PENDING_TTL_MS) {
      logger?.info?.(`xfyun-voice: speak.drop cid=${cid} id=${pending.id} reason=ttl waitedMs=${waited}`);
      return;
    }
    logger?.info?.(`xfyun-voice: speak.resume cid=${cid} id=${pending.id} waitedMs=${waited}`);
    speak(pending.text, pending.id, pending.session);
  }

  /**
   * The microphone opened: stop the reply in progress.
   *
   * Audio already played is a barge-in — the user is talking over the assistant
   * and the rest is meant to stop. A reply that never produced a frame was not
   * heard at all, so its text is held and spoken after the microphone closes.
   */
  function cancelForMic() {
    const utterance = state.utterance;
    if (utterance === undefined) return;
    state.utterance = undefined;
    const audible = utterance.sentBytes > 0;
    const held = audible ? false : holdSpeak(utterance.text, utterance.id, utterance.sessionId);
    utterance.cancel();
    logger?.info?.(
      `xfyun-voice: speak.cancel id=${utterance.id} reason=mic-open audible=${audible ? 1 : 0} bytes=${utterance.sentBytes} pending=${held ? 1 : 0}`,
    );
  }

  /** Drop every in-flight stream owned by this connection. */
  const detach = () => {
    current?.cancel();
    current = undefined;
    state.pendingSpeak = undefined;
    stopSpeaking();
    closeRealtime();
    usageLedger.close();
  };

  socket.handlers.onText = (raw) => {
    state.lastSeen = Date.now();
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      socket.send(JSON.stringify({ type: "error", message: "無法解析控制訊息" }));
      return;
    }
    const type = typeof message?.type === "string" ? message.type : "";
    if (type === "realtime-start") {
      // Realtime mode owns the microphone continuously; any iat take open at
      // this moment belongs to the previous mode and must not keep streaming.
      logger?.info?.(`xfyun-voice: client realtime-start cid=${cid}`);
      current?.cancel();
      current = undefined;
      openRealtime();
      return;
    }
    if (type === "realtime-stop") {
      logger?.info?.(`xfyun-voice: client realtime-stop cid=${cid}`);
      closeRealtime();
      return;
    }
    if (type === "start") {
      logger?.info?.(`xfyun-voice: client start cid=${cid} frames=${stats.frames} bytes=${stats.bytes}`);
      // A new take replaces the previous one; it does not silence playback.
      current?.cancel();
      current = undefined;
      let take;
      take = new Take(socket, logger, () => {
        if (current === take) current = undefined;
      }, state.iatMode ?? runtimeIatMode());
      current = take;
      take.start();
      return;
    }
    if (type === "stop") {
      current?.stop();
      return;
    }
    if (type === "cancel") {
      current?.cancel();
      current = undefined;
      socket.send(JSON.stringify({ type: "cancelled" }));
      return;
    }
    if (type === "iat-mode") {
      // Applies to the next take, not the one already running.
      const mode = message.mode === "batch" ? "batch" : message.mode === "ost" ? "ost" : "stream";
      state.iatMode = mode;
      logger?.info?.(`xfyun-voice: client iat-mode cid=${cid} mode=${mode}`);
      return;
    }
    if (type === "speak") {
      const text = typeof message.text === "string" ? message.text : "";
      const id = typeof message.id === "string" && message.id !== "" ? message.id : randomUUID();
      logger?.info?.(`xfyun-voice: client speak cid=${cid} id=${id} chars=${text.length}`);
      speak(text, id, state.focus);
      return;
    }
    if (type === "speak-cancel") {
      const id = typeof message.id === "string" && message.id !== "" ? message.id : undefined;
      // A barge-in takes the turn away: a reply still held for later must not
      // come back once the user has moved on.
      const held = state.pendingSpeak;
      state.pendingSpeak = undefined;
      if (held !== undefined) {
        logger?.info?.(
          `xfyun-voice: speak.drop cid=${cid} id=${held.id} reason=cancel waitedMs=${Date.now() - held.at}`,
        );
      }
      if (!stopSpeaking(id)) logger?.info?.(`xfyun-voice: speak-cancel cid=${cid} id=${id ?? "(all)"} nothing-playing`);
      // A barge-in must also stop the model: otherwise it keeps generating into
      // a browser that already dropped the audio. The DSH turn is untouched.
      endRealtimeSpeech();
      state.realtime?.cancelResponse();
      return;
    }
    if (type === "speak-mode") {
      state.speak = message.enabled === true;
      logger?.info?.(`xfyun-voice: client speak-mode cid=${cid} enabled=${state.speak}`);
      if (!state.speak) stopSpeaking();
      return;
    }
    if (type === "speak-focus") {
      state.focus = typeof message.sessionId === "string" && message.sessionId !== "" ? message.sessionId : undefined;
      logger?.info?.(`xfyun-voice: client speak-focus cid=${cid} session=${state.focus ?? "(none)"}`);
      // Repeated here because the page sends focus on load, before it can have
      // seen the greeting below: one host-side flag, no client build to change.
      socket.send(JSON.stringify({ type: "realtime-mode", enabled: realtimeOn() }));
      return;
    }
    if (type === "speak-settings") {
      // An unknown voice means a stale or hostile client: ignore the whole
      // message (numbers included) and leave the connection's settings alone.
      if (!SPEAK_VOICES.includes(message.vcn)) {
        logger?.info?.(`xfyun-voice: speak-settings ignored cid=${cid} vcn=${JSON.stringify(message.vcn ?? null)}`);
        return;
      }
      const next = {
        vcn: message.vcn,
        speed: clampSpeakLevel(message.speed, state.speakSettings.speed),
        volume: clampSpeakLevel(message.volume, state.speakSettings.volume),
        pitch: clampSpeakLevel(message.pitch, state.speakSettings.pitch),
      };
      state.speakSettings = next;
      logger?.info?.(
        `xfyun-voice: speak-settings cid=${cid} vcn=${next.vcn} speed=${next.speed} volume=${next.volume} pitch=${next.pitch}`,
      );
      socket.send(JSON.stringify({ type: "speak-settings-ack", settings: { ...next } }));
      return;
    }
    if (type === "mic") {
      state.mic = message.active === true;
      if (state.mic) cancelForMic();
      else resumePending();
      return;
    }
    if (type === "vad-level") {
      // Numeric-only calibration data: level, playback state, threshold, echo
      // floor. Throttled here because the browser reports four times a second.
      const now = Date.now();
      if (now - state.lastVadAt < VAD_LOG_MS) return;
      state.lastVadAt = now;
      const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) : "?");
      // No estimate yet (nothing played) reads better as "-" than as "?".
      const floor = typeof message.floor === "number" && Number.isFinite(message.floor) ? message.floor.toFixed(1) : "-";
      logger?.info?.(
        `xfyun-voice: vad.level cid=${cid} db=${num(message.db)} playing=${message.playing === 1 ? 1 : 0} threshold=${num(message.threshold)} floor=${floor}`,
      );
      return;
    }
    if (type === "client-log") {
      // Client-side playback/VAD diagnostics: numbers only, never user text.
      // The browser caps at 300 chars; enforce it again so a hostile client
      // cannot flood the journal with one long line.
      const text =
        typeof message.text === "string" ? message.text.slice(0, 300).replace(/[\r\n]+/gu, " ") : "";
      if (text !== "") logger?.info?.(`xfyun-voice: client.log cid=${cid} ${text}`);
      return;
    }
    if (type === "ping") {
      socket.send(JSON.stringify({ type: "pong" }));
    }
  };

  socket.handlers.onBinary = (buffer) => {
    state.lastSeen = Date.now();
    stats.frames += 1;
    stats.bytes += buffer.length;
    if (stats.frames === 1) {
      logger?.info?.(`xfyun-voice: first audio binary cid=${cid} frames=1 bytes=${stats.bytes}`);
    } else if (stats.frames % 50 === 0) {
      logger?.debug?.(`xfyun-voice: audio progress frames=${stats.frames} bytes=${stats.bytes}`);
    }
    if (state.realtime !== undefined) {
      // Realtime mode has no take: every frame belongs to the model's own VAD.
      state.realtime.appendMic(buffer);
      return;
    }
    if (current === undefined) {
      // Audio outside an explicit take is leftover: the browser keeps pumping
      // until its final arrives, and those last frames land here after this
      // side settled. Opening a take for them is what used to leave an
      // unattended upstream socket to time out and report a false error.
      return;
    }
    current.push(buffer);
  };

  socket.handlers.onClose = () => {
    detach();
    onClose?.(state);
  };

  // Announce the defaults up front so the browser's select and slider show
  // what will actually be used before the user touches anything.
  socket.send(JSON.stringify({ type: "speak-settings-ack", settings: { ...state.speakSettings } }));
  // Told up front so conversation mode can pick its path before the first take.
  socket.send(JSON.stringify({ type: "realtime-mode", enabled: realtimeOn() }));

  return { state, detach };
}

/**
 * Read the `page` id from an upgrade request URL.
 *
 * Only the query string is consulted, and only this one parameter is kept:
 * the rest may carry credentials and must never be logged.
 * @param rawUrl - `req.url` of the upgrade request.
 * @returns the page id, or undefined when the client is too old to send one.
 */
function pageFromUrl(rawUrl) {
  const text = String(rawUrl ?? "");
  const at = text.indexOf("?");
  if (at < 0) return undefined;
  try {
    const page = new URLSearchParams(text.slice(at + 1)).get("page");
    if (typeof page !== "string" || page === "") return undefined;
    return page.slice(0, 64);
  } catch {
    return undefined;
  }
}

/**
 * Build the upgrade handler. Exported so the self-test can mount the same code
 * on a bare node http server.
 * @param options - optional logger and admission check.
 * @returns `{ handleUpgrade, speak, dispose }`.
 */
export function createGateway(options = {}) {
  const { logger, admit } = options;
  const detachers = new Set();
  /** Live browser connections, for host-initiated speech. */
  const connections = new Set();
  /** Pending single-connection retries, cleared on dispose. */
  const fallbackTimers = new Set();
  const handleUpgrade = (req, socket, head) => {
    // Only the path is logged: the query string may carry credentials.
    const path = String(req?.url ?? "").split("?")[0];
    const page = pageFromUrl(req?.url);
    const rejection = admit?.(req);
    if (rejection !== undefined && rejection !== null) {
      const reason = rejection === 401 ? "Unauthorized" : "Forbidden";
      // Rejections are security-relevant: record the status class only, never headers/cookies.
      logger?.info?.(
        `xfyun-voice: upgrade rejected status=${rejection} category=${rejection === 401 ? "unauthenticated" : "forbidden"} path=${path}`,
      );
      socket.end(`HTTP/1.1 ${rejection} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    // Assigned only to accepted sockets: a rejected request is not a connection.
    const cid = `c${(connectionSeq += 1)}`;
    logger?.info?.(`xfyun-voice: upgrade admitted path=${path} cid=${cid}`);
    const connection = acceptWebSocket(req, socket, head, {});
    if (connection === undefined) {
      logger?.warn?.(`xfyun-voice: upgrade admitted but handshake invalid cid=${cid} (not a websocket upgrade)`);
      return;
    }
    const attached = attachConnection(connection, logger, (closed) => {
      connections.delete(closed);
      detachers.delete(attached.detach);
      logger?.info?.(
        `xfyun-voice: conn.close cid=${closed.cid} page=${closed.page ?? "-"} total=${connections.size}`,
      );
    }, cid, page);
    connections.add(attached.state);
    detachers.add(attached.detach);
    // Observation only: a second connection from the same document is the bug
    // this log exists to catch, but kicking it automatically needs its own
    // decision (which one wins the microphone), so it is left alone for now.
    if (page !== undefined) {
      for (const state of connections) {
        if (state !== attached.state && state.page === page) {
          logger?.info?.(`xfyun-voice: conn.dup page=${page} old=${state.cid} new=${cid}`);
        }
      }
    }
    logger?.info?.(`xfyun-voice: conn.open cid=${cid} page=${page ?? "-"} total=${connections.size}`);
  };

  /**
   * One-line state of every connection, for reading a silent turn off the journal.
   * @param sessionId - the session the reply belongs to.
   * @returns `c1(speak=1 mic=0 focus=other seen=2s) …`, or `(none)`.
   */
  function describeConnections(sessionId) {
    if (connections.size === 0) return "(none)";
    const now = Date.now();
    const parts = [];
    for (const state of connections) {
      const focus = state.focus === sessionId ? "match" : state.focus === undefined ? "none" : "other";
      const seen = state.lastSeen === undefined ? "?" : `${Math.round((now - state.lastSeen) / 1000)}s`;
      parts.push(`${state.cid}(speak=${state.speak ? 1 : 0} mic=${state.mic ? 1 : 0} focus=${focus} seen=${seen})`);
    }
    return parts.join(" ");
  }

  /**
   * Distinct page ids among the live connections, for the skip lines: it says
   * whether the reply reached a page at all, and whether two connections came
   * from the same one.
   * @returns `ab12cd34,ef56gh78`, or `(none)`.
   */
  function describePages() {
    const pages = new Set();
    for (const state of connections) if (state.page !== undefined) pages.add(state.page);
    return pages.size === 0 ? "(none)" : [...pages].join(",");
  }

  /**
   * Pick the one connection a missed reply should be retried on: a speaker that
   * is not holding the microphone, preferring the freshest one (a just-reloaded
   * page reports itself last).
   * @param sessionId - the session the reply belongs to.
   * @returns the chosen connection state, or undefined when none may speak.
   */
  function pickFallback(sessionId) {
    let best;
    for (const state of connections) {
      if (!state.speak || state.mic) continue;
      // Unreachable in practice: such a connection would have been delivered to.
      if (state.focus === sessionId) return state;
      if (best === undefined) {
        best = state;
        continue;
      }
      const fresh = state.lastSeen ?? 0;
      const bestFresh = best.lastSeen ?? 0;
      if (fresh > bestFresh || (fresh === bestFresh && (state.openedAt ?? 0) > (best.openedAt ?? 0))) best = state;
    }
    return best;
  }

  /**
   * Speak one assistant reply on every browser showing that session.
   * @param sessionId - the durable session the reply belongs to.
   * @param text - raw assistant text, cleaned before synthesis.
   * @returns how many browsers took it in the first round (retries are async).
   */
  function speak(sessionId, text) {
    let delivered = 0;
    /** Replies parked until their microphone closes; not spoken yet. */
    let held = 0;
    /** Why each idle browser stayed silent, with its cid, for the skip line below. */
    const skipped = new Set();
    /** Browsers showing some other session, as `cid:session`: never ours to take. */
    const elsewhere = [];
    for (const state of connections) {
      if (!state.speak) {
        skipped.add("speak-off:" + state.cid);
        continue;
      }
      if (state.focus !== sessionId) {
        skipped.add("focus-mismatch:" + state.cid);
        if (state.focus !== undefined) elsewhere.push(`${state.cid}:${state.focus}`);
        continue;
      }
      // `speakNow` holds the reply itself when the microphone is open, so an
      // open mic used to lose the reply; now it only delays it.
      if (state.speakNow(text, randomUUID(), sessionId) === false) {
        held += 1;
        continue;
      }
      delivered += 1;
    }
    // The return value stays the first-round count: a retry must not change what
    // callers see, and must never replay the reply on more than one connection.
    if (delivered > 0) return delivered;

    // A held reply is already queued on this connection: retrying elsewhere
    // would say it twice.
    if (held > 0) return delivered;

    // Some browser is showing a different session: that tab is not ours to talk
    // over, and waiting cannot change whose slot it shows, so drop the reply.
    if (elsewhere.length > 0) {
      logger?.info?.(
        `xfyun-voice: speak.skip reason=focus-elsewhere session=${sessionId} focuses=${elsewhere.join(",")}`,
      );
      return delivered;
    }

    const reason = skipped.size === 0 ? "no-connection" : [...skipped].join(",");
    const candidate = pickFallback(sessionId);
    if (candidate === undefined) {
      logger?.info?.(
        `xfyun-voice: speak.skipped session=${sessionId} reason=${reason} pages=${describePages()} conns=${describeConnections(sessionId)}`,
      );
      return delivered;
    }
    const timer = setTimeout(() => {
      fallbackTimers.delete(timer);
      // A refresh delivers the focus a moment later; anything that changed since
      // (mic opened, speak switched off, socket closed, another slot focused)
      // cancels the retry.
      if (
        !connections.has(candidate) ||
        !candidate.speak ||
        candidate.mic ||
        (candidate.focus !== undefined && candidate.focus !== sessionId)
      ) {
        logger?.info?.(
          `xfyun-voice: speak.skipped session=${sessionId} reason=${reason} fallback=stale pages=${describePages()} conns=${describeConnections(sessionId)}`,
        );
        return;
      }
      logger?.info?.(`xfyun-voice: speak.fallback cid=${candidate.cid} session=${sessionId} reason=${reason}`);
      candidate.speakNow(text, randomUUID(), sessionId);
    }, FALLBACK_RETRY_MS);
    timer.unref?.();
    fallbackTimers.add(timer);
    return delivered;
  }

  /**
   * Hand a finished DSH reply to the voice model that asked for it.
   *
   * Only a connection with a pending `ask_dsh` call takes it: the reply is a
   * tool result for that model session, not something to speak on every page.
   * The text is cut down first — a long result is what makes a voice model read
   * the report out loud.
   * @param sessionId - the durable session the reply belongs to.
   * @param text - raw assistant text.
   * @returns whether a realtime tool call consumed it.
   */
  function deliverRealtime(sessionId, text) {
    for (const state of connections) {
      if (state.realtimeTool === undefined || state.realtime === undefined) continue;
      const callId = state.realtimeTool;
      state.realtimeTool = undefined;
      clearTimeout(state.realtimeTimer);
      clearTimeout(state.realtimeProgress);
      state.realtimeTimer = undefined;
      state.realtimeProgress = undefined;
      const summary = spokenSummary(text);
      state.realtime.sendToolResult(callId, summary);
      logger?.info?.(
        `xfyun-voice: realtime.result cid=${state.cid} session=${sessionId} call=${callId} chars=${summary.length}`,
      );
      return true;
    }
    return false;
  }

  return {
    handleUpgrade,
    speak,
    deliverRealtime,
    connections,
    dispose() {
      for (const timer of fallbackTimers) clearTimeout(timer);
      fallbackTimers.clear();
      for (const state of [...connections]) state.stopSpeaking();
      for (const detach of detachers) detach();
      detachers.clear();
      connections.clear();
    },
  };
}

/**
 * Host logger that also writes to stderr, which is what systemd journals —
 * `ctx.logger` output never reaches it.
 * @param ctx - host Cordis context.
 * @returns `{ info, warn, error, debug }`.
 */
function createLog(ctx) {
  const emit = (level, text) => {
    const line = typeof text === "string" ? text : String(text);
    console.error(`[xfyun-voice] ${line}`);
    try {
      ctx?.logger?.[level]?.(line);
    } catch {
      /* logging must never break the plugin */
    }
  };
  return {
    info: (text) => emit("info", text),
    warn: (text) => emit("warn", text),
    error: (text) => emit("error", text),
    // Progress chatter stays on ctx.logger: it would flood the journal.
    debug: (text) => {
      try {
        ctx?.logger?.debug?.(text);
      } catch {
        /* see above */
      }
    },
  };
}

/**
 * Fold durable session events into "one finished reply" signals.
 *
 * `turn/end` is the authoritative completion signal: the host appends it after
 * the turn's assistant messages are committed, so the whole reply text is
 * already known and streaming timing cannot fool it.
 * @param log - logger for skip/finish diagnostics.
 * @returns `{ accept(session, event) }`, where accept returns the reply to
 * speak (or undefined).
 */
export function createTurnTracker(log) {
  /** Assistant text collected per session for the turn currently open. */
  const turns = new Map();
  return {
    accept(session, event) {
      const sessionId = String(session?.id ?? "");
      if (sessionId === "") return undefined;
      const type = event?.type;
      if (type === "turn/start") {
        turns.set(sessionId, { turn: event.data?.turn, parts: [] });
        return undefined;
      }
      if (type === "assistant/message") {
        const entry = turns.get(sessionId);
        if (entry === undefined || entry.turn !== event.data?.turn) return undefined;
        for (const block of event.data?.message?.content ?? []) {
          if (block?.type === "text" && typeof block.text === "string") entry.parts.push(block.text);
        }
        return undefined;
      }
      if (type !== "turn/end") return undefined;
      const entry = turns.get(sessionId);
      turns.delete(sessionId);
      if (entry === undefined) return undefined;
      // An interrupted turn has only a partial prefix; reading it aloud would
      // talk over whatever replaced it.
      if (event.data?.reason?.kind === "aborted") {
        log?.info?.(`xfyun-voice: speak.skip session=${sessionId} reason=turn-aborted`);
        return undefined;
      }
      const text = entry.parts.join("\n");
      if (text.trim() === "") return undefined;
      return { sessionId, turn: entry.turn, text };
    },
    /** Sessions with an open turn (diagnostics and tests). */
    openTurns() {
      return turns.size;
    },
  };
}

/**
 * Mount the plugin's route on the host web server and wire spoken replies to
 * durable turn boundaries.
 * @param ctx - host Cordis context.
 */
export function apply(ctx, config = {}) {
  const log = createLog(ctx);
  if (config?.realtime !== undefined) realtimeOverride = config.realtime === true;
  if (typeof config?.voice === "string" && config.voice.trim() !== "") realtimeVoiceOverride = config.voice.trim();
  if (typeof config?.engine === "string" && config.engine.trim() !== "") {
    const kind = config.engine.trim();
    if (!engineKinds().includes(kind)) {
      log.warn(`xfyun-voice: unknown engine "${kind}", keeping ${realtimeEngine} (known: ${engineKinds().join(", ")})`);
    } else {
      realtimeEngine = kind;
    }
  }
  const server = ctx.webServer ?? ctx.server;
  if (server === undefined || typeof server.registerUpgrade !== "function") {
    log.warn("xfyun-voice: webServer service unavailable; voice route not registered");
    return;
  }
  const gateway = createGateway({
    logger: log,
    admit: (req) => ctx.connection?.requestRejection?.(req),
  });

  const tracker = createTurnTracker(log);

  // `session/event` is dispatched with the session's scope carrier, whose filter
  // admits every untagged listener and every listener tagged with an ancestor
  // scope. This plugin is mounted at the root (untagged), so it receives the
  // events of every session — including ones created inside a child scope.
  // `global` states that intent explicitly, so delivery survives this plugin
  // ever being loaded below a scope that is not an ancestor of a session.
  ctx.on(
    "session/event",
    (session, event) => {
      // Logged before the tracker: this one line proves whether events arrive at
      // all. Only the type is recorded — payloads carry conversation text.
      log.info(`xfyun-voice: session.event type=${event?.type ?? "(none)"}`);
      try {
        const reply = tracker.accept(session, event);
        if (reply === undefined) return;
        // A realtime session asked for this: the reply is its tool result, and
        // the model does the speaking. Falling through would say it twice.
        if (gateway.deliverRealtime(reply.sessionId, reply.text)) {
          log.info(
            `xfyun-voice: turn.end session=${reply.sessionId} turn=${reply.turn} chars=${reply.text.length} spoken=realtime`,
          );
          return;
        }
        const delivered = gateway.speak(reply.sessionId, reply.text);
        log.info(
          `xfyun-voice: turn.end session=${reply.sessionId} turn=${reply.turn} chars=${reply.text.length} spoken=${delivered}`,
        );
      } catch (error) {
        log.warn(`xfyun-voice: session/event handler failed message=${messageOf(error)}`);
      }
    },
    { global: true },
  );

  ctx.effect(() => server.registerUpgrade({ path: ROUTE_PATH, handler: gateway.handleUpgrade }), "xfyun-voice: route");
  ctx.effect(() => () => gateway.dispose(), "xfyun-voice: connections");
  log.info(`xfyun-voice: listening on ${ROUTE_PATH} realtime=${realtimeOn() ? 1 : 0} engine=${realtimeOn() ? realtimeEngine : "-"}`);
}
