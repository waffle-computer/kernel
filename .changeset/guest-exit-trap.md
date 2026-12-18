---
"@waffle-os/runtime": patch
---

A program that catches everything can no longer run on after it ended. The runtime ends a guest by throwing out of the import it called, and a Wasm `catch_all` (C++ `catch (...)`) could catch that. The program then went on after `proc_exit`, after a fatal signal or after another thread's `exec`, and a secondary thread that caught its own `proc_exit` left the process hanging. The import now ends in a trap, which no `catch_all` catches.
