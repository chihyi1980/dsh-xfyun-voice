/**
 * dsh-xfyun-voice — Gemini Live self-test (no browser).
 *
 * The same four questions the OpenAI self-test asks, so the two engines can be
 * compared on behaviour rather than on impressions:
 *
 *   1. Does the session reach `setupComplete`?
 *   2. Does a plain turn produce model audio and a transcript?
 *   3. Does a machine-local question become an `ask_dsh` call instead of an
 *      answer invented from the model's own knowledge?
 *   4. After a tool result, does it speak again, and briefly?
 *
 * Run from the repository root: node selftest-gemini.mjs [model]
 * Audio: gemini-sample.wav, gemini-answer.wav
 */
import { writeFileSync } from "node:fs";
import { GEMINI_MODEL, geminiKey } from "./dsh-xfyun-voice/lib/engines/gemini.js";
import { createEngine } from "./dsh-xfyun-voice/lib/engines/index.js";

const key = geminiKey();
if (key === undefined) {
  console.error("FAIL: 找不到 GEMINI_API_KEY（env DSH_SECRET_GEMINI_API_KEY 或 bot/secrets.json）");
  process.exit(1);
}
const model = process.argv[2] ?? GEMINI_MODEL;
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

let turn;
const waiters = { ready: undefined, responseDone: undefined, toolCall: undefined };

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

const OUTPUT_RATE = 24_000;

const engine = createEngine("gemini", {
  apiKey: key,
  model,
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
  onError: (error) => console.log(`  ! error: ${error.message.slice(0, 200)}`),
});

function freshTurn() {
  return { audioBytes: 0, assistant: "", user: "", tool: undefined, chunks: [], startedAt: Date.now(), firstAudioAt: undefined };
}

async function speakTurn(prompt) {
  turn = freshTurn();
  const done = arm("responseDone");
  engine.sendUserText(prompt);
  const info = await withTimeout(done, "等回應");
  return { ...turn, status: info?.status ?? "" };
}

async function main() {
  const ready = arm("ready");
  engine.connect();
  await withTimeout(ready, "連線並完成 setup");
  check("session 設定完成", engine.ready, `model=${model}, voice=${engine.voice}`);

  const first = await speakTurn("用一句話回答：你現在可以幫我做什麼？");
  const ttfa = first.firstAudioAt === undefined ? -1 : first.firstAudioAt - first.startedAt;
  check("一般問句會產生語音", first.audioBytes > 0, `${first.audioBytes} bytes, 首音 ${ttfa}ms`);
  check("一般問句有逐字稿", first.assistant.trim() !== "", first.assistant.slice(0, 60));
  check("一般問句不呼叫工具", first.tool === undefined);
  if (first.chunks.length > 0) {
    writeFileSync("gemini-sample.wav", wav(Buffer.concat(first.chunks), OUTPUT_RATE));
    console.log(`      音檔：gemini-sample.wav（${(first.audioBytes / (OUTPUT_RATE * 2)).toFixed(1)}s）`);
  }

  turn = freshTurn();
  const toolCall = arm("toolCall");
  engine.sendUserText("幫我查一下我電腦上的 LINE 訊息，有沒有未讀的？");
  const call = await withTimeout(toolCall, "等 ask_dsh 呼叫");
  check("本機問題會呼叫 ask_dsh", call.callId !== "", `query=${call.query || "(empty)"}`);
  check("ask_dsh 帶了可用的查詢字串", typeof call.query === "string" && call.query.trim() !== "", `${call.query.length} chars`);
  // The turn that carried the function call keeps speaking after the call
  // arrives ("我查一下"), and its `turnComplete` lands later. Waiting it out is
  // what makes the next completion unambiguously the answer — 900 ms was short
  // enough to attribute the filler to the reply.
  await new Promise((resolve) => setTimeout(resolve, 3500));

  turn = freshTurn();
  const afterTool = arm("responseDone");
  engine.sendToolResult(call.callId, "有三則未讀訊息：兩則來自客戶，一則系統通知。");
  await withTimeout(afterTool, "等工具結果後的回應");
  check("工具結果回來後會再開口", turn.audioBytes > 0, `${turn.audioBytes} bytes`);
  check(
    "工具結果後的摘要夠短",
    turn.assistant.length > 0 && turn.assistant.length <= 220,
    `${turn.assistant.length} chars: ${turn.assistant.slice(0, 80)}`,
  );
  if (turn.chunks.length > 0) {
    writeFileSync("gemini-answer.wav", wav(Buffer.concat(turn.chunks), OUTPUT_RATE));
    console.log(`      音檔：gemini-answer.wav（${(turn.audioBytes / (OUTPUT_RATE * 2)).toFixed(1)}s）`);
  }

  engine.close();
  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`FAIL: ${error?.message ?? error}`);
  engine.close();
  process.exit(1);
});
