# Agent Skills

可獨立安裝的 AI Agent 工具集。每個 Skill 的操作說明、腳本和範本都放在自己的目錄中。

## LINE Agent Bridge

將 LINE 官方帳號接到 AI Agent。用 Cloudflare Worker 驗證簽章，以 D1 保存待辦，讓 Agent 查詢、回覆及確認處理。支援所有使用者，一對一訊息全收，群組及多人聊天室需 @ 官方帳號。

### 安裝

使用 Node.js 24。在專案中執行下列指令，若要跨專案使用，請加上 `-g`。

```sh
npx skills add jamestong10/agent-skills --skill line-agent-bridge -a codex
```

### 試用

- 「使用 $line-agent-bridge，協助我建立 LINE 官方帳號中繼服務。」
- 「檢查 LINE 有幾則待處理訊息，先不要回覆。」
- 「整理新訊息，逐則擬稿，等我確認後再送出。」

安裝只會加入 Skill。新服務需要自己的 Cloudflare、LINE 憑證和外部輪詢或通知機制。可用 Cloudflare KV 動態調整自動確認文案與開關，正式推播可能消耗額度。預設公開待辦總數，訊息內容需驗證才能讀取。請勿在 Issues 貼上金鑰或真實訊息。

[部署與設定](skills/line-agent-bridge/references/setup.md) · [操作流程](skills/line-agent-bridge/SKILL.md) · [Worker 範本](skills/line-agent-bridge/assets/worker)
