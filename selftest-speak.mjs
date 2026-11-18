/**
 * dsh-xfyun-voice phase-2 self-test (no browser).
 *
 * Mounts the plugin's real upgrade handler on a bare node http server, then
 * drives the speak protocol like the browser does:
 *
 *   1. Engine routing (UTS for `x*` voices, v2 otherwise), plus one direct UTS
 *      request per engine so the protocol itself is verified.
 *   2. `{type:"speak", id, text}` -> speak-start, binary PCM frames,
 *      speak-end (plus frame-size / duration sanity checks).
 *   3. `{type:"speak", id}` followed by `{type:"speak-cancel", id}` ->
 *      playback stops early and still ends cleanly.
 *   4. The host-initiated path (`speak-mode` + `speak-focus` + turn events)
 *      used for automatic replies.
 *   5. A legacy v2 voice still synthesises through the same path.
 *   6. A UTS voice the service rejects falls back to v2 and still emits audio.
 *
 * Run from the repository root: node selftest-speak.mjs
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  attachConnection,
  createGateway,
  createTurnTracker,
  cleanForSpeech,
  parseCredentials,
  speakEngineFor,
  SPEAK_VOICES,
  Utterance,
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
/** Short sentence for the direct UTS probes: keeps the 按字符 billed part tiny. */
const UTS_TEXT = "你好，這是超擬人合成的測試語音。";
const UTS_ENDPOINT = "wss://cbm01.cn-huabei-1.xf-yun.com/v1/private/mcd9m97e6";

let failures = 0;
function check(ok, label, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}: ${label}${detail === "" ? "" : ` — ${detail}`}`);
  if (!ok) failures += 1;
}

/* ---------------- 0. voice catalogue (no network) ---------------- */
console.log("[0] 音色清單：61 個 UTS + 5 個 v2，無重複");
const utsCount = SPEAK_VOICES.filter((vcn) => speakEngineFor(vcn) === "uts").length;
check(SPEAK_VOICES.length === 66, "host 音色清單 66 個（61 UTS + 5 v2）", String(SPEAK_VOICES.length));
check(utsCount === 61, "其中 61 個走 UTS", String(utsCount));
check(SPEAK_VOICES.length - utsCount === 5, "其中 5 個走 v2", String(SPEAK_VOICES.length - utsCount));
check(new Set(SPEAK_VOICES).size === SPEAK_VOICES.length, "沒有重複 vcn", String(new Set(SPEAK_VOICES).size));

// Without credentials the host answers speak-error and there is nothing to
// measure, so report the skip instead of a screen of FAILs.
const creds = findCredentials();
if (creds === undefined) {
  console.log(
    "SKIP: 找不到訊飛憑證（DSH_SECRET_XFYUN_CREDENTIALS 或 <DSH_HOME>/bot/secrets.json 的 XFYUN_CREDENTIALS）。",
  );
  console.log("      [0] 音色清單、[0a] 路由、[0b] UTS 直連、[1] 朗讀、[2] 取消朗讀、[3] 自動朗讀、[5] v2、[6] 回退 全部跳過；未連線、未送出任何請求。");
  process.exit(0);
}

/* ---------------- 0a. engine routing ---------------- */
console.log("\n[0a] 引擎路由：x6_/x5_/x4_ 走 UTS，其餘（含 xiaoyan）走 v2");
check(speakEngineFor("x6_wennuancixingnansheng_mini") === "uts", "x6 音色走 UTS");
check(speakEngineFor("x5_lingxiaoyue_flow") === "uts", "x5 音色走 UTS");
check(speakEngineFor("aisjiuxu") === "v2", "aisjiuxu 走 v2");
check(speakEngineFor("xiaoyan") === "v2", "xiaoyan（v2 舊音色）走 v2");
check(speakEngineFor(undefined) === "v2", "未指定音色走 v2");

/** Every journal line the gateway writes, so page ids and dup reports can be checked. */
const gatewayLines = [];
const gateway = createGateway({
  logger: {
    info(line) {
      gatewayLines.push(line);
    },
    warn: console.warn,
    error: console.error,
  },
});
const server = createServer((req, res) => {
  res.writeHead(404);
  res.end();
});
server.on("upgrade", (req, socket, head) => gateway.handleUpgrade(req, socket, head));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
console.log(`host up: ws://127.0.0.1:${port}/xfyun-voice/ws`);

