---
"@waffle-os/runtime": patch
---

Let a program finish when a signal kills it during an exec, after its old image has stopped and before the new one starts. Its `result` never settled, and `runtime.dispose()` rejected with `Process native consumers remain pending`.
