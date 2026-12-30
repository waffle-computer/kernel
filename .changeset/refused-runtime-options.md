---
"@waffle-os/runtime": patch
---

`createRuntime` now rejects unsupported program launchers before starting Workers or opening a workspace. A running command's `signal()` rejects with the kernel error when the signal is refused. Signaling a command that has exited still has no effect.
