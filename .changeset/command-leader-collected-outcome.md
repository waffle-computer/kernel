---
"@waffle-os/runtime": patch
---

When a fatal signal ends a command's parent, the command now returns its leader's exit status even if cleanup has already removed the job. This also applies to commands running on a host terminal.