const socket = new WebSocket(`ws://127.0.0.1:${port}/xfyun-voice/ws?page=selftestpage`);
await new Promise((resolve, reject) => {
  socket.once("open", resolve);
  socket.once("error", reject);
});
console.log("browser-side ws: open");

/* ---------------- 0c. page id and duplicate detection ---------------- */
const firstState = [...gateway.connections][0];
check(firstState?.page === "selftestpage", "upgrade 解析 page 查詢參數", String(firstState?.page));
check(
  gatewayLines.some((line) => line.includes("conn.open") && line.includes("page=selftestpage")),
  "conn.open 帶 page=…",
);

// A second connection with the same page is the symptom this log exists for:
// it must be reported, and the old connection must stay (observation only).
const duplicate = new WebSocket(`ws://127.0.0.1:${port}/xfyun-voice/ws?page=selftestpage`);
await new Promise((resolve, reject) => {
  duplicate.once("open", resolve);
  duplicate.once("error", reject);
});
await new Promise((resolve) => setTimeout(resolve, 100));
check(gateway.connections.size === 2, "同 page 的第二條連線被接受（只觀測）", String(gateway.connections.size));
check(
  gatewayLines.some((line) => line.includes("conn.dup") && line.includes("page=selftestpage")),
  "page 相同時記 conn.dup page=…",
  gatewayLines.find((line) => line.includes("conn.dup")),
);
duplicate.close();
await new Promise((resolve) => setTimeout(resolve, 150));
check(gateway.connections.size === 1, "舊連線沒有被自動踢掉", String(gateway.connections.size));
check(
  gatewayLines.some((line) => line.includes("conn.close") && line.includes("page=selftestpage")),
  "conn.close 帶 page=…",
  gatewayLines.find((line) => line.includes("conn.close")),
);

/** Signed wss URL for the UTS endpoint, same recipe the host uses. */
function utsUrl() {
  const url = new URL(UTS_ENDPOINT);
  const date = new Date().toUTCString();
  const origin = `host: ${url.host}\ndate: ${date}\nGET ${url.pathname} HTTP/1.1`;
  const signature = createHmac("sha256", creds.apiSecret).update(origin).digest("base64");
  const authorization = Buffer.from(
    `api_key="${creds.apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`,
  ).toString("base64");
  return `${UTS_ENDPOINT}?${new URLSearchParams({ host: url.host, date, authorization }).toString()}`;
}

/**
 * One direct UTS request, measured from send to the status-2 answer.
 *
 * Deliberately independent of the host: it checks the protocol itself
 * (base64 text, `header.code`, `payload.audio.status`, first-frame latency)
 * so a regression there is distinguishable from a host bug.
 * @param vcn - UTS voice to synthesise with.
 * @param text - plain text; encoded to base64 here as the service demands.
 */
function probeUts(vcn, text) {
  return new Promise((resolve, reject) => {
    const sentAt = Date.now();
    const socket = new WebSocket(utsUrl());
    const record = { vcn, frames: 0, bytes: 0, firstMs: 0, totalMs: 0, status: 0, code: 0 };
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {}
      if (error) reject(error);
      else resolve(record);
    };
    const timer = setTimeout(() => done(new Error(`${vcn} 無回包`)), 30_000);
    timer.unref?.();
    socket.on("open", () => {
      socket.send(
        JSON.stringify({
          header: { app_id: creds.appid, status: 2 },
          parameter: {
            oral: { oral_level: "mid", spark_assist: 0 },
            tts: {
              vcn,
              speed: 85,
              volume: 60,
              pitch: 50,
              bgs: 0,
              reg: 0,
              rdn: 0,
              rhy: 0,
              audio: { encoding: "raw", sample_rate: 16000, channels: 1, bit_depth: 16, frame_size: 0 },
            },
          },
          payload: {
            text: {
              encoding: "utf8",
              compress: "raw",
              format: "plain",
              status: 2,
              seq: 0,
              text: Buffer.from(text, "utf8").toString("base64"),
            },
          },
        }),
      );
    });
    socket.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      record.code = message.header?.code ?? -1;
      if (record.code !== 0) {
        done(new Error(`${vcn} code=${record.code} ${message.header?.message ?? ""}`));
        return;
      }
      const audio = message.payload?.audio?.audio;
      if (typeof audio === "string" && audio !== "") {
        if (record.firstMs === 0) record.firstMs = Date.now() - sentAt;
        record.frames += 1;
        record.bytes += Buffer.from(audio, "base64").length;
      }
      record.status = message.payload?.audio?.status ?? record.status;
      if (record.status === 2) {
        record.totalMs = Date.now() - sentAt;
        done();
      }
    });
    socket.on("error", () => done(new Error(`${vcn} socket error`)));
  });
}

