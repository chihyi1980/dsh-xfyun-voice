/**
 * dsh-xfyun-voice realtime self-test (no browser).
 *
 * Verifies the P0 loop against the real OpenAI Realtime API:
 *
 *   1. Handshake with the key from `DSH_SECRET_OPENAI_API_KEY` / the secret
 *      file, then `session.updated` with the tools and voice we asked for.
 *   2. A plain typed turn -> model audio at 24 kHz (written to
 *      `realtime-sample.wav` so it can be listened to) and a transcript.
 *   3. A question about the local machine -> the model calls `ask_dsh` with a
 *      usable query instead of answering from its own knowledge, and speaks
 *      again once a tool result is handed back.
 *
 * Run from the repository root: node selftest-realtime.mjs
 */
import { writeFileSync } from "node:fs";
import { openaiKey, RealtimeBridge, REALTIME_MODEL, API_RATE } from "./dsh-xfyun-voice/lib/realtime.js";

const key = openaiKey();
if (key === undefined) {
  console.error("FAIL: 找不到 OPENAI_API_KEY（env DSH_SECRET_OPENAI_API_KEY 或 bot/secrets.json）");
  process.exit(1);
}

const TIMEOUT_MS = 45_000;
let failures = 0;

function check(name, ok, detail = "") {
  if (ok) {
    console.log(`PASS  ${name}${detail === "" ? "" : `  (${detail})`}`);
    return;
  }
  failures += 1;
  console.log(`FAIL  ${name}${detail === "" ? "" : `  (${detail})`}`);
}

/** One turn's collected facts. */
let turn;

const waiters = {
  ready: undefined,
  responseDone: undefined,
  toolCall: undefined,
};

function arm(name) {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  waiters[name] = { promise, resolve };
  return promise;
}

function fire(name, value) {
  const waiter = waiters[name];
  if (waiter === undefined) return;
  waiters[name] = undefined;
  waiter.resolve(value);
}

function withTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} 逾時 ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}

/** Wrap PCM16 mono in a minimal WAV container so it plays anywhere. */
function wav(pcm, rate) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const bridge = new RealtimeBridge({
  apiKey: key,
  logger: {
    info: (text) => console.log(`  · ${text}`),
    warn: (text) => console.log(`  ! ${text}`),
    debug: () => {},
  },
  onOpen: () => fire("ready", true),
  onAudio: (pcm) => {
    if (turn === undefined) return;
    turn.audioBytes += pcm.length;
    if (turn.firstAudioAt === undefined) turn.firstAudioAt = Date.now();
    turn.chunks.push(pcm);
  },
  onTranscript: ({ role, text }) => {
    if (turn === undefined) return;
    if (role === "assistant") turn.assistant += text;
    else turn.user += text;
  },
  onToolCall: ({ callId, name, query }) => {
    if (turn !== undefined) turn.tool = { callId, name, query };
    fire("toolCall", { callId, name, query });
  },
  onResponseDone: (info) => fire("responseDone", info),
  onError: (error) => console.log(`  ! error: ${error.message}`),
});

/** Run one turn: send text, wait for the response to finish. */
async function speakTurn(prompt) {
  turn = { audioBytes: 0, assistant: "", user: "", tool: undefined, chunks: [], startedAt: Date.now(), firstAudioAt: undefined };
  const done = arm("responseDone");
  bridge.sendUserText(prompt);
  const info = await withTimeout(done, "等回應");
  return { ...turn, status: info?.status ?? "" };
}

async function main() {
  const ready = arm("ready");
  bridge.connect();
  await withTimeout(ready, "連線");
  check("連線並完成 session 設定", bridge.open, `model=${REALTIME_MODEL}`);

  // Let session.update land before the first turn, or the model runs with the
  // default instructions and no tools.
  await new Promise((resolve) => setTimeout(resolve, 800));

  const first = await speakTurn("用一句話回答：你現在可以幫我做什麼？");
  const ttfa = first.firstAudioAt === undefined ? -1 : first.firstAudioAt - first.startedAt;
  check("一般問句會產生語音", first.audioBytes > 0, `${first.audioBytes} bytes, 首音 ${ttfa}ms`);
  check("一般問句有逐字稿", first.assistant.trim() !== "", first.assistant.slice(0, 60));
  check("一般問句不呼叫工具", first.tool === undefined);
  if (first.chunks.length > 0) {
    writeFileSync("realtime-sample.wav", wav(Buffer.concat(first.chunks), API_RATE));
    console.log(`      音檔：realtime-sample.wav（${(first.audioBytes / (API_RATE * 2)).toFixed(1)}s）`);
  }

  // The decisive test: a machine-local question must become a tool call.
  turn = { audioBytes: 0, assistant: "", user: "", tool: undefined, chunks: [], startedAt: Date.now(), firstAudioAt: undefined };
  const toolCall = arm("toolCall");
  bridge.sendUserText("幫我查一下我電腦上的 LINE 訊息，有沒有未讀的？");
  const call = await withTimeout(toolCall, "等 ask_dsh 呼叫");
  check("本機問題會呼叫 ask_dsh", call.callId !== "", `query=${call.query || "(empty)"}`);
  check("ask_dsh 帶了可用的查詢字串", typeof call.query === "string" && call.query.trim() !== "", `${call.query.length} chars`);
  // The reply that carried the function call ends right after it; drain that
  // `response.done` so the next one is unambiguously the answer.
  await new Promise((resolve) => setTimeout(resolve, 900));

  // Stand in for the DSH turn that the browser would submit.
  turn = { audioBytes: 0, assistant: "", user: "", tool: undefined, chunks: [], startedAt: Date.now(), firstAudioAt: undefined };
  const afterTool = arm("responseDone");
  bridge.sendToolResult(call.callId, "有三則未讀訊息：兩則來自客戶，一則系統通知。");
  await withTimeout(afterTool, "等工具結果後的回應");
  check("工具結果回來後會再開口", turn.audioBytes > 0, `${turn.audioBytes} bytes`);
  check(
    "工具結果後的摘要夠短",
    turn.assistant.length > 0 && turn.assistant.length <= 220,
    `${turn.assistant.length} chars: ${turn.assistant.slice(0, 80)}`,
  );
  if (turn.chunks.length > 0) {
    writeFileSync("realtime-answer.wav", wav(Buffer.concat(turn.chunks), API_RATE));
    console.log(`      音檔：realtime-answer.wav（${(turn.audioBytes / (API_RATE * 2)).toFixed(1)}s）`);
  }

  bridge.close();
  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`FAIL: ${error?.message ?? error}`);
  bridge.close();
  process.exit(1);
});
