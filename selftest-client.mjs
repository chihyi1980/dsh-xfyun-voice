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

console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
process.exitCode = failures === 0 ? 0 : 1;
