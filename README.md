# dsh-xfyun-voice

DSH（DeepSeek Harness）的訊飛語音插件：**耳朵**（iat 語音轉文字）、**嘴巴**（tts 朗讀回覆）、以及**全雙工插話**（朗讀中偵測到你開口，立刻停止朗讀、取消該回合，改聽你說）。

版本 `0.3.0` ・ Node.js `>= 20` ・ 授權 `UNLICENSED`（尚未決定授權條款）

## 架構

```
瀏覽器（lib/client.js）
  麥克風 ──► 16 kHz / 16 bit 單聲道，40 ms PCM 幀 ──┐
  AudioContext 播放隊列 ◄── 16 kHz PCM 幀 ──────────┤
  本地 VAD：門檻 / 回音地板 / 插話判定 ─────────────┘
        │
        │  一條 WebSocket（iat 與 tts 共用）：/xfyun-voice/ws
        ▼
DSH host 插件（lib/index.js）
  · URL 簽名（apiSecret 只留在 host，不進瀏覽器、不進日誌）
  · iat 串流代理：音訊上行、辨識結果下行
  · tts 串流代理：文字下行、音訊上行
  · 監聽 session 事件：turn/end 後自動朗讀該回合回覆
        │
        ├── wss ──► iat-api.xfyun.cn/v2/iat
        └── wss ──► tts-api.xfyun.cn/v2/tts
```

所有流量都走 DSH 自己的 web server：瀏覽器只連 `/xfyun-voice/ws`，訊飛的簽名與上游連線都在 host 完成。

協定（JSON 控制訊息 + 二進位 PCM 幀）：

| 方向 | 訊息 | 說明 |
| --- | --- | --- |
| client → host | `start` / `stop` / `cancel` | 開始一次錄音、結束並取最終結果、直接取消 |
| client → host | `speak` / `speak-cancel` | 朗讀指定文字、停止朗讀 |
| client → host | `speak-mode` / `speak-focus` / `speak-settings` | 朗讀開關、目前顯示的 session、音色與語速 |
| client → host | `mic` / `vad-level` / `client-log` / `ping` | 麥克風占用中、音量校準、客戶端診斷、心跳 |
| host → client | `ready` / `partial` / `final` / `error` / `cancelled` | iat 串流狀態 |
| host → client | `speak-start` / `speak-end` / `speak-error` / `speak-settings-ack` / `pong` | tts 串流狀態 |

## 安裝

前置：可用的 DSH web profile、Node.js >= 20、訊飛帳號已開通「語音聽寫」與「語音合成」。

1. 取得本倉庫（`git clone` 或下載解壓）。

2. 把插件連進 profile 的 `node_modules`：

   ```bash
   PROFILE_DIR="${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/web}"
   cp -al dsh-xfyun-voice "$PROFILE_DIR/node_modules/"   # hardlink
   # 或
   cp -r  dsh-xfyun-voice "$PROFILE_DIR/node_modules/"   # 複製
   ```

   兩者差異：`cp -al` 產生 hardlink，和倉庫共用同一份 inode，之後在倉庫改檔會立刻反映到 profile（但編輯器「另存新檔」會斷開連結，需要重跑；跨檔案系統時會失敗，改用 `cp -r`）。`cp -r` 是快照，每次改完都要重新複製一次。

3. 讓 profile 認得這個套件與插件：

   - `$PROFILE_DIR/package.json` 的 `dependencies` 加一行
     `"dsh-xfyun-voice": "file:/絕對路徑/dsh-xfyun-voice"`；
   - `$PROFILE_DIR/cordis.patch.yml` 的根層 `insert` 清單加：

     ```yaml
     - id: xfyun-voice
       name: "dsh-xfyun-voice"
     ```

4. 重啟 dsh 服務，然後在瀏覽器做一次 **hard reload**（`Ctrl/Cmd + Shift + R`）。插件會把內建的聽寫按鈕（`.bt-mic`）換成自己的三個控制項。

## 憑證

插件**只**從這兩個地方讀取憑證，順序是環境變數優先、其次 secret store：

1. 環境變數 `DSH_SECRET_XFYUN_CREDENTIALS`
2. `$DSH_HOME/bot/secrets.json`（預設 `~/.dsh/bot/secrets.json`）裡名為 `XFYUN_CREDENTIALS` 的項目

兩種格式都接受 —— 以空白（含換行）分隔的鍵值：

```
APPID your-app-id
APISecret your-api-secret
APIKey your-api-key
```

或 JSON：

```json
{ "appid": "…", "apiKey": "…", "apiSecret": "…" }
```

> **倉庫內不得存放任何 key。** 簽名只在 host 完成，`apiSecret` 不會送到瀏覽器，也不會寫進日誌；`.gitignore` 已排除 `secrets.json`。

## 音色

白名單（host 與 client 各有一份，必須一致）只放實測真的會發聲的 5 個：

