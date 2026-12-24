---
"@waffle-os/runtime": patch
---

A program that has asked for a signal but exports no `__waffle_signal_dispatch` gets `EINTR` from a call that waits when that signal comes, as the host ABI says. When the dispatcher leaves a signal for later, the call goes on waiting. Before, such a call was made again and again without a pause, and every other program of that Worker stood still.
