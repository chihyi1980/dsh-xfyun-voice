# dsh-realtime-voice（資料夾名：`realtime/dsh-xfyun-voice`）

把「嘴巴」交給即時語音模型、「腦」留在 DSH 的語音通話版本。

講話的是 OpenAI Realtime 或 Gemini Live，但**它不會自己回答關於你電腦的事**：遇到這類問題它呼叫 `ask_dsh`，host 把那句話交給瀏覽器，當成一般訊息送進 DSH，agent 跑完之後只回一段口語摘要，語音模型再自己組織成人話說出來。

和 [`../iflytek/`](../iflytek/) 的差別：那一版是在 `turn/end` 之後把整篇回覆唸出來（文件給眼睛看，耳朵聽的是同一份稿）；這一版是邊查邊講、講重點、被打斷只停嘴。

## 架構

```
瀏覽器（lib/client.js）
  麥克風 16 kHz PCM ──► 一條 WebSocket /xfyun-voice/ws ──┐
  AudioContext 播放隊列 ◄── 24 kHz PCM（speak-start 帶取樣率）─┘
        │
        ▼
DSH host（lib/index.js）
  · 每個連線一條語音 session，憑證只留在 host
  · 監聽 session/event：turn/end → 把回覆交給語音模型當工具結果
  · 打斷：只停嘴，不取消 DSH 回合
        │
        ▼
lib/engines/（可插拔）
  contract.js   介面、共用 system prompt、ask_dsh 工具、重採樣
  openai.js     gpt-realtime-2.1（server-side WebSocket）
  gemini.js     gemini-4-live（BidiGenerateContent，binary frame）
  index.js      註冊表：engineKinds() / createEngine()
```

## 設定

`$PROFILE_DIR/cordis.patch.yml`：

```yaml
- insert:
    - id: xfyun-voice
      name: "dsh-xfyun-voice"
      config:
        realtime: true        # 走即時語音；false 則回到 iFlytek iat + UTS
        engine: gemini        # openai | gemini
        voice: Puck           # 選填，各引擎自己的音色名
```

改完存檔會熱重載，不需要重啟服務。啟動日誌會寫出實際選到哪個引擎：

```
xfyun-voice: listening on /xfyun-voice/ws realtime=1 engine=gemini
```

憑證：`OPENAI_API_KEY` / `GEMINI_API_KEY`，讀 `DSH_SECRET_<NAME>` 或 `$DSH_HOME/bot/secrets.json`。由各自的 adapter 自己解析，host 不碰。

## 用量記錄

沒有 Google 官方的餘額／花費 API，所以 Gemini Live 的通話時數由 host 自己記在 append-only JSONL ledger：

- 預設路徑：`$DSH_HOME/bot/usage/gemini-live.jsonl`（未設 `DSH_HOME` 時是 `~/.dsh/bot/usage/gemini-live.jsonl`）；可用環境變數 `DSH_GEMINI_USAGE_FILE` 覆蓋。
- 只記 `engine=gemini` 的 session；OpenAI engine 不寫。
- session 成功開啟（`setupComplete` / `onOpen`）寫一筆 `start`，每 30 秒寫一筆 `heartbeat`，結束（`realtime-stop`、斷線、`detach`）時寫一筆 `end`。時間用 monotonic clock（`performance.now()`）計。
- 每行欄位只允許：`type`（`start`／`heartbeat`／`end`）、`ts`（ISO 字串）、`engine`、`cid`、`elapsedSec`、`micBytes`、`audioBytes`，以及 Gemini 真的回傳 `usageMetadata` 時才有的 `promptTokenCount`／`candidatesTokenCount`／`totalTokenCount`（沒有就不出現）。
- 不寫逐字稿、音訊內容、金鑰或使用者說的話。所有寫檔錯誤都只記 warn，不會中斷語音。
- 已知限制：通話中途 host 被強制終止時，該通話只會留到最後一筆 `heartbeat` 的累計，沒有 `end`。

## 介面

