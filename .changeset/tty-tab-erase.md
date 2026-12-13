---
"@waffle-os/runtime": patch
---

Erasing a tab in canonical PTY input now moves back to the column before the tab. It accounts for the prompt, earlier tabs, UTF-8 input and displayed control characters.