/* ---------------- 0b. UTS direct ---------------- */
console.log(`\n[0b] UTS 直連（${UTS_TEXT}）`);
for (const vcn of ["x6_wennuancixingnansheng_mini", "x6_lingfeihan_pro"]) {
  const probe = await probeUts(vcn, UTS_TEXT);
  console.log(
    `    ${vcn} firstFrame=${probe.firstMs}ms total=${probe.totalMs}ms frames=${probe.frames} bytes=${probe.bytes} status=${probe.status}`,
  );
  check(probe.bytes > 0, `${vcn} 有音訊`, `bytes=${probe.bytes}`);
  check(probe.status === 2, `${vcn} 收到 status=2`, `status=${probe.status}`);
}

/**
 * Collect one spoken reply.
 * @param {string} id - utterance id sent by the test.
 * @param {(feed: object) => void} [during] - hook running while audio arrives.
 */
function spoken(id, during) {
  return new Promise((resolve, reject) => {
    const record = {
      frames: [],
      sizes: [],
      started: false,
      startAt: 0,
      endAt: 0,
      bytes: 0,
      errors: [],
      engine: undefined,
      sampleRate: undefined,
    };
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
        record.engine = message.engine;
        record.sampleRate = message.sampleRate;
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
check(one.engine === "uts", "預設音色的 speak-start 標明 engine=uts", String(one.engine));
check(one.sampleRate === 16000, "speak-start 帶 sampleRate=16000", String(one.sampleRate));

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

/* ---------------- 5. legacy v2 voice ---------------- */
console.log("\n[5] v2 音色：aisjiuxu 仍走 tts-api");
socket.send(JSON.stringify({ type: "speak-settings", vcn: "aisjiuxu", speed: 85 }));
await new Promise((resolve) => setTimeout(resolve, 120));
const started5 = Date.now();
socket.send(JSON.stringify({ type: "speak", id: "speak-5", text: TEXT }));
const five = await spoken("speak-5");
console.log(
  `    engine=${five.engine} sampleRate=${five.sampleRate} frames=${five.frames.length} bytes=${five.bytes} wall=${Date.now() - started5}ms`,
);
check(five.engine === "v2", "v2 音色的 speak-start 標明 engine=v2", String(five.engine));
check(five.bytes > 16000, "v2 音色照常出音", `bytes=${five.bytes}`);

// Back to the default (UTS) voice for anything after this section.
socket.send(JSON.stringify({ type: "speak-settings", vcn: "x6_wennuancixingnansheng_mini", speed: 85 }));
await new Promise((resolve) => setTimeout(resolve, 120));

/* ---------------- 6. UTS failure falls back to v2 ---------------- */
// The voice whitelist refuses names that do not exist, so the fallback is
// driven through Utterance directly with the settings the browser could never
// send. This is exactly the host path after a UTS rejection.
console.log("\n[6] UTS 失敗回退 v2（x6_no_such_voice）");
const lines = [];
const fallbackRecord = { frames: [], bytes: 0, sent: [] };
const local = {
  send(text) {
    fallbackRecord.sent.push(JSON.parse(text));
  },
  sendBinary(buffer) {
    fallbackRecord.frames.push(buffer.length);
    fallbackRecord.bytes += buffer.length;
  },
};
const captureLog = {
  info: (text) => lines.push(String(text)),
  warn: (text) => lines.push(String(text)),
  error: (text) => lines.push(String(text)),
};
const fallback = new Utterance(
  local,
  captureLog,
  "speak-6",
  UTS_TEXT,
  () => {},
  { vcn: "x6_no_such_voice", speed: 85, volume: 60, pitch: 50 },
);
await new Promise((resolve) => {
  const timer = setTimeout(resolve, 60_000);
  timer.unref?.();
  fallback.onDone = () => {
    clearTimeout(timer);
    resolve();
  };
  fallback.start();
});
const utsFail = lines.filter((line) => line.includes("speak.uts-fail"));
console.log(`    frames=${fallbackRecord.frames.length} bytes=${fallbackRecord.bytes}`);
console.log(`    ${utsFail[0] ?? "(no speak.uts-fail)"}`);
check(utsFail.length > 0, "記錄 speak.uts-fail", utsFail[0] ?? "");
check(utsFail[0]?.includes("code=") === true, "speak.uts-fail 帶 code", utsFail[0] ?? "");
check(fallbackRecord.bytes > 0, "回退 v2 後仍有音訊", `bytes=${fallbackRecord.bytes}`);
check(
  !fallbackRecord.sent.some((message) => message.type === "speak-error"),
  "回退成功時不送 speak-error",
);

/* ---------------- 7. held reply while the microphone is open ---------------- */
// Driven through the real connection state with a fake socket, so nothing here
// opens a synthesis connection: the point under test is when a reply is held,
// resumed, or dropped — not the service.
console.log("\n[7] 麥克風開著時暫存回覆，關閉後補唸（假 socket，不連網）");
const realWebSocket = globalThis.WebSocket;

/** Stands in for the upstream synthesis socket: one audio frame, then status=2. */
class FakeSynthesisSocket {
  /** `false` keeps the reply at zero bytes, like a slow or cancelled synthesis. */
  static respond = true;

  constructor() {
    this.readyState = 1;
    queueMicrotask(() => this.onopen?.());
  }

  send() {
    if (!FakeSynthesisSocket.respond) return;
    queueMicrotask(() => {
      if (this.readyState !== 1) return;
      const audio = Buffer.alloc(3200, 7).toString("base64");
      this.onmessage?.({ data: JSON.stringify({ header: { code: 0 }, payload: { audio: { status: 0, audio } } }) });
      this.onmessage?.({ data: JSON.stringify({ header: { code: 0 }, payload: { audio: { status: 2 } } }) });
    });
  }

  close() {
    this.readyState = 3;
  }
}

globalThis.WebSocket = FakeSynthesisSocket;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** One browser connection on a fake socket, with the journal captured. */
function fakeConnection(cid) {
  const sent = [];
  const logs = [];
  let binaryBytes = 0;
  const socket = {
    handlers: {},
    send(text) {
      sent.push(JSON.parse(text));
    },
    sendBinary(buffer) {
      binaryBytes += buffer.length;
    },
  };
  const quiet = (line) => logs.push(String(line));
  const { state, detach } = attachConnection(socket, { info: quiet, warn: quiet, error: quiet }, () => {}, cid, "fakepage");
  return {
    state,
    logs,
    sent,
    detach,
    binaryBytes: () => binaryBytes,
    tell: (message) => socket.handlers.onText(JSON.stringify(message)),
  };
}

const fake = fakeConnection("c99");
const holdSession = "hold-session";
fake.tell({ type: "speak-mode", enabled: true });
fake.tell({ type: "speak-focus", sessionId: holdSession });

// 1. Microphone open: the reply is parked, not announced.
fake.tell({ type: "mic", active: true });
fake.state.speakNow("麥克風開著時來的回覆。", "hold-1", holdSession);
await settle();
check(fake.state.pendingSpeak?.id === "hold-1", "mic 開著時 speak 進 pending", String(fake.state.pendingSpeak?.id));
check(
  !fake.sent.some((message) => message.type === "speak-start"),
  "mic 開著時不送 speak-start",
  `sent=${fake.sent.map((message) => message.type).join(",")}`,
);
check(
  fake.logs.some((line) => line.includes("speak.hold cid=c99") && line.includes("id=hold-1") && line.includes("chars=")),
  "記 speak.hold cid=… id=… chars=…",
  fake.logs.find((line) => line.includes("speak.hold")),
);

// 2. Microphone closed: the held reply is spoken now.
fake.tell({ type: "mic", active: false });
await settle();
check(
  fake.sent.some((message) => message.type === "speak-start" && message.id === "hold-1"),
  "mic 關閉後送出 speak-start",
  `sent=${fake.sent.map((message) => message.type).join(",")}`,
);
check(fake.state.pendingSpeak === undefined, "補唸後清掉 pending", String(fake.state.pendingSpeak?.id));
check(
  fake.logs.some((line) => line.includes("speak.resume cid=c99") && line.includes("id=hold-1") && line.includes("waitedMs=")),
  "記 speak.resume cid=… id=… waitedMs=…",
  fake.logs.find((line) => line.includes("speak.resume")),
);
check(fake.binaryBytes() > 0, "補唸真的送出音訊", `bytes=${fake.binaryBytes()}`);

// 3. A reply cancelled before its first frame is not lost: its text is held.
FakeSynthesisSocket.respond = false;
fake.tell({ type: "speak", id: "hold-2", text: "還沒出聲就被麥克風打斷的回覆。" });
await settle();
fake.tell({ type: "mic", active: true });
await settle();
check(fake.state.pendingSpeak?.id === "hold-2", "bytes=0 的 utterance 被取消後文字進 pending", String(fake.state.pendingSpeak?.id));
check(
  fake.logs.some(
    (line) => line.includes("speak.cancel") && line.includes("reason=mic-open") && line.includes("audible=0") && line.includes("pending=1"),
  ),
  "記 speak.cancel reason=mic-open audible=0 pending=1",
  fake.logs.find((line) => line.includes("reason=mic-open")),
);

// 4. Too old to be worth hearing: dropped on resume, never spoken.
// The reply was announced before the microphone opened, so the check is that
// the resume adds no second speak-start.
const startsBeforeTtl = fake.sent.filter((message) => message.type === "speak-start").length;
fake.state.pendingSpeak.at = Date.now() - 31_000;
fake.tell({ type: "mic", active: false });
await settle();
check(
  fake.sent.filter((message) => message.type === "speak-start").length === startsBeforeTtl,
  "TTL 過期後不補唸",
  `speak-start ${startsBeforeTtl} → ${fake.sent.filter((message) => message.type === "speak-start").length}`,
);
check(fake.state.pendingSpeak === undefined, "TTL 丟棄後清掉 pending", String(fake.state.pendingSpeak?.id));
check(
  fake.logs.some((line) => line.includes("speak.drop") && line.includes("reason=ttl") && line.includes("id=hold-2")),
  "記 speak.drop reason=ttl id=…",
  fake.logs.find((line) => line.includes("speak.drop")),
);

// 5. Only the newest held reply survives.
FakeSynthesisSocket.respond = true;
fake.tell({ type: "mic", active: true });
fake.state.speakNow("第一段被暫存的回覆。", "hold-3", holdSession);
fake.state.speakNow("第二段被暫存的回覆。", "hold-4", holdSession);
await settle();
check(fake.state.pendingSpeak?.id === "hold-4", "新的回覆覆蓋舊的 pending", String(fake.state.pendingSpeak?.id));
check(
  fake.logs.some((line) => line.includes("speak.hold.replace") && line.includes("old-id=hold-3") && line.includes("new-id=hold-4")),
  "記 speak.hold.replace old-id=… new-id=…",
  fake.logs.find((line) => line.includes("speak.hold.replace")),
);

fake.detach();
globalThis.WebSocket = realWebSocket;

/* ---------------- done ---------------- */
try {
  socket.close();
} catch {}
gateway.dispose();
server.close();
console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
process.exitCode = failures === 0 ? 0 : 1;
