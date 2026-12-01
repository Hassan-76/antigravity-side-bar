---
name: sidebar
description: >-
  Open the user's custom Side Bar (context-bar) panel in the side pane. Use when
  the user invokes /sidebar or asks to open or show the Side Bar.
---

# Open Side Bar

Surface a one-click pill for the user's **Side Bar** panel (`context-bar/context-bar`)
so they can open or toggle it in the auxiliary side pane:

```markdown
[Side Bar](sidecar://context-bar/context-bar/)
```

Follow the `ui-plugin-navigation` skill conventions: emit a single clickable pill
for `sidecar://context-bar/context-bar/` and keep the reply brief.
