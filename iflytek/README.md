# dsh-xfyun-voice

DSH（DeepSeek Harness）的訊飛語音插件：**耳朵**（iat 語音轉文字）、**嘴巴**（tts 朗讀回覆，v2 與超擬人 UTS 雙引擎）、以及**全雙工插話**（朗讀中偵測到你開口，立刻停止朗讀、取消該回合，改聽你說）。

版本 `0.4.3` ・ Node.js `>= 20` ・ 授權 `UNLICENSED`（尚未決定授權條款）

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
  · tts 代理：文字下行、音訊上行（UTS 與 v2 雙引擎）
  · 監聽 session 事件：turn/end 後自動朗讀該回合回覆
        │
        ├── wss ──► iat.cn-huabei-1.xf-yun.com/v1       （語音聽寫大模型）
        ├── wss ──► iat-api.xfyun.cn/v2/iat             （舊版，備援）
        ├── wss ──► tts-api.xfyun.cn/v2/tts              （v2 音色）
        └── wss ──► cbm01.cn-huabei-1.xf-yun.com/v1/...  （UTS x6 音色）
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

`speak-start` 額外帶 `engine`（`"uts"` / `"v2"`）與 `sampleRate`（目前固定 `16000`）；瀏覽器用 `sampleRate` 建立播放用的 `AudioBuffer`，舊版 host 沒帶時一律當 16000。

## 安裝

前置：可用的 DSH web profile、Node.js >= 20、訊飛帳號已開通「語音聽寫大模型（中英）V2.0」（或舊版「語音聽寫」）、「語音合成」與「超擬人語音合成」（UTS）。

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

## 語音聽寫引擎

預設走語音聽寫大模型（中英）V2.0：`wss://iat.cn-huabei-1.xf-yun.com/v1`，`domain=spark_asr_v2`。舊版 `iat-api.xfyun.cn/v2/iat` 保留為備援。

| 環境變數 | 值 | 作用 |
| --- | --- | --- |
| `DSH_XFYUN_IAT` | `v2` | 只用舊版 v2，完全不嘗試大模型 |
| `DSH_XFYUN_IAT_DOMAIN` | `slm` | 改用大模型中文 V1.0 的 domain（同一個端點） |
| `DSH_XFYUN_IAT_MODE` | `batch` / `ost` | 整包模式：錄音期間只留著音訊，放開後才辨識（預設 `stream` 邊說邊送）。`batch` 走原本的語音聽寫（實測文字與 stream 相同）；`ost` 走「極速錄音轉寫大模型」，是另一個引擎 |

- 「整包模式」是實驗用的對照開關，不是準確率的解法：同一段音訊，stream 與 batch 轉出來的文字逐字相同，因為大模型即使一次收到整段，仍然邊轉邊回 partial。差別只在等待位置：stream 邊說邊出字，batch 放開後才等得到最終結果（6.8 秒音訊實測 2–10 秒；20 秒音訊約 26 秒）。
- `ost` 走的是另一組接口（`upload-ost-api.xfyun.cn` 上傳 → `ost-api.xfyun.cn/v2/ost/pro_create` 建任務 → `/query` 取結果，HMAC-SHA256 鑑權），需要控制台開通「極速語音轉寫」。實測 6.8 秒與 20.3 秒音訊都約 7–17 秒回結果（上傳本身佔 5–15 秒），文字與語音聽寫相同是可能的，要拿真實錄音才分得出高低。上傳時必須帶 `content-length`，否則 undici 會用 chunked 送，端點慢上兩三倍；音訊要送無檔頭 16 kHz PCM（`encoding: raw`），送 wav 容器會回 `audioCoding start fail`。

- 大模型單次 session 上限 60 秒，外掛會在 58 秒自動停止並取結果；舊版仍是 120 秒上限。
- 大模型回 `11201 licc failed`／`10404 no category route found` 代表這個應用沒有該服務的授權（通常是還沒領免費額度，或服務沒加進應用）。外掛會記 `iat.slm-unavailable`，把已收到的音訊重放給舊版 v2，該次辨識仍會完成，代價是多花約 1–3 秒。
- 領取額度：到「語音聽寫大模型（中英）V2.0」產品頁領免費額度或購買套餐，控制台的實時用量不再是 0 之後，同一個外掛就會直接走大模型。
- 握手超過 8 秒視為該路由不可用，自動換下一個端點。

