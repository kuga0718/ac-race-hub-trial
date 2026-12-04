# AC RACE HUB — 多台模擬器 iPad 網頁中控台（獨立區網測試版）

一套專為 **Assetto Corsa + CSP** 模擬器場館與車隊打造的 **iPad / 網頁多機即時中控台**。
本版本為 **獨立自架測試版**，**不需要申請網域、不需要設定 Cloudflare**，只要在現場的 **區域網路（同一個路由器 / Wi-Fi）** 或 **免費 Tailscale VPN** 下，5 分鐘即可完成「1 台主控電腦 + N 台模擬器 PC + iPad 控場」並實際多人開房測試！

- **零外部 npm 依賴**：純 Node.js 18+ 內建模組，**免 `npm install`**，下載即可執行。
- **開箱即用**：區網內預設免登入即可直接測試，需要權限管控時可隨時於網頁「系統設定」開啟多管理員帳密保護與訪客唯讀模式。

---

## 系統連線架構（免外網、免 Cloudflare）

```mermaid
flowchart LR
    iPad["📱 iPad / 手機 / 筆電瀏覽器<br/>開啟 http://主控IP:3000"]
    Master["🖥️ 主控電腦 (Master)<br/>執行 start.bat + AssettoServer"]
    Rig1["🏎️ 模擬器 PC #1<br/>執行 start-agent.bat"]
    Rig2["🏎️ 模擬器 PC #2<br/>執行 start-agent.bat"]
    RigN["🏎️ 模擬器 PC #N<br/>執行 start-agent.bat"]

    iPad -->|同區網 Wi-Fi / Tailscale<br/>HTTP + WebSocket :3000| Master
    Master <-->|WebSocket :3000<br/>遠端派發 / 狀態 / 模組同步| Rig1
    Master <-->|WebSocket :3000<br/>遠端派發 / 狀態 / 模組同步| Rig2
    Master <-->|WebSocket :3000<br/>遠端派發 / 狀態 / 模組同步| RigN
    Rig1 -.->|遊戲連線 UDP 9600 / HTTP 8081| Master
    Rig2 -.->|遊戲連線 UDP 9600 / HTTP 8081| Master
    RigN -.->|遊戲連線 UDP 9600 / HTTP 8081| Master
```

---

## 文件導覽（建議閱讀順序）

1. 📘 **[多機台安裝與測試教學.md](./多機台安裝與測試教學.md)** — **（請先看這份！）** 從零開始裝主控電腦、裝 AssettoServer、開防火牆、連多台模擬器分機、用 iPad 測試開房與常見問題排除，照步驟複製貼上即可完成。
2. 📖 **[完整功能介紹.md](./完整功能介紹.md)** — 七大功能分頁完整說明（單機啟動、多機派發、AssettoServer 賽控、一鍵 6 秒紅燈起跑、多機模組同步、CSP 進階調校、多管理員與訪客模式）。

---

## 5 分鐘快速上手摘要

| 角色 | 要裝什麼？ | 啟動方式 |
|---|---|---|
| **主控電腦 (1 台)** | Node.js LTS ＋ 本專案 ＋ AssettoServer `v0.0.54` ＋ 放行防火牆 | 雙擊 **`start.bat`** |
| **模擬器分機 (1~N 台)** | Node.js LTS ＋ 本專案（免裝 AssettoServer） | 首次雙擊 **`setup-agent.bat`** 填主控 IP → 之後雙擊 **`start-agent.bat`** |
| **控場 iPad / 手機** | 不用裝任何 App | 連同一個 Wi-Fi，瀏覽器開 **`http://<主控電腦IP>:3000`** |

> 詳細圖文步驟、一鍵下載與防火牆指令請直接點開 👉 **[多機台安裝與測試教學.md](./多機台安裝與測試教學.md)**

---

## 核心亮點速覽
- 🏎️ **取代 Content Manager 日常啟動**：支援單人練習 / 計時 / 甩尾直連啟動 `acs.exe`，內建 **CSP Auto-Drive**（載入完成自動進賽道，免手動點 Drive）。
- 🖥️ **多台模擬器遠端控管**：即時監控每台機台在線 / 遊戲中狀態、資產缺件防呆校驗、遠端單機或全體強制關遊戲、iPad 一鍵通知全分機 `git pull` 更新。
- 🏁 **AssettoServer 一鍵開房與即時賽控**：自動產設定檔與輕量校驗檔、支援車池限制、離線不擋開房、途中自由讓單機加入/退出、**🚦 一鍵正賽紅燈起跑 (6秒)**、即時換賽段 / 換天氣 / 換時間 / 傳回 Pit / 即時圈速排名。
- 📦 **多機模組一鍵同步**：拖拉 `.zip / .rar / .7z` 上傳即自動安裝並同步推送到所有在線模擬器。
- 🔒 **可選多管理員登入 ＋ 訪客唯讀預覽**：若要放給現場客人看圈速排行，開啟登入保護後訪客僅可唯讀預覽（隱藏所有 IP、路徑與控制按鈕），工作人員可建立多位管理員各自登入控場。
