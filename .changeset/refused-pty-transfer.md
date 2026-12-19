---
"@waffle-os/runtime": patch
---

When the process owner refuses a launch during registration, it now releases the terminal references transferred for that launch. Previously, a closed terminal could keep a PTY slot occupied and cause later opens to fail with `ENOSPC`.
