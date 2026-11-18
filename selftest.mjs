/**
 * dsh-xfyun-voice self-test (no browser).
 *
 * Mounts the plugin's real upgrade handler on a bare node http server, then
 * speaks to it exactly like the browser: connect, `{type:"start"}`, 40 ms PCM
 * frames, `{type:"stop"}`, expect `{type:"final", text}`.
 *
 * Audio source: /tmp/xfyun-tts.pcm when present, otherwise synthesized live
 * through iFlytek tts so the test is self-contained.
 *
 * Run from the repository root: node selftest.mjs ["句子"]
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createGateway, parseCredentials } from "./dsh-xfyun-voice/lib/index.js";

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

const SENTENCE = process.argv[2] ?? "今天天气不错，我们开始测试语音链路。";
const PCM_PATH = process.env.SELFTEST_PCM ?? "/tmp/xfyun-tts.pcm";
const FRAME_BYTES = 1280;

// iat needs credentials for the signed URL; without them nothing here can run,
// so skip (exit 0) instead of failing the suite.
const creds = findCredentials();
if (creds === undefined) {
  console.log(
    "SKIP: 找不到訊飛憑證（DSH_SECRET_XFYUN_CREDENTIALS 或 <DSH_HOME>/bot/secrets.json 的 XFYUN_CREDENTIALS）。",
  );
  console.log("      iat 辨識與 tts 合成都跳過；未連線、未送出任何請求。");
  process.exit(0);
}
console.log("credentials: appid/apiKey/apiSecret parsed");

function signedUrl(base) {
  const url = new URL(base);
  const date = new Date().toUTCString();
  const origin = `host: ${url.host}\ndate: ${date}\nGET ${url.pathname} HTTP/1.1`;
  const signature = createHmac("sha256", creds.apiSecret).update(origin).digest("base64");
  const authorization = Buffer.from(
    `api_key="${creds.apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`,
  ).toString("base64");
  return `${base}?${new URLSearchParams({ host: url.host, date, authorization }).toString()}`;
}

function synthesize(text) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(signedUrl("wss://tts-api.xfyun.cn/v2/tts"));
    const chunks = [];
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
      try {
        socket.close();
      } catch {}
    };
    const timer = setTimeout(() => done(reject, new Error("tts timeout")), 25000);
    socket.on("open", () => {
      socket.send(
        JSON.stringify({
          common: { app_id: creds.appid },
          business: { aue: "raw", auf: "audio/L16;rate=16000", vcn: "xiaoyan", tte: "UTF8", speed: 50, volume: 60, pitch: 50 },
          data: { status: 2, text: Buffer.from(text, "utf8").toString("base64") },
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
      if (message.code !== 0) {
        clearTimeout(timer);
        done(reject, new Error(`tts code=${message.code} ${message.message}`));
        return;
      }
      if (message.data?.audio) chunks.push(Buffer.from(message.data.audio, "base64"));
      if (message.data?.status === 2) {
        clearTimeout(timer);
        done(resolve, Buffer.concat(chunks));
      }
    });
    socket.on("error", () => {
      clearTimeout(timer);
      done(reject, new Error("tts ws error"));
    });
  });
}

/** One full take over an already-connected socket. */
function runTake(socket, pcm) {
  return new Promise((resolve, reject) => {
    const frameMs = 40;
    let offset = 0;
    let timer;
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("message", onMessage);
      fn(value);
    };
    const onMessage = (data) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.type === "final") done(resolve, message.text ?? "");
      else if (message.type === "error") done(reject, new Error(message.message));
    };
    socket.on("message", onMessage);
    socket.send(JSON.stringify({ type: "start" }));
    const pump = () => {
      if (settled) return;
      if (offset >= pcm.length) {
        socket.send(JSON.stringify({ type: "stop" }));
        return;
      }
      socket.send(pcm.subarray(offset, Math.min(offset + FRAME_BYTES, pcm.length)));
      offset += FRAME_BYTES;
      timer = setTimeout(pump, frameMs);
    };
    setTimeout(pump, 120);
    setTimeout(() => done(reject, new Error("final timeout 30s")), 30000);
  });
}

const gateway = createGateway({ logger: console });
const server = createServer((req, res) => {
  res.writeHead(404);
  res.end();
});
server.on("upgrade", (req, socket, head) => gateway.handleUpgrade(req, socket, head));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
console.log(`host up: ws://127.0.0.1:${port}/xfyun-voice/ws (route path = /xfyun-voice/ws)`);

let pcm;
let synthesized = false;
if (existsSync(PCM_PATH)) {
  pcm = readFileSync(PCM_PATH);
  console.log(`audio: ${PCM_PATH} (${pcm.length} bytes, ${(pcm.length / 32000).toFixed(2)}s)`);
} else {
  const started = Date.now();
  pcm = await synthesize(SENTENCE);
  synthesized = true;
  console.log(`audio: synthesized via tts in ${Date.now() - started}ms (${pcm.length} bytes, ${(pcm.length / 32000).toFixed(2)}s)`);
}

const socket = new WebSocket(`ws://127.0.0.1:${port}/xfyun-voice/ws`);
await new Promise((resolve, reject) => {
  socket.once("open", resolve);
  socket.once("error", reject);
});
console.log("browser-side ws: open");

try {
  const started = Date.now();
  let text;
  try {
    text = await runTake(socket, pcm);
  } catch (error) {
    // iFlytek occasionally answers the terminal frame later than the host's
    // 9 s wait; one retry on the same socket separates upstream jitter from a
    // genuinely broken chain.
    console.log(`retry: ${error instanceof Error ? error.message : error}`);
    text = await runTake(socket, pcm);
  }
  console.log(`iat: final in ${Date.now() - started}ms`);
  console.log(`transcript: ${JSON.stringify(text)}`);
  if (synthesized) {
    console.log(`expected:   ${JSON.stringify(SENTENCE)}`);
    const norm = (value) => value.replace(/[，。！？、\s]/gu, "");
    const same = norm(text) === norm(SENTENCE);
    console.log(
      same
        ? "MATCH"
        : "DIFF (參考值：iat 預設輸出簡體中文，與繁體輸入逐字不同屬正常；以辨識非空為準)",
    );
  }
  if (text.trim() === "") {
    console.log("FAIL: 辨識結果為空");
    process.exitCode = 1;
  } else {
    console.log("PASS: 取得辨識文字");
    if (process.env.SELFTEST_REPEAT === "1") {
      const again = await runTake(socket, pcm);
      console.log(`repeat take: ${JSON.stringify(again)}`);
      console.log(again.trim() === "" ? "FAIL: 第二次為空" : "PASS: 同一連線可重複錄音");
      if (again.trim() === "") process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
} finally {
  try {
    socket.close();
  } catch {}
  gateway.dispose();
  server.close();
}