## 音色

白名單（host 與 client 各有一份，必須一致、順序也一致）共 66 個：前 61 個是控制台已開通的 UTS 音色（含方言），最後 5 個是 0.3 沿用的 v2 音色。

| 名稱 | vcn | 性別 | 語系 |
| --- | --- | --- | --- |
| 聆小璇 | `x6_lingxiaoxuan_pro` | 女聲 | 普通話 |
| 聆飛逸 | `x6_lingfeiyi_pro` | 男聲 | 普通話 |
| 子津 | `x4_zijin_oral` | 男聲 | 天津話 |
| 子陽 | `x4_ziyang_oral` | 男聲 | 東北話 |
| 聆小糖 | `x5_lingxiaotang_flow` | 女聲 | 普通話 |
| 聆玉昭 | `x5_lingyuzhao_flow` | 女聲 | 普通話 |
| 播客男聲 | `x6_bokenansheng_pro` | 男聲 | 普通話 |
| 催收女聲 | `x6_cuishounvsheng_pro` | 女聲 | 普通話 |
| 大氣宣傳片男聲 | `x6_daqixuanchuanpiannansheng_mini` | 男聲 | 普通話 |
| 動漫少女 | `x6_dongmanshaonv_pro` | 女聲 | 普通話 |
| 少女可莉 | `x6_dudulibao_pro` | 女聲 | 普通話 |
| 聆飛哲 | `x6_feizheChat_pro` | 男聲 | 普通話 |
| 幹練女性 | `x6_ganliannvxing_pro` | 女聲 | 普通話 |
| 高冷男神 | `x6_gaolengnanshen_pro` | 男聲 | 普通話 |
| 古風旁白 | `x6_gufengpangbai_pro` | 男聲 | 普通話 |
| 古風俠女 | `x6_gufengxianv_mini` | 女聲 | 普通話 |
| 滑稽大媽 | `x6_huajidama_pro` | 女聲 | 普通話 |
| 海綿寶寶 | `x6_huanlemianbao_pro` | 男聲 | 普通話 |
| 回訪女聲 | `x6_huifangnv_pro` | 女聲 | 普通話 |
| 活潑少年 | `x6_huoposhaonian_pro` | 男聲 | 普通話 |
| 景區導覽女聲 | `x6_jingqudaolannvsheng_mini` | 女聲 | 普通話 |
| 恐怖女聲 | `x6_kongbunvsheng_mini` | 女聲 | 普通話 |
| 聆伯松 | `x6_lingbosong_pro` | 男聲 | 普通話 |
| 聆飛博 | `x6_lingfeibo_pro` | 男聲 | 普通話 |
| 聆飛瀚 | `x6_lingfeihan_pro` | 男聲 | 普通話 |
| 聆飛皓 | `x6_lingfeihao_pro` | 男聲 | 普通話 |
| 聆小璃 | `x6_lingxiaoli_pro` | 女聲 | 普通話 |
| 聆小珊 | `x6_lingxiaoshan_pro` | 女聲 | 普通話 |
| 聆小雪 | `x6_lingxiaoxue_pro` | 女聲 | 普通話 |
| 聆小穎 | `x6_lingxiaoying_pro` | 女聲 | 普通話 |
| 聆小玥 | `x6_lingxiaoyue_pro` | 女聲 | 普通話 |
| 聆小芸 | `x6_lingxiaoyun_pro` | 女聲 | 普通話 |
| 聆小瑱 | `x6_lingxiaozhen_pro` | 女聲 | 普通話 |
| 聆佑佑-童年女聲 | `x6_lingyouyou_pro` | 女聲 | 普通話 |
| 聆園兒 | `x6_lingyuaner_pro` | 女聲 | 普通話 |
| 聆玉菲 | `x6_lingyufei_pro` | 女聲 | 普通話 |
| 聆玉言 | `x6_lingyuyan_pro` | 女聲 | 普通話 |
| 旁白男聲 | `x6_pangbainan1_pro` | 男聲 | 普通話 |
| 旁白女聲 | `x6_pangbainv1_pro` | 女聲 | 普通話 |
| 運動陪練女聲 | `x6_ranzhinvdazi_pro` | 女聲 | 普通話 |
| 儒雅大叔 | `x6_ruyadashu_pro` | 男聲 | 普通話 |
| 士兵女聲 | `x6_shibingnvsheng_mini` | 女聲 | 普通話 |
| 奶凶辛巴 | `x6_shiwangxiaoxin_pro` | 童年男聲 | 普通話 |
| 台灣腔溫柔男聲 | `x6_taiqiangnuannan_pro` | 男聲 | 台灣 |
| 貼心男友 | `x6_tiexinnanyou_mini` | 男聲 | 普通話 |
| 外國大叔 | `x6_waiguodashu_pro` | 男聲 | 普通話 |
| 溫暖磁性男聲 | `x6_wennuancixingnansheng_mini` | 男聲 | 普通話 |
| 溫柔男聲 | `x6_wenrounansheng_mini` | 男聲 | 普通話 |
| 嫵媚姐姐 | `x6_wumeinv_pro` | 女聲 | 普通話 |
| 午夜電台 | `x6_wuyediantai_mini` | 女聲 | 普通話 |
| 商務殷語 | `x6_xiangruiyingyu_pro` | 男聲 | 普通話 |
| 小奶狗弟弟 | `x6_xiaonaigoudidi_mini` | 男聲 | 普通話 |
| 聆小琪 | `x6_xiaoqiChat_pro` | 女聲 | 普通話 |
| 營銷女聲 | `x6_yingxiaonv_pro` | 女聲 | 普通話 |
| 士兵男聲 | `x6_youxinanshibing_pro` | 男聲 | 普通話 |
| 娛樂新聞女聲 | `x6_yulexinwennvsheng_mini` | 女聲 | 普通話 |
| 展廳接待男聲 | `x6_zhantingnanjiedai_pro` | 男聲 | 普通話 |
| 展廳接待女聲 | `x6_zhantingnvjiedai_pro` | 女聲 | 普通話 |
| 大會主持男聲 | `x6_zhuanyenanzhuchi_pro` | 男聲 | 普通話 |
| 大會主持女聲 | `x6_zhuanyenvzhuchi_pro` | 女聲 | 普通話 |
| 李白模仿 | `x6_zuixianlibai_pro` | 男聲 | 普通話 |
| 許久 | `aisjiuxu` | 男聲 | 普通話（v2） |
| 曉月 | `xiaoyan` | 女聲 | 普通話（v2） |
| 小萍 | `aisxping` | 女聲 | 普通話（v2） |
| 小婧 | `aisjinger` | 女聲 | 普通話（v2） |
| 許小寶 | `aisbabyxu` | 童聲 | 普通話（v2） |

