---
"@waffle-os/runtime": patch
---

When a hidden tab becomes visible and closes immediately, Waffle now saves changes made after the tab returned. If `dispose()` cannot confirm a save, the error names the workspace and the step that failed.