| vcn | 名稱 | 類型 |
| --- | --- | --- |
| `aisjiuxu` | 許久 | 男聲（預設） |
| `xiaoyan` | 曉月 | 女聲（訊飛服務端預設女聲） |
| `aisxping` | 小萍 | 女聲・親和 |
| `aisjinger` | 小婧 | 女聲・甜美 |
| `aisbabyxu` | 許小寶 | 童聲 |

預設音色 `aisjiuxu`、預設語速 `65`（滑桿 0–100）、音量 `60`、音高 `50`。音色與語速只能在對話模式（耳朵）開啟時調整，存在瀏覽器端，重新載入後沿用。

**重要事實（實測）：**

- 有些 vcn 名稱伺服器會**靜默忽略**，一律回同一個預設女聲（PCM md5 相同），所以不列入白名單：
  `x4_lingyuzhao`、`x5_lingxiaoyue_flow`、`x5_lingyuzhao`、`ailingshui`、`x4_lingyushu`、`x5_lingyuqing`。
  選了它們只會被當成「換了名字的預設女聲」，標籤與實際聽到的聲音不一致。
- 以下 vcn 直接回 `code=11200 licc failed`，無法使用：
  `x4_guanyijie`、`x4_lingfeizhe`、`x4_lingxiaoxuan_oral`、`x4_lingfeiyi_oral`、`x4_yeting`。

## 行為

**手動錄音（麥克風圖示）**：點一下開始、再點一下停止；辨識結果寫進輸入框並送出。若當下正在朗讀，會先停止朗讀、取消該回合，再送出新的語音輸入。

**朗讀開關（喇叭圖示）**：預設開啟，狀態存在 `localStorage`。關閉時同時停止播放並通知 host 不再朗讀。

**對話模式（耳朵圖示）**：麥克風常開、VAD 常駐。說話即開始收音，靜音一段時間後自動結束並送出；播放中偵測到你開口就是插話。對話模式開啟時才顯示門檻滑桿、音色下拉與語速滑桿。

**VAD 與插話參數**（client 端常數）：

| 參數 | 值 | 意義 |
| --- | --- | --- |
| `DEFAULT_THRESHOLD_DB` | `-42` | 收音門檻（dBFS），滑桿範圍 `-60`–`-32` |
| `ATTACK_MS` | `100` | 未播放時，連續超過門檻多久才開始收音 |
| `RELEASE_MS` | `800` | 連續靜音多久結束收音 |
| `PREROLL_MS` | `400` | 開始收音前保留的音訊，避免吃掉第一個字 |
| `ECHO_MARGIN_DB` | `12` | 播放中門檻額外抬高的幅度 |
| `ECHO_LIFT_DB` | `9` | 播放中，音量必須比回音地板高多少才算插話 |
| `ECHO_ARM_MS` | `300` | 播放開始後多久才開始相信回音地板估計 |
| `BARGE_HOLD_PLAYING_MS` | `300` | 播放中必須連續超標多久才觸發插話 |

播放中的判定取「絕對門檻 + `ECHO_MARGIN_DB`」與「回音地板 + `ECHO_LIFT_DB`」兩者中較高者；回音地板是播放期間用 1.5 秒時間常數的指數移動平均估出來的，每次播放重新估計。插話會依序：停止播放 → 送出 `speak-cancel` 停止 host 端合成 → 取消當前回合 → 開始收音。沒在播放時只開始收音，不會取消回合。

**自動朗讀**：host 監聽 session 事件，`turn/end` 之後把該回合的 assistant 文字唸出來。被中斷（`aborted`）的回合不唸；朗讀只派給 `speak-focus` 指向該 session 的分頁，麥克風開著時不唸；回覆會先清掉 markdown 記號（code fence 唸成「（程式碼，略）」、表格與 URL 略過），上限 2000 字，依句子切成每塊不超過 4000 bytes 的請求。

**localStorage 鍵名**：

| 鍵 | 內容 |
| --- | --- |
| `dsh-xfyun-voice:tts` | 朗讀開關（`1` / `0`） |
| `dsh-xfyun-voice:threshold:v3` | 收音門檻（dBFS 整數） |
| `dsh-xfyun-voice:tts-voice:v1` | 音色 vcn |
| `dsh-xfyun-voice:tts-speed:v1` | 語速（0–100） |

## 診斷

host 端的日誌全部帶 `xfyun-voice:` 前綴，寫到 stderr（也就是服務的 journal，例如 `journalctl -u dsh-web-main -f`；服務名依安裝而異）。

瀏覽器端沒有 console 可看時，client 會把診斷字串用 `client-log` 訊息送回 host，host 記成：

```
xfyun-voice: client.log cid=c3 play.begin blocks=1 audio=running
```

`cid` 是連線編號（`c1`、`c2`…），用來分辨是哪個分頁。client 端有節流：同 10 秒最多 40 行、相同內容 400 ms 內去重、單行上限 300 字。

日誌前綴怎麼讀：