預設音色 `x6_wennuancixingnansheng_mini`（UTS）、預設語速 `85`（滑桿 0–100，v2 與 UTS 共用同一個值，兩邊都是 0–100、50 為預設）、音量 `60`、音高 `50`。音色與語速只能在對話模式（耳朵）開啟時調整，存在瀏覽器端，重新載入後沿用。

下拉標籤是「名稱（性別）」；非普通話的台灣、天津話、東北話會帶上語系（例如 `台灣腔溫柔男聲（男聲・台灣）`、`子津・天津話（男聲）`）；預設音色另加「（預設音色）」後綴。表末 5 行是 0.3 沿用的舊 v2 音色，仍在清單末尾。

**引擎路由**：vcn 符合 UTS 家族前綴（`x6_`、`x5_`、`x4_`）就走 UTS，其餘走 v2。host 與 client 各有一份 `speakEngineFor()`，規則相同。注意 `xiaoyan` 雖然以 x 開頭，仍是 v2 音色，所以判斷的是 `x<數字>_` 而不是單純首字母。

**兩邊音色名互不通用**：`x6_*` 在 v2 不存在，`aisjiuxu` / `xiaoyan` 在 UTS 也不存在（UTS 會回 `code=10163 … must be one of [...]`）。跨引擎時一定要換成該引擎的音色名，這也是 UTS 失敗回退時會把 vcn 換成 `aisjiuxu` 的原因。

**一次性遷移**：0.3 的預設音色是 `aisjiuxu`。升級後第一次載入若讀到 `aisjiuxu`，視為「從未選過音色」搬到新的預設值，並寫入 `dsh-xfyun-voice:tts-voice:migrated:v2` 當標記；之後再手動選 `aisjiuxu` 就會保留。真正被選過的舊值（`xiaoyan` / `aisxping` / `aisjinger` / `aisbabyxu`）不受影響，未知值仍回落預設。

