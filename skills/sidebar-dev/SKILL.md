---
name: sidebar-dev
description: >-
  Use this skill whenever modifying, extending, styling, or debugging the user's
  custom "Side Bar" plugin (context-bar) at ~/.gemini/config/plugins/context-bar/.
  Enforces Antigravity sidecar UI/gateway constraints and always refreshes and
  verifies the Side Bar after any change.
---

# Side Bar Plugin Development & Refresh

The user's custom **Side Bar** lives at `~/.gemini/config/plugins/context-bar/`
(plugin ID `context-bar`, sidecar ID `context-bar/context-bar`, state stored in
`~/.gemini/antigravity/sidecar_data/context-bar/state.json`).

## Critical Sidecar Constraints

1. **Classic scripts only:** Never use `<script type="module">` in `index.html`;
   module fetches fail silently through the sidecar gateway proxy. Use
   `<script defer src="/app.js?v=N"></script>` and bind
   `window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch`.
2. **Prefix all CSS custom properties:** Never name local CSS variables
   `--border`, `--muted`, `--background`, `--foreground`, or `--primary` — `preload.js`
   injects host theme tokens (e.g., `--muted` is a dark surface color in Dracula),
   causing cyclic rules or nearly invisible text. Prefix all local vars `--cb-*`
   and compute readable secondary text via `color-mix(in srgb, var(--cb-fg) 64%+, transparent)`.
3. **Cache busting:** Keep `Cache-Control: no-store` in `main.mjs` and bump `?v=N`
   on `/styles.css` and `/app.js` in `index.html` when changing UI assets.

## Mandatory Refresh & Verification Workflow

Always run these steps after changing anything in the Side Bar:

1. **Syntax check edited JS:**
   - Run `node --check` on `app.js` and/or `main.mjs`.
2. **UI-only edits (`index.html`, `styles.css`, `app.js`):**
   - Do **not** restart `main.mjs`. `main.mjs` exposes `buildStamp` (max file mtime),
     so the open **Side Bar** tab detects the change and auto-reloads within ~2 seconds.
   - Verify the running sidecar serves `200 OK` on `/`, `/styles.css`, `/app.js`,
     and `/api/state`.
3. **Backend/manifest edits (`main.mjs`, `sidecar.json`, `plugin.json`):**
   - Find the active `context-bar` listener port in
     `~/.gemini/antigravity/sidecar_data/context-bar/context-bar/logs/sidecar.log`,
     stop its owning PID so `restart_policy: "always"` respawns it, wait ~3s, and
     verify the newly assigned port returns `200 OK` on `/` and `/api/state`.
   - Because process restarts assign a new gateway port, tell the user to close
     (`×`) and reopen `+ -> Side Bar` once when `main.mjs`/`sidecar.json` changed.
