---
"@waffle-os/runtime": patch
---

Use `shared.local.reply(bytes)` for terminal emulator responses so they leave the last typist's size in effect. A blocked write no longer changes the size. Revoking a view discards any input the terminal has yet to accept. If the terminal fails, the local output reader receives the error and the mirrors end.