**重要事實（實測，v2）：**

- 有些 vcn 名稱伺服器會**靜默忽略**，一律回同一個預設女聲（PCM md5 相同），所以不列入白名單：
  `x4_lingyuzhao`、`x5_lingxiaoyue_flow`、`x5_lingyuzhao`、`ailingshui`、`x4_lingyushu`、`x5_lingyuqing`。
  選了它們只會被當成「換了名字的預設女聲」，標籤與實際聽到的聲音不一致。
- 以下 vcn 直接回 `code=11200 licc failed`，無法使用：
  `x4_guanyijie`、`x4_lingfeizhe`、`x4_lingxiaoxuan_oral`、`x4_lingfeiyi_oral`、`x4_yeting`。
- 上面這些是 0.3 時期以 v2 實測的結果；0.4 起 UTS 只收控制台已開通的音色（上表前 61 個），其餘一律不列入白名單。

## 超擬人語音合成（UTS）

UTS 是獨立服務，協定與 v2 完全不同，帳號開通後才能用。

- **位址**：`wss://cbm01.cn-huabei-1.xf-yun.com/v1/private/mcd9m97e6`
- **鑑權**：與 v2 相同的 hmac-sha256 簽名（`host` / `date` / `GET <path> HTTP/1.1`），query 帶 `authorization`、`date`、`host`；也支援用 `x-api-key` 傳 APIPassword，本插件走簽名。
- **請求體**：一次送完整段（純合成，不需流式分片）。`header.status=2`、`parameter.tts` 放 vcn / speed / volume / pitch 與 `audio` 格式（`encoding=raw`、`sample_rate=16000`、單聲道、16 bit、`frame_size=0`），`payload.text.status=2`。
- **`payload.text.text` 必須是 base64**（UTF-8 先轉 base64），送純文字會回 `10163 … must be encode to base64 string`。
- **回包**：`header.code`（0 = 成功，其餘看 `header.message`）、`payload.audio.audio`（base64 的 raw PCM）、`payload.audio.status`（2 = 結束）。
- **取樣率**：請求 16000，瀏覽器播放端維持不變（16 kHz / 16 bit / 單聲道）。24000 雖然也能用，但首幀更慢（見下表），因此不採用。

**實測**（同一句「你好，這是一段測試語音，用來比較超擬人合成的音色和速度。」）：

| 引擎 | 首幀 | 完成 | 大小 |
| --- | --- | --- | --- |
| UTS @16000 | 767 ms | 43 幀 | 146624 bytes |
| UTS @24000 | 1633 ms | — | 219936 bytes |
| v2 | 354 ms | 480 ms | — |

UTS 首幀比 v2 慢約 0.4 秒，音質明顯更好。`selftest-speak.mjs` 直連量到的首幀約 0.7–4 秒（視網路與服務負載，長句更慢），UTS 音色清單見上一節。

**失敗回退**：UTS 握手失敗或 `header.code !== 0` 時記 `speak.uts-fail code=… msg=…`，改用 v2、vcn 換成 `aisjiuxu` 重試一次（成功記 `speak.uts-fallback`）；再失敗記 `speak.fail` 並只跳過該塊，同一則回覆後續的塊照常朗讀，不會整段靜音。

**計費**：UTS 依字符計費（實際單價與額度看帳號方案）。手動朗讀、自動朗讀、selftest 的每次請求都會計入；朗讀上限仍是 `MAX_SPEAK_CHARS=2000` 字，依句子切成每塊不超過 4000 bytes 的請求，UTS 每塊一個請求。

## 行為

**手動錄音（麥克風圖示）**：點一下開始、再點一下停止；辨識結果寫進輸入框並送出。若當下正在朗讀，會先停止朗讀、取消該回合，再送出新的語音輸入。若被取消的那段還沒送出任何音訊（`bytes=0`），host 會留下它的文字，等麥克風關閉後補唸。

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

**自動朗讀**：host 監聽 session 事件，`turn/end` 之後把該回合的 assistant 文字唸出來。被中斷（`aborted`）的回合不唸；朗讀只派給 `speak-focus` 指向該 session 的分頁，麥克風開著時先暫存、關閉後補唸；回覆會先清掉 markdown 記號（code fence 唸成「（程式碼，略）」、表格與 URL 略過），上限 2000 字，依句子切成每塊不超過 4000 bytes 的請求。

