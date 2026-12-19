---
"@waffle-os/runtime": patch
---

WebKit 27.2 could crash the page when a runtime was disposed, or when the page was reloaded or left while a runtime was starting. The browser can crash when a Worker stops while it waits for the next `entries()` result of an OPFS directory. Waffle now lists directories with `values()`, which avoids this crash.
