# DSH 語音插件

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的語音插件，兩個版本並存：

| 版本 | 資料夾 | 做什麼 |
| --- | --- | --- |
| **realtime** | [`realtime/`](realtime/) | 即時語音通話。嘴巴交給 OpenAI Realtime / Gemini Live，DSH 當腦：語音模型呼叫 `ask_dsh`，agent 查完只回口語摘要。邊查邊講、被打斷只停嘴。 |
| **iflytek** | [`iflytek/`](iflytek/) | 訊飛原版。iat 聽寫 + v2／超擬人 UTS 朗讀，回覆在 `turn/end` 之後整篇唸出來。 |

## 該用哪一個

- 想要「像真人講電話」→ `realtime/`。目前設定 `engine: gemini`（`gemini-4-live`），首音約 0.4 秒。
- 不想把音訊送到第三方、或只需要聽寫與朗讀 → `iflytek/`，全部走訊飛，簽名與連線都在 host。

兩者互不依賴，各自有 `package.json` 與 selftest，可以只安裝其中一個。`realtime/` 內部仍保留 iat + UTS 作為備援路徑（`realtime: false` 時就是原本的行為）。

## 安裝（以 realtime 為例）

```bash
PROFILE_DIR="${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/web}"
cp -r realtime/dsh-xfyun-voice "$PROFILE_DIR/node_modules/"
```

`$PROFILE_DIR/package.json` 加一行：

```json
"dsh-xfyun-voice": "file:/絕對路徑/realtime/dsh-xfyun-voice"
```

`$PROFILE_DIR/cordis.patch.yml` 的根層 `insert` 清單加：

```yaml
- insert:
    - id: xfyun-voice
      name: "dsh-xfyun-voice"
      config:
        realtime: true
        engine: gemini
```

`iflytek/` 的安裝方式相同，只是路徑換成 `iflytek/dsh-xfyun-voice`，且不需要 `config`。

改完存檔會熱重載插件；瀏覽器端第一次需要 hard reload（`Ctrl/Cmd + Shift + R`）。

## 憑證

| 變數 | 用途 |
| --- | --- |
| `XFYUN_CREDENTIALS` | 訊飛 APPID / APIKey / APISecret（兩版都需要：realtime 版用它做備援與 iat） |
| `OPENAI_API_KEY` | `engine: openai` |
| `GEMINI_API_KEY` | `engine: gemini` |

優先讀環境變數 `DSH_SECRET_<NAME>`，其次 `$DSH_HOME/bot/secrets.json`。**倉庫內不含任何金鑰**，簽名與金鑰都只在 host 使用，不進瀏覽器、不進日誌。

## 目錄

```
.
├── README.md
├── .gitignore
├── iflytek/            # 訊飛原版（完整說明見 iflytek/README.md）
│   ├── README.md
│   ├── selftest-client.mjs
│   ├── selftest-speak.mjs
│   ├── selftest.mjs
│   └── dsh-xfyun-voice/
├── realtime/           # 即時語音版（完整說明見 realtime/README.md）
│   ├── README.md
│   ├── selftest-realtime.mjs
│   ├── selftest-gemini.mjs
│   ├── voice-samples.mjs
│   └── dsh-xfyun-voice/
└── usage/              # Gemini Live 用量外掛（完整說明見 usage/dsh-gemini-usage/README.md）
    ├── selftest-usage.mjs
    └── dsh-gemini-usage/
```

`realtime/` 的 Gemini 引擎會把每次通話的秒數寫進 append-only ledger（`$DSH_HOME/bot/usage/gemini-live.jsonl`）；`usage/dsh-gemini-usage` 在設定頁顯示本月通話時數等統計，資料來自本機記帳，不是 Google 官方帳單。

## selftest

```bash
cd iflytek && node selftest.mjs          # iat 端到端
cd iflytek && node selftest-speak.mjs    # tts / 自動朗讀 / 回退
cd realtime && node selftest-realtime.mjs
cd realtime && node selftest-gemini.mjs
cd usage && node selftest-usage.mjs      # 用量記帳聚合（離線）
```

沒有憑證時相關測試會 `SKIP` 並以 0 結束，不會吐一串 FAIL。

## 授權

`UNLICENSED`。程式碼目前沒有附帶授權條款，未經作者同意請勿再散布。
