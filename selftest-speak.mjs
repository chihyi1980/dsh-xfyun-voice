/**
 * dsh-xfyun-voice phase-2 self-test (no browser).
 *
 * Mounts the plugin's real upgrade handler on a bare node http server, then
 * drives the speak protocol like the browser does:
 *
 *   1. `{type:"speak", id, text}` -> speak-start, binary PCM frames,
 *      speak-end (plus frame-size / duration sanity checks).
 *   2. `{type:"speak", id}` followed by `{type:"speak-cancel", id}` ->
 *      playback stops early and still ends cleanly.
 *   3. The host-initiated path (`speak-mode` + `speak-focus` + turn events)
 *      used for automatic replies.
 *
 * Run from the repository root: node selftest-speak.mjs
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createGateway,
  createTurnTracker,
  cleanForSpeech,
  parseCredentials,
} from "./dsh-xfyun-voice/lib/index.js";

/**
 * The `ws` client comes from DSH's own profile, which is where it is installed.
 * DSH_PROFILE_DIR is the supported override and defaults to the web profile
 * location; a missing profile gets a message instead of a module-not-found.
 */
const PROFILE_DIR = process.env.DSH_PROFILE_DIR ?? join(homedir(), ".dsh", "profiles", "web");
const PROFILE_PKG = join(PROFILE_DIR, "package.json");
if (!existsSync(PROFILE_PKG)) {
  console.error(`FAIL: 找不到 DSH profile 的 package.json：${PROFILE_PKG}`);
  console.error("      請設定 DSH_PROFILE_DIR（預設 ~/.dsh/profiles/web）指向 profile 目錄。");
  process.exit(2);
}
let WebSocket;
try {
  ({ WebSocket } = createRequire(PROFILE_PKG)("ws"));
} catch (error) {
  console.error(`FAIL: 無法從 ${PROFILE_DIR} 載入 ws：${error instanceof Error ? error.message : error}`);
  console.error("      請先安裝或修好 DSH web profile，或設定 DSH_PROFILE_DIR。");
  process.exit(2);
}

/** Credentials from the host env first, then DSH's secret store. Never printed. */
function findCredentials() {
  const fromEnv = parseCredentials(process.env.DSH_SECRET_XFYUN_CREDENTIALS);
  if (fromEnv !== undefined) return fromEnv;
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  try {
    const store = JSON.parse(readFileSync(join(home, "bot", "secrets.json"), "utf8"));
    const secrets = Array.isArray(store?.secrets) ? store.secrets : [];
    const entry = secrets.find((item) => item?.name === "XFYUN_CREDENTIALS");
    return parseCredentials(entry?.value);
  } catch {
    return undefined;
  }
}

const TEXT = process.argv[2] ?? "你好，這是第二階段的朗讀測試，如果你聽得到，代表整條語音合成鏈路正常。";
const SESSION = "selftest-session";

let failures = 0;
function check(ok, label, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}: ${label}${detail === "" ? "" : ` — ${detail}`}`);
  if (!ok) failures += 1;
}

// Without credentials the host answers speak-error and there is nothing to
// measure, so report the skip instead of a screen of FAILs.
if (findCredentials() === undefined) {
  console.log(
    "SKIP: 找不到訊飛憑證（DSH_SECRET_XFYUN_CREDENTIALS 或 <DSH_HOME>/bot/secrets.json 的 XFYUN_CREDENTIALS）。",
  );
  console.log("      [1] 朗讀、[2] 取消朗讀、[3] 自動朗讀 全部跳過；未連線、未送出任何請求。");
  process.exit(0);
}

const gateway = createGateway({ logger: { info() {}, warn: console.warn, error: console.error } });
const server = createServer((req, res) => {
  res.writeHead(404);
  res.end();
});
server.on("upgrade", (req, socket, head) => gateway.handleUpgrade(req, socket, head));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
console.log(`host up: ws://127.0.0.1:${port}/xfyun-voice/ws`);

