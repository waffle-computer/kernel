---
"@waffle-os/runtime": patch
---

Use `await terminal.closeAndDrain()` on a terminal from `runtime.openTerminal()` to keep the last unread output after a command ends. Use `await command.pid` to get the first process's ID, or `undefined` if the command ended before it got a process.
