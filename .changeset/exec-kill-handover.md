---
"@waffle-os/runtime": patch
---

Fix a kill during `exec` that could break the whole runtime. If a program was killed, or the runtime was disposed, just as `exec` handed the process over to its new image, `runtime.dispose()` rejected with `Process broker cleanup failed` and the page could not create another runtime. The process now ends by the signal, and everything both images held is released. A program killed while its new image launches is also no longer reported as an error.