| 前綴 | 意思 |
| --- | --- |
| `play.begin` / `play.progress` / `play.drain` | 播放開始、每 100 塊的進度、正常播完 |
| `play.stall` | 佇列裡有音訊但 0.8 秒內沒有新幀（上游合成斷流或延遲） |
| `play.stop reason=…` | 播放被主動停止，`reason` 說明是插話、關閉朗讀還是換新回覆 |
| `play.suspended armGesture=1` | AudioContext 被瀏覽器暫停，已掛上第一次點擊/按鍵時恢復 |
| `vad.barge` | 觸發插話（`db` 實測音量、`thr` 當時門檻） |
| `vad.echo-guard` | 每次播放最多一行：音量被回音門檻擋住，回覆沒被切斷 |
| `vad.level` | host 端每 2 秒一行的音量校準（`db` / `playing` / `threshold` / `floor`） |
| `speak.start` / `speak.end` / `speak.skip` / `speak.fallback` / `speak.cancel` | host 端朗讀生命週期；`skip` 會帶原因（`speak-off`、`focus-mismatch`、`mic-open`、`no-connection`…） |
| `link.closed` | 瀏覽器端 WebSocket 關閉（`code` / `wasClean`） |
| `ui.mount` / `ui.unmount` | 工具列掛載/卸載，用來確認面板是否重複重建 |

排查「回覆沒聲音」的順序：`turn.end … spoken=N`（有沒有派送）→ `speak.skip reason=…`（為什麼沒派）→ `speak.start` / `speak.end`（host 有沒有合成）→ `play.begin` / `play.stall`（瀏覽器有沒有播）。

> **分享日誌前先遮蔽。** 診斷刻意只記數字與狀態名，但 `xfyun-voice: emit final text="…"` 會把辨識出的文字（也就是你說的內容）寫進日誌。要貼日誌給別人時請自行遮蔽這幾行。

## selftest

三個腳本都從**倉庫根目錄**跑；`ws` 會從 DSH profile 解析（`DSH_PROFILE_DIR`，預設 `~/.dsh/profiles/web`）。

```bash
node selftest-client.mjs      # 客戶端骨架：模組註冊、slot、inject、首次 render
node selftest-speak.mjs       # tts：串流、幀大小、取消、host 主動朗讀、靜音條件
node selftest.mjs             # iat：真實辨識整條鏈路（沒 /tmp/xfyun-tts.pcm 時先合成音訊）
```

- `selftest-client.mjs` 不需要憑證、不需要網路。
- `selftest-speak.mjs` 與 `selftest.mjs` 需要可用的訊飛憑證（環境變數或 `secrets.json`）。**沒有憑證時印出 `SKIP:` 並以 0 結束**，不會出現一串 FAIL：speak 測試的三個階段（朗讀、取消、自動朗讀）與 iat 測試全部跳過。
- `selftest.mjs` 可加參數指定句子：`node selftest.mjs "要合成的句子"`。
- `selftest.mjs` 對上游延遲有一次性重試：訊飛偶爾超過 host 的 9 秒等待才回最終結果，重試一次用來區分網路抖動與真的斷鏈。

## 已知限制

- **首次出現需要重整頁面**：語音面板掛在 composer 的工具列 slot 上，插件剛載入的那個頁面不一定立刻出現，hard reload 一次即可。
- **一個分頁一條連線**：同一分頁內 iat 與 tts 共用同一條 WebSocket；開多個分頁就會有多條連線，host 會同時持有（日誌以 `cid` 區分）。朗讀只派給 focus 在該 session 的分頁，其餘分頁會忽略並記 `speak.ignore`。
- **朗讀以 session focus 派送**：分頁沒把 `speak-focus` 指到該 session 就聽不到；若其他分頁 focus 在別的 session，該則回覆直接丟棄（不會稍後重試）。只有「完全沒有可用連線」時才會在 300 ms 後重試一次，避免頁面重整時漏掉回覆。
- 音訊格式固定 16 kHz 單聲道；瀏覽器拒絕指定 `sampleRate` 時會用原生取樣率擷取再線性重取樣。
- 單次錄音上限 120 秒，佇列上限 8 MiB，超過就報錯結束該次錄音。

## 目錄結構

```
.
├── README.md
├── .gitignore
├── selftest-client.mjs     # 客戶端骨架測試（無需憑證）
├── selftest-speak.mjs      # tts / 自動朗讀測試
├── selftest.mjs            # iat 端到端測試
└── dsh-xfyun-voice/
    ├── package.json
    └── lib/
        ├── index.js        # host：路由、簽名、iat/tts 代理、回合朗讀
        ├── client.js       # web client：工具列 UI、麥克風、播放、VAD、插話
        └── ws-lite.js      # 最小 RFC 6455 server 實作（不依賴 ws）
```

## 授權

`UNLICENSED`。程式碼目前沒有附帶授權條款，未經作者同意請勿再散布。
