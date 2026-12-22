---
"@waffle-os/runtime": patch
---

Make file calls faster in WebKit. The filesystem kernel started and cancelled two timers for every call, only to recover from a wake that WebKit can lose. One timer now covers all programs, looks at each of them four times a second, and stops when the last one leaves.