**麥克風開著時的回覆**：host 不對開著的麥克風講話，但也不再把回覆丟掉。回覆該送到某條連線、而該連線 `state.mic === true` 時，文字存進那條連線的 `pendingSpeak`（`{ text, id, session, at }`），記 `speak.hold`；只保留最新一段，被新的回覆覆蓋時記 `speak.hold.replace`。麥克風關閉（`{type:"mic", active:false}`）且該分頁仍 focus 在該 session、朗讀開關仍開、沒有其他朗讀在進行時，立刻補唸並記 `speak.resume`。放超過 30 秒（`PENDING_TTL_MS`）就不再補唸，記 `speak.drop reason=ttl`；使用者插話送出的 `speak-cancel` 也會清掉 pending（`speak.drop reason=cancel`），他已經打斷了，不該再唸舊的。

麥克風打開時若有一段朗讀正在合成、但還沒送出任何音訊（`bytes=0`），host 會取消它並把文字存進 pending，等關麥後補唸（`speak.cancel reason=mic-open audible=0 pending=1`）。已經出過聲的才算是使用者插話，直接停止且不補唸（`audible=1`）。

**localStorage 鍵名**：

| 鍵 | 內容 |
| --- | --- |
| `dsh-xfyun-voice:tts` | 朗讀開關（`1` / `0`） |
| `dsh-xfyun-voice:threshold:v3` | 收音門檻（dBFS 整數） |
| `dsh-xfyun-voice:tts-voice:v1` | 音色 vcn |
| `dsh-xfyun-voice:tts-voice:migrated:v2` | 舊預設音色是否已遷移（`1`）；用來分辨「沒選過」與「之後刻意選了 `aisjiuxu`」 |
| `dsh-xfyun-voice:tts-speed:v1` | 語速（0–100） |

## 診斷

host 端的日誌全部帶 `xfyun-voice:` 前綴，寫到 stderr（也就是服務的 journal，例如 `journalctl -u dsh-web-main -f`；服務名依安裝而異）。

瀏覽器端沒有 console 可看時，client 會把診斷字串用 `client-log` 訊息送回 host，host 記成：

```
xfyun-voice: client.log cid=c3 page=ab12cd34 play.begin blocks=1 audio=running
```

`cid` 是連線編號（`c1`、`c2`…），用來分辨是哪個分頁。`page` 是每個 document 一組的隨機 id（例如 `ab12cd34`），同一個頁面裡所有連線都帶同一個值；`cid` 不同但 `page` 相同，就代表同一個頁面開了兩條連線，而不是你開了兩個分頁。client 端有節流：同 10 秒最多 40 行、相同內容 400 ms 內去重、單行上限 300 字。

日誌前綴怎麼讀：

