---
"@waffle-os/runtime": patch
---

Keep a program alive when it execs on a page that has no Worker slot to spare. The new program now uses the notification relay that is already running. It used to start another one, and died when the first still held its slot.
