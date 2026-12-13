---
"@waffle-os/runtime": patch
---

Canonical PTY input now honors the configured `VERASE` byte. With the default DEL setting, Ctrl-H reaches the guest as input. Setting `VERASE` to zero disables erase.
