---
"@waffle-os/runtime": patch
---

Going back to a page in Chromium brings it back as it was left, also when one of its Workers was only just starting at that moment. Before, that Worker asked for a lock of its own page, which made the browser drop the page with all its programs.