| 前綴 | 意思 |
| --- | --- |
| `play.begin` / `play.progress` / `play.drain` | 播放開始、每 100 塊的進度、正常播完（`drain` 只在佇列真空 0.25 秒後記一次） |
| `play.pre buffer=…ms waited=…ms` | 首塊之前先累積的預緩衝量與實際等待時間（滿 600ms 就出聲，最多等 400ms） |
| `play.starve gap=…ms blocks=…` | 排程時播放指標已落後音訊時鐘 20ms 以上，也就是聽得到的空檔（最多每 500ms 一行） |
| `play.stall` | 佇列裡有音訊但 0.8 秒內沒有新幀（上游合成斷流或延遲） |
| `play.stop reason=…` | 播放被主動停止，`reason` 說明是插話、關閉朗讀還是換新回覆 |
| `play.rate hz=…` | 播放取樣率改變（來自 `speak-start`），目前只在換引擎時出現 |
| `play.suspended armGesture=1` | AudioContext 被瀏覽器暫停，已掛上第一次點擊/按鍵時恢復 |
| `vad.barge` | 觸發插話（`db` 實測音量、`thr` 當時門檻） |
| `vad.echo-guard` | 每次播放最多一行：音量被回音門檻擋住，回覆沒被切斷 |
| `vad.level` | host 端每 2 秒一行的音量校準（`db` / `playing` / `threshold` / `floor`） |
| `speak.start` / `speak.end` / `speak.skip` / `speak.fallback` | host 端朗讀生命週期；`speak.start` 帶 `pages`、`engine` 與 `vcn`，`skip` 會帶原因（`speak-off`、`focus-mismatch`、`no-connection`…）；`speak.skipped` 另帶 `pages=`（當時所有連線的 page）方便判斷派送對象 |
| `speak.hold` / `speak.hold.replace` | 麥克風開著，回覆先暫存、等關麥後補唸（`cid` / `id` / `chars` / `session`）；`replace` 表示新的回覆覆蓋了還沒唸的舊的（`old-id` → `new-id`），同一時間只補唸最新一段 |
| `speak.resume` | 關麥後補唸暫存的回覆（`id`、`waitedMs`＝從暫存到補唸隔了多久） |
| `speak.drop` | 暫存的回覆沒有補唸：`reason=ttl`（超過 30 秒，`waitedMs` 是實際間隔）、`reason=cancel`（使用者插話取消） |
| `speak.cancel` | 朗讀被主動停止（`id`）；`reason=mic-open` 時另帶 `audible=1\|0`（是否已經出過聲）、`bytes=`（已送出的音訊量）與 `pending=1\|0`（是否存進 `pendingSpeak` 等關麥後補唸） |
| `speak.uts-fail` | UTS 合成失敗，準備回退 v2（`code` 是 UTS 的 `header.code`，訊息截到 200 字） |
| `speak.uts-fallback` | 回退 v2（`aisjiuxu`）成功，該塊仍有聲音 |
| `speak.fail` | 回退也失敗：只跳過該塊，後續塊照常 |
| `link.closed` | 瀏覽器端 WebSocket 關閉（`code` / `wasClean`） |
| `ui.mount` / `ui.unmount` | 工具列掛載/卸載，用來確認面板是否重複重建 |
| `page=<id>` | host 端 `conn.open` / `conn.close` 與每條 `client.log` 都帶這個前綴；同一個 document 只會有一個值。用來分辨「同一頁重複開連線」與「真的開了兩頁」 |
| `conn.dup page=… old=cN new=cM` | 新連線與既有連線的 `page` 相同：同一個頁面裡跑了兩份 client（bundle 被載入兩次、HMR、或插件註冊兩次）。**目前只記錄、不自動踢掉舊連線**；若同時看到兩條都在收音，就是這個情境 |
| `conn.open` / `conn.close` | 連線建立/關閉，帶 `cid`、`page` 與當下連線總數 `total` |

排查「回覆沒聲音」的順序：`turn.end … spoken=N`（有沒有派送）→ `speak.skip reason=…`／`speak.hold`（為什麼沒派：被跳過，還是先暫存等麥克風關閉）→ `speak.resume`／`speak.drop`（暫存的回覆後來有沒有補唸）→ `speak.start` / `speak.end`（host 有沒有合成）→ `play.begin` / `play.stall`（瀏覽器有沒有播）。

> **分享日誌前先遮蔽。** 診斷刻意只記數字與狀態名，但 `xfyun-voice: emit final text="…"` 會把辨識出的文字（也就是你說的內容）寫進日誌。要貼日誌給別人時請自行遮蔽這幾行。

## selftest

三個腳本都從 **`iflytek/` 目錄**跑；`ws` 會從 DSH profile 解析（`DSH_PROFILE_DIR`，預設 `~/.dsh/profiles/web`）。

```bash
node selftest-client.mjs      # 客戶端骨架：模組註冊、slot、inject、首次 render、音色清單與遷移、播放節奏（預緩衝/餘量/飢餓）
node selftest-speak.mjs       # tts：引擎路由、UTS 直連、串流、幀大小、取消、v2 音色、失敗回退、host 主動朗讀、靜音條件
node selftest.mjs             # iat：真實辨識整條鏈路（沒 /tmp/xfyun-tts.pcm 時先合成音訊）
```

