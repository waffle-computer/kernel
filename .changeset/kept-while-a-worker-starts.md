---
"@waffle-os/runtime": patch
---

Chromium now keeps a page for going back in most cases in which one of its Workers was only just starting when the page was left. Before, that Worker asked for a lock of its own page, which made the browser drop the page with all its programs.