作曲家右側只有一顆波浪按鈕：按一下開始通話，再按一下掛斷。它取代了 ds-bot 內建的 `VoiceMode`（`.bt-voice` 被 CSS 隱藏），因為那個在 Linux 上用瀏覽器 `speechSynthesis` 唸，實質上是空的。

iFlytek 時代的工具列（麥克風、耳朵、喇叭）已移除：那三個只服務 iat/UTS 路徑，現在沒有用途。

## 工具呼叫契約

```
ask_dsh(query) → 立刻回 { task_id, spoken:"我查一下" }
```

之後由 host 主動推進度，不是讓模型輪詢：

| 事件 | 內容 |
| --- | --- |
| `task.progress` | 20 秒還沒好，說一句「還在查，再等我一下」，**呼叫仍掛著** |
| `task.final` | DSH 回覆清洗後前 400 字，作為工具結果送回 |
| `task.error` | 查不到，讓它自己講 |

上限 10 分鐘（`REALTIME_TOOL_TIMEOUT_MS`）。原本是 90 秒，實測一次 LINE 查詢要 92 秒，答案回來時配對已經被清掉，等於整個回合白做。

## 打斷

使用者一開口：截斷播放、送 `speak-cancel`、必要時 `response.cancel`（沒有回應在跑就不送，否則會收到 `response_cancel_not_active`），但**不取消 DSH 回合**。工作照跑，東西查到再講。

## 實測

同一組四項檢查（session 建立、一般問句、本機問題呼叫工具、工具結果後再說一次），各三次：

| 引擎 | 首音 |
| --- | --- |
| `gemini-4-live` | 391 / 390 / 467 ms |
| `gemini-3.8-live` | 749 / 804 / 613 ms |
| `gpt-realtime-2.1` | ~1000 ms |

- `gemini-2.5-flash-native-audio-*` 聲音最像真人，但**追問時會跳過工具直接編答案**（「您有 LINE 的未讀訊息」），重現兩次，所以不當預設。
- Gemini 的 Live 端點只吃 `x-goog-api-key` 標頭；文件寫的 `?key=` 會回 `API key not valid`，那是誤導。
- 可用的 Live 模型要看 `GET /v1beta/models` 的 `supportedGenerationMethods` 是否含 `bidiGenerateContent`（這個 key 只有 12 個）。

## selftest

```bash
cd realtime
node selftest-realtime.mjs                 # OpenAI
node selftest-gemini.mjs [model]           # Gemini
node voice-samples.mjs [voice ...]         # 同一句話跨音色輸出，供盲聽
```

兩支測試都會把模型音訊存成 `*.wav`（已列在 `.gitignore`）。

## 已知限制

- 工具結果只取清洗後前 400 字，還不是真正的口語摘要，回覆很長時可能講得不夠完整。
- 播放取樣率依 `speak-start` 走，模型輸出 24 kHz、瀏覽器 AudioContext 是 16 kHz，由瀏覽器重取樣。
- session 建立前的麥克風音訊會暫存最多 3 秒再補送，所以開頭的話不會掉；但超過就丟最舊的。
- Gemini 的 `cancelResponse()` 是 no-op：它靠自己的 VAD 停，本地截斷播放即可。
- 一個分頁一條連線；通話中關掉頁面等於掛斷。

## 目錄

```
realtime/
├── README.md
├── selftest-realtime.mjs
├── selftest-gemini.mjs
├── voice-samples.mjs
└── dsh-xfyun-voice/
    ├── package.json
    └── lib/
        ├── index.js          # host：路由、session、turn/end → 工具結果、打斷
        ├── client.js         # web client：通話鍵、麥克風、播放、VAD
        ├── realtime.js       # 相容 shim（舊 import 用）
        ├── usage-ledger.js   # Gemini Live 用量 ledger（append-only JSONL）
        ├── ws-lite.js        # 最小 RFC 6455（含 client 模式，可帶 Auth 標頭）
        └── engines/
            ├── contract.js
            ├── index.js
            ├── openai.js
            └── gemini.js
```

## 授權

`UNLICENSED`，與 `../iflytek/` 相同。