- `selftest-client.mjs` 不需要憑證、不需要網路。
- `selftest-speak.mjs` 與 `selftest.mjs` 需要可用的訊飛憑證（環境變數或 `secrets.json`）。**沒有憑證時印出 `SKIP:` 並以 0 結束**，不會出現一串 FAIL：所有階段都會跳過。
- `selftest-speak.mjs` 的階段：`[0]` 音色清單斷言（66 = 61 UTS + 5 v2、無重複，不需連線）、`[0a]` 路由斷言（不需連線）、`[0b]` 直接向 UTS 合成兩個 x6 音色並印出首幀/幀數/bytes（驗證 `status=2`）、`[1]` 預設 UTS 音色朗讀（並斷言 `speak-start` 的 `engine` / `sampleRate`）、`[2]` 取消、`[3]` 自動朗讀與靜音條件、`[4]` 被中斷的回合、`[5]` v2 音色仍走舊服務、`[6]` 用不存在的 `x6_no_such_voice` 驗證回退 v2 後仍有音訊、`[7]` 麥克風開著時的暫存／補唸／TTL 丟棄（用假的 socket 與假的合成連線，不連網、不計費）。`[0b]` 與 `[6]` 會真的呼叫 UTS，會消耗少量字符額度。
- `selftest.mjs` 可加參數指定句子：`node selftest.mjs "要合成的句子"`。
- `selftest.mjs` 對上游延遲有一次性重試：訊飛偶爾超過 host 的 9 秒等待才回最終結果，重試一次用來區分網路抖動與真的斷鏈。

## 已知限制

- **首次出現需要重整頁面**：語音面板掛在 composer 的工具列 slot 上，插件剛載入的那個頁面不一定立刻出現，hard reload 一次即可。
- **一個分頁一條連線**：同一分頁內 iat 與 tts 共用同一條 WebSocket；開多個分頁就會有多條連線，host 會同時持有（日誌以 `cid` 區分）。朗讀只派給 focus 在該 session 的分頁，其餘分頁會忽略並記 `speak.ignore`。
- **朗讀以 session focus 派送**：分頁沒把 `speak-focus` 指到該 session 就聽不到；若其他分頁 focus 在別的 session，該則回覆直接丟棄（不會稍後重試）。只有「完全沒有可用連線」時才會在 300 ms 後重試一次，避免頁面重整時漏掉回覆。
- 音訊格式固定 16 kHz 單聲道；瀏覽器拒絕指定 `sampleRate` 時會用原生取樣率擷取再線性重取樣。播放端依 `speak-start` 的 `sampleRate` 建立緩衝區，目前 host 一律送 16000。
- **UTS 首幀較慢且非串流**：整塊合成完才回第一幀，所以開頭等待比 v2 長（實測多 0.4 秒以上，長句更明顯）；回覆中間的分塊仍有短暫停頓。
- **UTS 合成速度可能慢於實時，仍可能偶發空檔**：實測有 6.6 秒的音訊花了約 10 秒才送完，且分塊到達不均勻。播放端因此先累積 600ms 預緩衝（最多等 400ms）才出聲，排程時再保留 150ms 餘量；緩衝一旦用完仍會有短暫空檔，可用 `play.starve`（client）與 `speak.end … rt=<1`（host，音訊秒數 ÷ 實際秒數）確認。語速調低會讓音訊更長，同樣的合成速度下更吃緩衝，空檔更明顯。
- **回退會換音色**：UTS 失敗的那一塊改用 v2 `aisjiuxu`，同一則回覆可能出現兩種音色，但不會靜音。
- **UTS 逾時放寬到 60 秒**：很長的塊（4000 bytes）合成時間也長，逾時後同樣走回退。
- 單次錄音上限：大模型 58 秒（服務上限 60 秒），舊版 v2 120 秒；佇列上限 8 MiB，超過就報錯結束該次錄音。

## 目錄結構

```
iflytek/
├── README.md               # 本文件
├── selftest-client.mjs     # 客戶端骨架測試（無需憑證）
├── selftest-speak.mjs      # tts / 自動朗讀測試
├── selftest.mjs            # iat 端到端測試
└── dsh-xfyun-voice/        # 這一版只有訊飛：iat 聽寫 + v2/UTS 朗讀
    ├── package.json
    └── lib/
        ├── index.js        # host：路由、簽名、iat/tts 代理、回合朗讀
        ├── client.js       # web client：工具列 UI、麥克風、播放、VAD、插話
        └── ws-lite.js      # 最小 RFC 6455 server 實作（不依賴 ws）
```

要即時語音通話（嘴巴交給 OpenAI／Gemini，DSH 當腦）請看 [`../realtime/`](../realtime/)。

## 授權

`UNLICENSED`。程式碼目前沒有附帶授權條款，未經作者同意請勿再散布。
