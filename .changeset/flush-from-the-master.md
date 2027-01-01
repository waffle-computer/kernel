---
"@waffle-os/runtime": patch
---

`tcflush` on the master of a terminal discards what the program has printed and keeps the input that has arrived, as on Linux. Before, `TCIFLUSH` there threw the input away.
