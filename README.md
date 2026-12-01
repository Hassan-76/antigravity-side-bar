# Antigravity Side Bar (`context-bar`)

A lightweight, zero-dependency auxiliary sidecar HUD for **Google Antigravity Desktop App** that gives you live visibility into your context window, automatic `/compact` management, project plan progress, and MCP/tool telemetry.

![Antigravity Side Bar Preview](assets/sidebar-preview.png)

## Features

- **Live Context Window Meter:** Shows current context occupancy (`used %`, exact token ratio, and `% free`) parsed from `transcript.jsonl`, including immediate post-compaction feedback when `CHECKPOINT` entries land.
- **Draggable Auto-Compact Threshold (`50%–95%`):** Drag the white slider handle directly on the context bar (default `72%`) or click `Auto-compact @ X%` to toggle ON/OFF. When an idle conversation crosses the threshold, the background monitor dispatches `/compact` automatically (with cooldown tracking).
- **Project Progress Card:** Unifies checklists from workspace plan files (`PLAN.md`, `TASK.md`, `TODO.md`, `ROADMAP.md`, `.agents/plan.md`, `.agents/task.md`, `docs/plan.md`), brain artifacts (`task.md`, `plan.md`, `implementation_plan.md`), and live agent `update_steps`.
- **Chat Switcher & `↗ Jump`:** Peek at any recent chat's context window, plan, and tool telemetry from the dropdown, jump directly to it via `window.sidecar.ui.toggleConversation`, and auto-reset back to the current chat when you return.
- **Token & Cache Breakdown:** 3×2 summary grid (`Fresh Input`, `Cached Read`, `Output`, `Cache Hit %`, `Turns`, `Steps`).
- **Active MCPs & Tool Telemetry:** Lists MCP servers used in the active chat alongside loaded servers and the most recent tool calls.
- **Zero External Runtime Dependencies:** Built strictly with Node.js built-ins + Antigravity's `sidecar_sdk` and vanilla HTML/CSS/JS.

## Installation

1. Clone this repository into your Antigravity plugins directory:

   ```bash
   # Windows (PowerShell)
   git clone https://github.com/Hassan-76/antigravity-side-bar.git "$env:USERPROFILE\.gemini\config\plugins\context-bar"

   # macOS / Linux
   git clone https://github.com/Hassan-76/antigravity-side-bar.git ~/.gemini/config/plugins/context-bar
   ```

2. Enable the plugin in `~/.gemini/config/config.json` (merge inside `"plugins"`):

   ```json
   {
     "plugins": {
       "context-bar": {
         "enabled": true
       }
     }
   }
   ```

3. Restart Antigravity (or open a new chat) and click **`+` → Side Bar** in the right-hand side pane — or type `/sidebar` in any chat.

## Project Structure

```text
context-bar/
├── plugin.json                     # Antigravity plugin manifest
├── sidecars/context-bar/
│   ├── sidecar.json                # Aux-pane sidecar registration
│   ├── package.json                # ESM Node runtime config
│   ├── main.mjs                    # Telemetry API server & auto-compact monitor
│   ├── index.html                  # Side Bar markup
│   ├── styles.css                  # Prefixed (--cb-*) Dracula-compatible theme
│   └── app.js                      # Polling UI, slider controls & jump reset
└── skills/
    ├── sidebar/SKILL.md            # /sidebar slash-command skill
    └── sidebar-dev/SKILL.md        # Developer constraints & live refresh notes
```

## License

[MIT](LICENSE)
