---
"@waffle-os/runtime": patch
---

Fixed a bug that could freeze a Firefox page indefinitely if a Worker stopped in the middle of a change while several calls from the page were waiting.
Those calls now use less processor time while they wait in any browser.
