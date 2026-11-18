/**
 * dsh-xfyun-voice client sanity test (no browser, no React tree).
 *
 * Loads `lib/client.js` through a stub module loader, then calls the plugin's
 * `apply` with a fake slots service. This catches broken wiring — a missing
 * export, a bad slot id, an inject factory that throws — without a browser.
 *
 * Run from the repository root: node selftest-client.mjs
 */
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { SPEAK_VOICES as HOST_SPEAK_VOICES } from "./dsh-xfyun-voice/lib/index.js";

let failures = 0;
function check(ok, label, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}: ${label}${detail === "" ? "" : ` — ${detail}`}`);
  if (!ok) failures += 1;
}

const source = readFileSync(new URL("./dsh-xfyun-voice/lib/client.js", import.meta.url), "utf8");

// Minimal document stub: the plugin injects one <style> into <head>.
const head = {
  children: [],
  appendChild(node) {
    this.children.push(node);
  },
};
const documentStub = {
  querySelectorAll: () => [],
  baseURI: "https://example.test/b/main/",
  head,
  documentElement: head,
  createElement(tagName) {
    return { tagName, id: "", textContent: "" };
  },
  getElementById(id) {
    return head.children.find((node) => node.id === id) ?? null;
  },
};

let factory;
/**
 * Minimal WebSocket stub: opening succeeds on the next tick and every frame
 * the client sends is kept, so the test can count sockets and read diagnostics.
 */
const sockets = [];
class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    sockets.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }
}
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(definition) {
        factory = definition.factory;
      },
    },
    localStorage: {
      store: new Map(),
      getItem(key) {
        return this.store.has(key) ? this.store.get(key) : null;
      },
      setItem(key, value) {
        this.store.set(key, String(value));
      },
    },
    addEventListener() {},
    removeEventListener() {},
  },
  document: documentStub,
  navigator: { mediaDevices: {} },
  WebSocket: FakeSocket,
  console,
  setTimeout,
  clearTimeout,
  URL,
};
sandbox.globalThis = sandbox;

vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "client.js" });
check(typeof factory === "function", "模組透過 __ModuleLoader__ 註冊");

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
};
const moduleExports = factory((name) => {
  if (name === "react") return React;
  throw new Error(`unexpected require: ${name}`);
});
check(typeof moduleExports.apply === "function", "匯出 apply");
check(moduleExports.name === "dsh-xfyun-voice", "匯出 name", moduleExports.name);
check(
  Array.isArray(moduleExports.inject) && moduleExports.inject.includes("slots"),
  "inject 含 slots",
  JSON.stringify(moduleExports.inject),
);

// Fake slots service: capture the registration and exercise its inject factory.
let registration;
const ctx = {
  slots: {
    inject(name, factoryFn) {
      check(name === "conversation.input.left", "掛載到 conversation.input.left", name);
      factoryFn();
    },
    register(definition, component) {
      registration = { definition, component };
      return () => {};
    },
  },
  sessions: {
    scope(sessionId) {
      return {
        get(service) {
          if (service !== "conversation") return undefined;
          return {
            send: async () => {},
            cancel: async () => {},
          };
        },
      };
    },
  },
};

moduleExports.apply(ctx);
check(registration !== undefined, "slot 已註冊");
check(registration?.definition.id === "xfyun-voice", "slot id 正確", registration?.definition.id);
check(typeof registration?.component === "function", "slot 元件是函式");

// The built-in dictation button must be hidden, exactly once and only it.
const micStyle = documentStub.getElementById("xfyun-hide-builtin-mic");
check(micStyle?.textContent?.includes(".bt-mic"), "注入隱藏內建麥克風的樣式", micStyle?.textContent);
check(micStyle?.textContent?.includes("display: none !important"), "樣式帶 !important");
check(!micStyle?.textContent?.includes(".bt-voice"), "不影響 .bt-voice");
moduleExports.apply(ctx);
check(
  head.children.filter((node) => node.id === "xfyun-hide-builtin-mic").length === 1,
  "重複套用時只注入一次",
  String(head.children.length),
);

const injected = registration.definition.inject("session-1");
check(typeof injected.sendPrompt === "function", "inject 提供 sendPrompt");
check(injected.appContext === ctx, "inject 提供 appContext（取消回合用）");

let sendError;
try {
  await injected.sendPrompt("測試");
  sendError = undefined;
} catch (error) {
  sendError = error;
}
check(sendError === undefined, "sendPrompt 走 conversation.send", String(sendError));

// Render smoke test: hooks are stubbed, so this only proves the first render
// path (state defaults, icons, element tree) does not throw.
let tree;
let renderError;
try {
  tree = registration.component({ ...injected, sessionId: "session-1", inputActions: undefined });
} catch (error) {
  renderError = error;
}
check(renderError === undefined, "首次 render 不拋錯", String(renderError));
const flat = JSON.stringify(tree ?? null);
check(flat.includes("語音輸入：點一下開始"), "麥克風按鈕有中文標籤");
check(flat.includes("朗讀：開"), "朗讀開關預設為開");
check(flat.includes("對話模式：關"), "對話模式預設為關");
check(tree?.type === "span" && tree.children.length >= 3, "三個控制項都在同一個 span 內", String(tree?.children?.length));

/* ---------------- one core and one socket per document ---------------- */
// The bundle can be evaluated twice in one page (two chunks, HMR). Both copies
// must share the core on `window`, or every utterance is heard twice.
const CORE_KEY = "__dshXfyunVoiceCore";
const PAGE_ID_KEY = "__dshXfyunVoicePageId";
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const clientLogs = (socket) =>
  socket.sent
    .map((raw) => {
      try {
        return JSON.parse(raw);
      } catch {
        return undefined;
      }
    })
    .filter((message) => message?.type === "client-log")
    .map((message) => message.text);

await tick();
const firstCore = sandbox.window[CORE_KEY];
check(firstCore !== undefined && firstCore !== null, "首次 render 後 core 掛到 window 全域槽");
check(sockets.length === 1, "首次 render 只開一條 socket", String(sockets.length));

const page = sandbox.window[PAGE_ID_KEY];
check(typeof page === "string" && page !== "", "每個 document 生成一個 page id", String(page));
check(sockets[0]?.url?.includes(`?page=${page}`) === true, "socket URL 帶 page=…", sockets[0]?.url);
const firstLogs = clientLogs(sockets[0]);
check(
  firstLogs.some((text) => text === `page=${page} core.create`),
  "client.log 每行帶 page=… 前綴",
  firstLogs[0],
);

// Second evaluation of the same module in the same document (two chunks/HMR).
const ReactSecond = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
};
vm.runInContext(source, sandbox, { filename: "client.js#second" });
const secondExports = factory((name) => {
  if (name === "react") return ReactSecond;
  throw new Error(`unexpected require: ${name}`);
});
let secondRegistration;
secondExports.apply({
  ...ctx,
  slots: {
    inject(name, factoryFn) {
      factoryFn();
    },
    register(definition, component) {
      secondRegistration = { definition, component };
      return () => {};
    },
  },
});
secondRegistration.component({ ...injected, sessionId: "session-1", inputActions: undefined });
await tick();
check(sandbox.window[CORE_KEY] === firstCore, "第二個模組實例重用同一顆 core");
check(sockets.length === 1, "第二個模組實例不再開 socket", String(sockets.length));
check(
  clientLogs(sockets[0]).some((text) => text === `page=${page} core.reuse`),
  "重用時只記一次 core.reuse",
);

// Teardown must empty the page slot, so a later mount builds a live core
// instead of borrowing the disposed one.
secondExports.resetVoiceCoreForTests();
check(sandbox.window[CORE_KEY] === undefined, "resetVoiceCoreForTests 清掉全域槽");
check(sockets[0]?.readyState === 3, "resetVoiceCoreForTests 關閉唯一 socket");
secondRegistration.component({ ...injected, sessionId: "session-1", inputActions: undefined });
check(
  sandbox.window[CORE_KEY] !== undefined && sandbox.window[CORE_KEY] !== firstCore,
  "reset 後再 render 會重建 core",
);

/* ---------------- voice catalogue, routing and migration ---------------- */
const storage = sandbox.window.localStorage;
const VOICE_KEY = "dsh-xfyun-voice:tts-voice:v1";
const MIGRATED_KEY = "dsh-xfyun-voice:tts-voice:migrated:v2";
const resetVoiceStore = (stored, migrated) => {
  storage.store.delete(VOICE_KEY);
  storage.store.delete(MIGRATED_KEY);
  if (stored !== undefined) storage.store.set(VOICE_KEY, stored);
  if (migrated === true) storage.store.set(MIGRATED_KEY, "1");
};

check(typeof moduleExports.speakEngineFor === "function", "匯出 speakEngineFor");
check(moduleExports.speakEngineFor("x6_lingfeihan_pro") === "uts", "x6 音色路由到 UTS");
check(moduleExports.speakEngineFor("xiaoyan") === "v2", "xiaoyan 留在 v2（不因開頭 x 誤判）");

const voices = moduleExports.speakVoices ?? [];
const vcns = voices.map((item) => item.vcn);
const utsVoices = voices.filter((item) => item.engine === "uts");
const v2Voices = voices.filter((item) => item.engine === "v2");
check(voices.length === 66, "音色清單 66 個（61 個 UTS + 5 個 v2）", String(voices.length));
check(utsVoices.length === 61, "其中 61 個標為 uts", String(utsVoices.length));
check(v2Voices.length === 5, "其中 5 個標為 v2", String(v2Voices.length));
check(new Set(vcns).size === vcns.length, "沒有重複的 vcn", String(new Set(vcns).size));
const emptyLabels = voices.filter((item) => typeof item.label !== "string" || item.label.trim() === "");
check(emptyLabels.length === 0, "每個音色都有非空標籤", String(emptyLabels.length));
check(
  voices.every((item) => item.engine === moduleExports.speakEngineFor(item.vcn)),
  "每項引擎與路由一致",
);
check(
  JSON.stringify(vcns) === JSON.stringify(HOST_SPEAK_VOICES),
  "client 與 host 音色清單完全一致（含順序）",
  `${vcns.length} 個 vs ${HOST_SPEAK_VOICES.length} 個`,
);
const union = new Set([...vcns, ...HOST_SPEAK_VOICES]);
check(union.size === vcns.length && union.size === HOST_SPEAK_VOICES.length, "兩端清單集合相等", String(union.size));
const defaultEntry = voices.find((item) => item.vcn === moduleExports.defaultVcn);
check(
  defaultEntry?.label?.endsWith("（預設音色）") === true,
  "預設音色標籤帶（預設音色）",
  defaultEntry?.label,
);
check(
  voices.filter((item) => item.label.includes("（預設音色）")).length === 1,
  "只有預設音色帶（預設音色）",
);
check(
  voices.filter((item) => item.label.includes("台灣") || item.label.includes("天津話") || item.label.includes("東北話")).length === 3,
  "三個非普通話音色的標籤帶語系",
);
check(
  moduleExports.defaultVcn === "x6_wennuancixingnansheng_mini",
  "預設音色是 x6 溫暖磁性男聲",
  moduleExports.defaultVcn,
);

resetVoiceStore("aisjiuxu", false);
const migratedVoice = moduleExports.readVoice();
check(
  migratedVoice === moduleExports.defaultVcn && storage.getItem(VOICE_KEY) === moduleExports.defaultVcn,
  "舊預設 aisjiuxu 一次性遷移到新預設",
  migratedVoice,
);
check(storage.getItem(MIGRATED_KEY) === "1", "遷移鍵已寫入", String(storage.getItem(MIGRATED_KEY)));

resetVoiceStore("aisjiuxu", true);
check(moduleExports.readVoice() === "aisjiuxu", "遷移後再選 aisjiuxu 會保留");

resetVoiceStore("xiaoyan", false);
check(moduleExports.readVoice() === "xiaoyan", "已知舊音色 xiaoyan 保留");

resetVoiceStore("x9_retired", false);
check(moduleExports.readVoice() === moduleExports.defaultVcn, "未知音色回落預設");

/* ---------------- playback pacing (prebuffer / lead / starve) ---------------- */
// Static checks: createSpeaker is not exported, and a real AudioContext is not
// available here. Each assertion pins one line of the pacing logic so a future
// edit cannot silently drop it back to "play the first block immediately".
check(source.includes("const PREBUFFER_MS = 600"), "預緩衝常數 600ms 存在");
check(source.includes("const PREBUFFER_MAX_WAIT_MS = 400"), "預緩衝等待上限 400ms 存在");
check(source.includes("const LEAD_MS = 150"), "播放餘量常數 150ms 存在");
check(
  /Math\.max\(\s*nextTime,\s*audio\.currentTime \+ LEAD_MS \/ 1000\s*\)/.test(source),
  "排程時間 = max(nextTime, currentTime + LEAD_MS)",
);
check(!/nextTime === 0 \? 0\.12 : 0\.02/.test(source), "舊的 0.02s 餘量已移除");
check(
  source.includes("play.pre buffer=") && /play\.pre buffer=\$\{buffered\}ms waited=\$\{waited\}ms/.test(source),
  "預緩衝日誌 play.pre buffer=…ms waited=…ms",
);
check(
  source.includes("const STARVE_MS = 20") &&
    source.includes("audio.currentTime + LEAD_MS / 1000 - nextTime") &&
    source.includes("behind > STARVE_MS / 1000"),
  "飢餓判定：餘量（含 20ms 死區）被吃光才記",
);
check(
  source.includes("const STARVE_REPORT_MS = 500") && source.includes("now - starveAt >= STARVE_REPORT_MS"),
  "play.starve 限流 500ms",
);
check(
  source.includes("play.starve gap=") && source.includes("ms blocks=${blocks}"),
  "飢餓日誌帶 gap 與 blocks",
);
check(
  source.includes("const DRAIN_SETTLE_MS = 250") && source.includes("play.drain blocks="),
  "play.drain 只在佇列真空後記一次",
);
check(
  source.includes("Number(message.sampleRate)") && !source.includes("message.sampleRate ?? "),
  "取樣率仍取自 speak-start.sampleRate",
);

console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
process.exitCode = failures === 0 ? 0 : 1;