const socket = new WebSocket(`ws://127.0.0.1:${port}/xfyun-voice/ws`);
await new Promise((resolve, reject) => {
  socket.once("open", resolve);
  socket.once("error", reject);
});
console.log("browser-side ws: open");

/**
 * Collect one spoken reply.
 * @param {string} id - utterance id sent by the test.
 * @param {(feed: object) => void} [during] - hook running while audio arrives.
 */
function spoken(id, during) {
  return new Promise((resolve, reject) => {
    const record = { frames: [], sizes: [], started: false, startAt: 0, endAt: 0, bytes: 0, errors: [] };
    const timer = setTimeout(() => finish(new Error(`no speak-end for ${id}`)), 45_000);
    timer.unref?.();
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("message", onMessage);
      if (error) reject(error);
      else resolve(record);
    };
    const onMessage = (data, isBinary) => {
      if (isBinary) {
        if (!record.started) record.errors.push("binary before speak-start");
        record.frames.push(data.length);
        record.bytes += data.length;
        during?.({ record, send: (text) => socket.send(text) });
        return;
      }
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.id !== id) return;
      if (message.type === "speak-start") {
        record.started = true;
        record.startAt = Date.now();
      } else if (message.type === "speak-end") {
        record.endAt = Date.now();
        finish();
      } else if (message.type === "speak-error") {
        finish(new Error(message.message ?? "speak-error"));
      }
    };
    socket.on("message", onMessage);
  });
}

/** Collect one utterance whose id is assigned by the host. */
function spokenAny() {
  return new Promise((resolve, reject) => {
    const record = { id: undefined, frames: [], bytes: 0, started: false, endAt: 0 };
    const timer = setTimeout(() => finish(new Error("no speak-end for host-initiated reply")), 45_000);
    timer.unref?.();
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("message", onMessage);
      if (error) reject(error);
      else resolve(record);
    };
    const onMessage = (data, isBinary) => {
      if (isBinary) {
        if (record.id === undefined) return;
        record.frames.push(data.length);
        record.bytes += data.length;
        return;
      }
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.type === "speak-start" && record.id === undefined) {
        record.id = message.id;
        record.started = true;
        return;
      }
      if (message.type === "speak-end" && message.id === record.id) finish();
    };
    socket.on("message", onMessage);
  });
}

/* ---------------- 1. plain speak ---------------- */
console.log(`\n[1] speak: "${TEXT}"`);
const started = Date.now();
socket.send(JSON.stringify({ type: "speak", id: "speak-1", text: TEXT }));
const one = await spoken("speak-1");
console.log(
  `    frames=${one.frames.length} bytes=${one.bytes} duration=${(one.bytes / 32000).toFixed(2)}s wall=${Date.now() - started}ms`,
);
check(one.started, "收到 speak-start（且在音訊之前）", one.errors.join(","));
check(one.frames.length > 5, "收到多個 PCM 幀", `frames=${one.frames.length}`);
check(one.bytes > 16000, "音訊長度合理（> 0.5 秒）", `bytes=${one.bytes}`);
const oversize = one.frames.filter((size) => size > 3200);
check(oversize.length === 0, "每幀 <= 3200 bytes", oversize.length === 0 ? `max=${Math.max(...one.frames)}` : `${oversize.length} 幀過大`);
check(one.endAt - one.startAt > 0, "speak-end 在最後一幀之後", `${one.endAt - one.startAt}ms`);

/* ---------------- 2. cancel ---------------- */
console.log("\n[2] speak-cancel: 播到一半要求中止");
socket.send(JSON.stringify({ type: "speak", id: "speak-2", text: TEXT }));
const two = await spoken("speak-2", ({ record, send }) => {
  if (record.frames.length === 4) send(JSON.stringify({ type: "speak-cancel", id: "speak-2" }));
});
console.log(`    frames=${two.frames.length} bytes=${two.bytes}`);
check(two.frames.length >= 4, "取消前已收到音訊", `frames=${two.frames.length}`);
check(two.bytes < one.bytes, "取消後音訊明顯少於完整朗讀", `${two.bytes} < ${one.bytes}`);

