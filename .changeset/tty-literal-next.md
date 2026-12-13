---
"@waffle-os/runtime": patch
---

Canonical PTYs now honor the configured literal-next key (Ctrl-V by default) when extended input processing is enabled. Quoting a newline keeps it inside the current record, even when the key and newline arrive in separate writes.