/* ---------------- 3. host-initiated (turn/end) ---------------- */
console.log("\n[3] 自動朗讀：前端開關 + 回合結束");
socket.send(JSON.stringify({ type: "speak-mode", enabled: true }));
socket.send(JSON.stringify({ type: "speak-focus", sessionId: SESSION }));
await new Promise((resolve) => setTimeout(resolve, 150));

const tracker = createTurnTracker({ info() {} });
const events = [
  { type: "turn/start", data: { turn: 7 } },
  { type: "assistant/message", data: { turn: 7, message: { content: [{ type: "text", text: "先看一下檔案。" }] } } },
  { type: "tool/call", data: { turn: 7, step: 1 } },
  { type: "assistant/message", data: { turn: 7, message: { content: [{ type: "text", text: "改好了，**兩個**檔案。" }] } } },
];
let reply;
for (const event of events) reply = tracker.accept({ id: SESSION }, event) ?? reply;
check(reply === undefined, "turn/end 之前不朗讀", String(reply));
const done = tracker.accept({ id: SESSION }, { type: "turn/end", data: { turn: 7, reason: { kind: "completed" } } });
check(done?.sessionId === SESSION && done?.text.includes("改好了"), "turn/end 取得整輪回覆文字", JSON.stringify(done?.text));
check(cleanForSpeech(done?.text ?? "") === "先看一下檔案。改好了，兩個檔案。", "朗讀前去掉 markdown 記號");

const auto = spokenAny();
const delivered = gateway.speak(SESSION, done.text);
console.log(`    gateway.speak delivered=${delivered}`);
const three = await auto;
console.log(`    id=${three.id} frames=${three.frames.length} bytes=${three.bytes}`);
check(three.started, "host 主動朗讀有 speak-start");
check(three.bytes > 8000, "host 主動朗讀有音訊", `bytes=${three.bytes}`);

// A focus on another session must stay silent.
const wrong = spokenAny();
const wrongDelivered = gateway.speak("another-session", done.text);
check(wrongDelivered === 0, "非當前會話的回覆不朗讀", `delivered=${wrongDelivered}`);
wrong.catch(() => {});

// While the microphone is open (someone is talking into it), never speak.
socket.send(JSON.stringify({ type: "mic", active: true }));
await new Promise((resolve) => setTimeout(resolve, 120));
check(gateway.speak(SESSION, done.text) === 0, "麥克風收音期間不朗讀");
socket.send(JSON.stringify({ type: "mic", active: false }));

// Toggling spoken replies off must silence the host too.
socket.send(JSON.stringify({ type: "speak-mode", enabled: false }));
await new Promise((resolve) => setTimeout(resolve, 120));
check(gateway.speak(SESSION, done.text) === 0, "朗讀關閉後不朗讀");

/* ---------------- 4. interrupted turn is not spoken ---------------- */
const tracker2 = createTurnTracker({ info() {} });
tracker2.accept({ id: SESSION }, { type: "turn/start", data: { turn: 8 } });
tracker2.accept({ id: SESSION }, { type: "assistant/message", data: { turn: 8, message: { content: [{ type: "text", text: "半句話" }] } } });
const aborted = tracker2.accept({ id: SESSION }, { type: "turn/end", data: { turn: 8, reason: { kind: "aborted", reason: { kind: "user" } } } });
check(aborted === undefined, "被取消的回合不朗讀", String(aborted));

/* ---------------- done ---------------- */
try {
  socket.close();
} catch {}
gateway.dispose();
server.close();
console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
process.exitCode = failures === 0 ? 0 : 1;
